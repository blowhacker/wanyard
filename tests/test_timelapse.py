import json
from pathlib import Path
import sys
import unittest
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from wanyard.timelapse import Timelapses
from wanyard.daylight import daylight_windows, sample_windows


class DaylightTests(unittest.TestCase):
    def test_london_december_two_days(self):
        midnight = 1796947200  # 2026-12-11 UTC
        windows = daylight_windows(midnight, midnight + 172800, 51.5074, -0.1278)
        self.assertEqual(len(windows), 2)
        self.assertAlmostEqual(windows[0][0] - midnight, 8*3600, delta=600)
        self.assertAlmostEqual(windows[0][1] - midnight, 16*3600, delta=600)
        _, targets = sample_windows(windows, 600)
        self.assertEqual(len(targets), 600)
        self.assertTrue(all(lo <= ts < hi for ts, lo, hi in targets))
        self.assertGreater(targets[300][0] - targets[299][0], 15*3600)

    def test_partial_days_and_night(self):
        midnight = 1796947200
        self.assertFalse(daylight_windows(midnight, midnight + 3600, 51.5, 0))
        noon = midnight + 12*3600
        self.assertEqual(daylight_windows(noon, noon+3600, 51.5, 0), [(noon, noon+3600)])
        self.assertFalse(daylight_windows(midnight, midnight+86400, 80, 0))
        self.assertTrue(daylight_windows(midnight, midnight+86400, -80, 0))



class TimelapseTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.db = Mock()
        self.db.list_segments.return_value = [
            dict(source_id="garden", media_epoch=100, duration_sec=600, end_ts=700)]
        self.service = Timelapses(Path("/video"), self.db, lambda: ["garden"])
        self.addAsyncCleanup(self.service.close)

    async def create(self, **changes):
        data = dict(camera="garden", start=100, end=700, duration=20, height=720)
        data.update(changes)
        return await self.service.create(Mock(
            headers={"content-type": "application/json"}, json=AsyncMock(return_value=data)))

    async def test_all_available_uses_camera_archive_without_dates(self):
        self.db.list_segments.return_value.extend([
            dict(source_id="garden", media_epoch=900000, duration_sec=60, end_ts=900060),
            dict(source_id="garden", media_epoch=900060, duration_sec=None, end_ts=None),
            dict(source_id="front", media_epoch=20, duration_sec=300, end_ts=320),
        ])
        data = dict(camera="garden", preset="all", duration=20, height=720)
        with patch("wanyard.timelapse.render", return_value=[101.]):
            response = await self.service.create(Mock(
                headers={"content-type": "application/json"}, json=AsyncMock(return_value=data)))
            result = json.loads(response.body)
            await self.service.jobs[result["id"]].task
            self.db.list_segments.assert_called_once_with("garden")
            self.assertEqual((result["start"], result["end"]), (100, 900060))

    async def test_validation(self):
        for changes in (dict(camera="all"), dict(start=700), dict(end=0),
                        dict(duration=3600), dict(height=1), dict(start=True)):
            self.assertEqual((await self.create(**changes)).status_code, 400)
        self.db.list_segments.assert_not_called()

    async def test_shared_location_is_opt_in_and_persistent(self):
        from tempfile import TemporaryDirectory
        from wanyard.db import SourceDB

        with TemporaryDirectory() as directory:
            path = Path(directory) / "sources.db"
            self.service.source_db = SourceDB(path)
            self.assertIsNone(self.service.saved_location())
            self.assertEqual((await self.create(daylight=True)).status_code, 400)

            async def save(value):
                return await self.service.location(Mock(
                    method="POST", headers={"content-type": "application/json"},
                    json=AsyncMock(return_value=value)))

            location = dict(name="Test site", latitude=0, longitude=180)
            self.assertEqual((await save(location)).status_code, 200)
            self.service.source_db = SourceDB(path)
            self.assertEqual(self.service.saved_location(), location)
            self.assertEqual((await save(dict(location, latitude=94))).status_code, 400)
            self.assertEqual(self.service.saved_location(), location)
            with patch("wanyard.timelapse.render", return_value=[101.]) as encoder:
                response = await self.create(daylight=True)
                ident = json.loads(response.body)["id"]
                await self.service.jobs[ident].task
                self.assertEqual(encoder.call_args.kwargs["windows"], [(100, 700)])
            self.assertEqual((await save(None)).status_code, 200)
            self.assertIsNone(self.service.saved_location())

    async def test_daylight_validation_and_cache(self):
        self.assertEqual((await self.create(daylight={"latitude": 91, "longitude": 1})).status_code, 400)
        self.assertEqual((await self.create(daylight={"latitude": 51, "longitude": 0})).status_code, 400)
        with patch("wanyard.timelapse.render", return_value=[101.]) as encoder:
            for location in [None, {"latitude": 0, "longitude": 180}]:
                data = json.loads((await self.create(daylight=location)).body)
                await self.service.jobs[data["id"]].task
            self.assertEqual(encoder.call_count, 2)
            self.assertEqual(encoder.call_args.kwargs["windows"], [(100, 700)])

    async def test_cache_and_expiry(self):
        with patch("wanyard.timelapse.render", return_value=[101., 102.]) as encoder:
            response = await self.create()
            ident = json.loads(response.body)["id"]
            job = self.service.jobs[ident]
            await job.task
            self.assertEqual(job.status["missing"], 598)
            self.assertEqual((await self.create()).body, response.body)
            encoder.assert_called_once()
            self.service.expire(ident)
            self.assertFalse(job.film.parent.exists())

    async def test_cancel_and_single_worker(self):
        def wait(*args, **kwargs):
            args[-1].wait(3)
            return []
        with patch("wanyard.timelapse.render", side_effect=wait):
            ident = json.loads((await self.create()).body)["id"]
            self.assertEqual((await self.create(height=1080)).status_code, 409)
            response = await self.service.status(Mock(method="DELETE", path_params={"id": ident}))
            self.assertEqual(json.loads(response.body)["state"], "cancelled")

    async def test_custom_export_includes_older_stills_without_holding_overnight(self):
        self.service.archive = Mock()
        self.service.archive.stills.return_value = (Mock(), [100., 400., 700.])
        self.db.list_segments.return_value = [
            dict(source_id="garden", media_epoch=90000, duration_sec=600, end_ts=90600)]
        with patch("wanyard.timelapse.render", return_value=[100., 90002.]) as encoder:
            response = await self.create(include_stills=True, end=90700)
            job = self.service.jobs[json.loads(response.body)["id"]]
            await job.task
            self.assertEqual(encoder.call_args.kwargs["windows"], [(100, 700.001), (90000, 90600)])
            self.assertEqual(encoder.call_args.kwargs["stills"], [100., 400., 700.])
            self.db.list_segments.return_value = []
            response = await self.create(include_stills=True, end=90700)
            await self.service.jobs[json.loads(response.body)["id"]].task
            self.assertEqual(encoder.call_args.kwargs["windows"], [(100, 700.001)])

    async def test_no_completed_recording(self):
        self.db.list_segments.return_value[0]["end_ts"] = None
        self.assertEqual((await self.create()).status_code, 400)

    async def test_future_end_and_old_start_use_actual_archive(self):
        with patch("wanyard.timelapse.render", return_value=[101.]) as encoder:
            response = await self.create(start=1, end=4102444800)
            data = json.loads(response.body)
            self.assertEqual((data["start"], data["end"]), (100, 700))
            await self.service.jobs[data["id"]].task
            self.assertEqual(encoder.call_args.args[2:4], (100, 700))


class RenderTests(unittest.TestCase):
    def test_dense_sampling_and_gap(self):
        import av
        import shutil
        import subprocess
        import tempfile
        import threading
        from wanyard.timelapse_render import render
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg required")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run([
                "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                "testsrc2=size=160x90:rate=15", "-t", "2", "-g", "15",
                "-c:v", "libx264", str(root / "camera.mp4")], check=True)
            rows = [dict(path="camera.mp4", media_epoch=100, duration_sec=2)]
            times = render(root, rows, 100, 104, 2, 180, root / "out.mp4",
                           lambda value: None, threading.Event())
            self.assertEqual(len(times), 30)
            playlist = (root / "preview.m3u8").read_text()
            self.assertIn("#EXT-X-ENDLIST", playlist)
            self.assertIn("preview0.m4s", playlist)
            self.assertTrue((root / "init.mp4").is_file())
            self.assertEqual(times, sorted(set(times)))
            with av.open(str(root / "out.mp4")) as movie:
                self.assertEqual(movie.streams.video[0].frames, 30)
                self.assertFalse(movie.streams.audio)

            from PIL import Image
            from wanyard.archive import Store
            store = Store(root, "garden")
            store.save(98, 98000, Image.new("RGB", (160, 90), "red"))
            store.save(99, 99000, Image.new("RGB", (160, 90), "blue"))
            times = render(root, rows, 98, 102, 2, 180, root / "mixed.mp4",
                           lambda value: None, threading.Event(), stills=[98, 99], store=store)
            self.assertEqual(len(times), 60)
            self.assertEqual(times[0], 98)
            self.assertIn(99, times)
            self.assertGreater(times[-1], 101)
            with av.open(str(root / "mixed.mp4")) as movie:
                self.assertEqual(movie.streams.video[0].frames, 60)
