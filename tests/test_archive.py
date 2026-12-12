from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import AsyncMock, Mock

import av
from PIL import Image
from starlette.requests import Request

from wanyard.archive import Archive, DEFAULTS, Store, enforce_budget, extract, samples, timed_frames, valid
from wanyard.timelapse import Timelapses


class ArchiveTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.db = Mock()
        self.db.list_segments.return_value = [
            dict(source_id="garden", media_epoch=100, duration_sec=600, end_ts=700),
            dict(source_id="garden", media_epoch=700, duration_sec=600, end_ts=None)]
        self.settings = Mock()
        self.settings.get_setting.return_value = None
        self.archive = Archive(Timelapses(self.root, self.db, lambda: ["garden"], self.settings))
        self.archive.root = self.root
        self.store = Store(self.root, "garden")

    def test_shared_budget_uses_oldest_across_cameras_and_remembers_evictions(self):
        other = Store(self.root, "front")
        for t, store in [(150, self.store), (210, other), (450, self.store), (510, other)]:
            store.save(t, t*1000, Image.new("RGB", (64, 36)))
        video = self.root / 'original.mp4'
        video.write_bytes(b"recording")
        remaining = self.store.path(450000).stat().st_size + other.path(510000).stat().st_size
        enforce_budget(self.root, remaining)
        self.assertEqual(self.archive.storage()["bytes"], remaining)
        self.assertEqual(self.store.stats()[2], 450)
        self.assertEqual(other.stats()[2], 510)
        self.assertEqual(self.archive.plan("garden", DEFAULTS), [])
        self.assertEqual(video.read_bytes(), b"recording")
        enforce_budget(self.root, remaining)
        self.assertEqual(self.archive.storage()["bytes"], remaining)

    async def test_shared_storage_setting_roundtrip_and_validation(self):
        settings = {}
        self.settings.get_setting.side_effect = settings.get
        self.settings.set_setting.side_effect = settings.__setitem__
        self.assertEqual(self.archive.budget(), 0)
        async def save(value):
            request = Mock(headers={"content-type":"application/json"},
                           json=AsyncMock(return_value={"limit":value}))
            return await self.archive.set_budget(request)
        for invalid in [-1, True, 1.2, None, "1", 1000001]:
            self.assertEqual((await save(invalid)).status_code, 400)
        for limit in [50, 0]:
            self.assertEqual((await save(limit)).status_code, 200)
            self.assertEqual(Archive(self.archive.source).budget(), limit)
            self.assertTrue(self.archive.wake.is_set())

    def test_validation(self):
        self.assertTrue(valid(DEFAULTS))
        for key, bad in [('enabled', 1), ('interval', True), ('days', -1), ('limit', 0),
                         ('resolution', 1), ('daylight', 'false'), ('path', '/tmp')]:
            self.assertFalse(valid({**DEFAULTS, key: bad}))

    def test_backfill_filters_closed_segments_and_sun(self):
        jobs = self.archive.plan("garden", DEFAULTS)
        self.assertEqual([t for t, _ in jobs], [150, 450])
        rows = self.archive.rows("garden") * 2
        self.assertEqual([t for t, _ in samples(rows, 300, 0, [(450, 451)])], [450])
        self.assertFalse(samples(rows, 300, 451, None))
        with self.assertRaisesRegex(ValueError, "location"):
            self.archive.plan("garden", {**DEFAULTS, "daylight": True})

    def test_denser_backfill_preserves_history_and_skips_missing_recordings(self):
        for t in (30, 150, 450):
            self.store.save(t, t*1000-1500, Image.new("RGB", (64, 36)))
        config = {**DEFAULTS, "interval": 1}
        jobs = self.archive.plan("garden", config)
        self.assertEqual([t for t, row in jobs], [210, 270, 330, 390, 510, 570, 630, 690])
        for t, _ in jobs:
            self.store.save(t, t*1000, Image.new("RGB", (64, 36)))
        self.assertEqual(self.archive.plan("garden", config), [])
        self.assertEqual(self.archive.plan("garden", DEFAULTS), [])
        self.assertEqual(self.store.stats()[0], 11)
        self.assertTrue(self.store.path(28500).exists())
        self.store.prune(400, 10**9)
        self.assertEqual(self.archive.plan("garden", config), [])

    def test_time_aware_export_holds_sparse_frames_and_skips_night(self):
        times = [100, 399.8, 460, 50000]
        self.assertEqual(timed_frames(times, 2400), [100]*5 + times[1:])
        self.assertEqual(timed_frames(times, 2), [100, 50000])
        self.assertEqual(timed_frames([1, 301, 601], 2400), [1, 301, 601])
        self.assertEqual(timed_frames([1], 2400), [1])

    def test_retention_resume_and_single_avif(self):
        for t in (150, 450):
            self.store.save(t, t*1000, Image.new('RGB', (960, 540)))
        count, size, first, last = self.store.stats()
        self.assertEqual((count, first, last), (2, 150, 450))
        self.assertGreater(size, 0)
        with Image.open(self.store.path(150000)) as image:
            self.assertEqual(image.format, 'AVIF')
            self.assertEqual(image.width, 960)
        self.assertEqual(list(self.root.rglob("*.jpg")), [])
        self.assertEqual(size, sum(p.stat().st_size for p in self.root.rglob("*.avif")))
        # Legacy derivatives should still expire with their parent.
        self.store.path(150000, 'thumb').write_bytes(b"old thumbnail")
        self.store.prune(0, size-1)
        self.assertFalse(self.store.path(150000, 'thumb').exists())
        self.assertEqual(self.store.stats()[0], 1)
        self.store.prune(451, size)
        self.assertFalse(self.store.path(450000).exists())
        self.assertEqual(self.archive.plan("garden", DEFAULTS), [])

    async def test_export_follows_timestamps_by_default(self):
        for t in (150, 450, 510):
            self.store.save(t, t*1000-321, Image.new('RGB', (320, 180)))
        self.assertEqual(self.archive.manifest("garden", 150, 450)['frames'], [449.679])
        request = Request(dict(type='http', method='GET', path='/api/archive/garden/export',
                               path_params={'camera': 'garden'}, query_string=b'', headers=[]))
        response = await self.archive.handle(request)
        self.assertEqual(response.status_code, 200, getattr(response, 'body', None))
        with av.open(str(response.path)) as movie:
            self.assertEqual(len(list(movie.decode(video=0))), 7)  # 5 + 1 + final still
        await response.background()
        self.assertFalse(response.path.exists())

    def test_decode_and_reject_external_paths(self):
        row = dict(path="clip.mp4", media_epoch=100, duration_sec=2)
        with av.open(str(self.root / row['path']), 'w') as movie:
            stream = movie.add_stream('libx264', rate=10)
            stream.width, stream.height = 320, 180
            for i in range(20):
                frame = av.VideoFrame.from_image(Image.new('RGB', (320, 180)))
                movie.mux(stream.encode(frame))
            movie.mux(stream.encode())
        stamp, image = extract(self.root, row, 101, 1080)
        self.assertTrue(100000 <= stamp < 102000)
        self.assertEqual(image.size, (320, 180))
        with self.assertRaises(ValueError):
            extract(self.root, {**row, 'path': '../clip.mp4'}, 101, 0)
