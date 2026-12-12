from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock

import av
from PIL import Image
from starlette.requests import Request

from wanyard.archive import Archive, DEFAULTS, Store, extract, samples, valid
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

    def test_retention_resume_and_preview(self):
        for t in (150, 450):
            self.store.save(t, t*1000, Image.new('RGB', (960, 540)))
        count, size, first, last = self.store.stats()
        self.assertEqual((count, first, last), (2, 150, 450))
        self.assertGreater(size, 0)
        with Image.open(self.store.path(150000)) as image:
            self.assertEqual(image.format, 'AVIF')
            self.assertEqual(image.width, 960)
        with Image.open(self.store.path(150000, 'thumb')) as image:
            self.assertEqual(image.width, 128)
        self.store.prune(0, size-1)
        self.assertFalse(self.store.path(150000, 'thumb').exists())
        self.assertEqual(self.store.stats()[0], 1)
        self.store.prune(451, size)
        self.assertFalse(self.store.path(450000).exists())
        self.assertEqual(self.archive.plan("garden", DEFAULTS), [])

    async def test_timestamps_and_export(self):
        for t in (150, 450):
            self.store.save(t, t*1000-321, Image.new('RGB', (320, 180)))
        self.assertEqual(self.archive.manifest("garden", 150, 450)['frames'], [449.679])
        request = Request(dict(type='http', method='GET', path='/api/archive/garden/export',
                               path_params={'camera': 'garden'}, query_string=b'', headers=[]))
        response = await self.archive.handle(request)
        self.assertEqual(response.status_code, 200, getattr(response, 'body', None))
        with av.open(str(response.path)) as movie:
            self.assertEqual(len(list(movie.decode(video=0))), 2)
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
