from pathlib import Path
import sys
import unittest

from starlette.requests import Request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from wanyard.archive_export import MAX_IMAGES, _fps, export


def request_with_query(query: bytes = b"") -> Request:
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": "/api/archive/export",
        "raw_path": b"/api/archive/export",
        "query_string": query,
        "headers": [],
        "client": ("test", 1),
        "server": ("test", 80),
    })


class ArchiveExportTests(unittest.IsolatedAsyncioTestCase):
    def test_fps_defaults_and_accepts_supported_range(self):
        self.assertEqual(_fps(request_with_query()), 24)
        self.assertEqual(_fps(request_with_query(b"fps=1")), 1)
        self.assertEqual(_fps(request_with_query(b"fps=60")), 60)

    def test_fps_rejects_invalid_values(self):
        for query in (b"fps=0", b"fps=61", b"fps=2.5", b"fps=abc", b"fps=+2"):
            with self.assertRaisesRegex(ValueError, "fps"):
                _fps(request_with_query(query))

    async def test_export_returns_validation_errors_without_starting_encoder(self):
        bad_fps = await export(request_with_query(b"fps=61"), [Path("a.avif")])
        self.assertEqual(bad_fps.status_code, 422)
        empty = await export(request_with_query(), [])
        self.assertEqual(empty.status_code, 422)
        too_many = await export(request_with_query(), [Path("a.avif")] * (MAX_IMAGES + 1))
        self.assertEqual(too_many.status_code, 413)
