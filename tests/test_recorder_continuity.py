from __future__ import annotations

"""Process-level coverage for recorder continuity across web restarts.

Run only in the dedicated recorder-test network: the test publishes a synthetic
RTSP stream to MediaMTX and never contacts a configured/live camera.
"""

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from wanyard.db import RtspSourceRow, SourceDB


RUN_TESTS = os.environ.get("WANYARD_RUN_RECORDER_FAULT_TESTS") == "1"
RTSP_HOST = os.environ.get("WANYARD_FAULT_RTSP_HOST", "mediamtx")
RTSP_PORT = 8554
SOURCE_ID = "continuity-camera"


def _wait_for(description: str, predicate, timeout: float = 30.0) -> None:
    deadline = time.monotonic() + timeout
    last_error: Exception | None = None
    while time.monotonic() < deadline:
        try:
            if predicate():
                return
        except Exception as exc:
            last_error = exc
        time.sleep(0.2)
    detail = f": {last_error}" if last_error else ""
    raise AssertionError(f"timed out waiting for {description}{detail}")


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _http_status(port: int) -> dict:
    with urlopen(f"http://127.0.0.1:{port}/api/settings/status", timeout=2) as response:
        return json.loads(response.read())


class _Publisher:
    def __init__(self, path: str) -> None:
        self.url = f"rtsp://{RTSP_HOST}:{RTSP_PORT}/{path}"
        self.proc: subprocess.Popen | None = None

    def start(self) -> None:
        self.proc = subprocess.Popen(
            [
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-re",
                "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=10",
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                "-g", "10", "-keyint_min", "10", "-sc_threshold", "0",
                "-pix_fmt", "yuv420p", "-an", "-f", "rtsp",
                "-rtsp_transport", "tcp", self.url,
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )

        def is_published() -> bool:
            assert self.proc is not None
            if self.proc.poll() is not None:
                error = (self.proc.stderr.read() or b"").decode("utf-8", "replace")
                raise AssertionError(f"synthetic RTSP publisher exited: {error}")
            probe = subprocess.run(
                [
                    "ffprobe", "-v", "error", "-rtsp_transport", "tcp",
                    "-select_streams", "v:0", "-show_entries", "stream=codec_name",
                    "-of", "default=nw=1:nk=1", self.url,
                ],
                capture_output=True,
                text=True,
                timeout=3,
            )
            return probe.returncode == 0 and probe.stdout.strip().lower() == "h264"

        try:
            _wait_for("synthetic RTSP publisher", is_published)
        except Exception:
            self.stop()
            raise

    def stop(self) -> None:
        proc, self.proc = self.proc, None
        if proc is None:
            return
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5)
        if proc.stderr:
            proc.stderr.close()


@unittest.skipUnless(RUN_TESTS, "run with ./scripts/test-recorder-faults.sh")
class RecorderContinuityIntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        try:
            with socket.create_connection((RTSP_HOST, RTSP_PORT), timeout=0.5):
                pass
        except OSError as exc:
            raise unittest.SkipTest(f"MediaMTX is unavailable at {RTSP_HOST}:{RTSP_PORT}: {exc}")
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            raise unittest.SkipTest("ffmpeg and ffprobe are required")
        encoders = subprocess.check_output(
            ["ffmpeg", "-hide_banner", "-encoders"],
            text=True,
            stderr=subprocess.STDOUT,
        )
        if "libx264" not in encoders:
            raise unittest.SkipTest("FFmpeg encoder libx264 is unavailable")

    def test_recording_continues_when_web_process_restarts(self) -> None:
        with tempfile.TemporaryDirectory(prefix="wanyard-recorder-continuity-") as tmp:
            root = Path(tmp)
            video_dir = root / "video"
            video_dir.mkdir()
            config_path = root / "config.yaml"
            db_path = root / "sources.sqlite"
            web_port = _free_port()
            socket_path = root / "rec.sock"
            config_path.write_text(
                f"db_path: {db_path}\nweb:\n  host: 127.0.0.1\n  port: {web_port}\n",
                encoding="utf-8",
            )
            source_db = SourceDB(db_path)
            source_db.insert(
                RtspSourceRow(
                    id=SOURCE_ID,
                    name="Synthetic continuity source",
                    url=f"rtsp://{RTSP_HOST}:{RTSP_PORT}/continuity-source",
                    interval_seconds=None,
                    enabled=True,
                    rtsp_transport="tcp",
                    timeout_seconds=5,
                    output_subdir=None,
                )
            )

            env = os.environ.copy()
            env["PYTHONPATH"] = os.pathsep.join(
                [str(SRC), env.get("PYTHONPATH", "")]
            ).rstrip(os.pathsep)
            env.update(
                {
                    "VIDEO_DIR": str(video_dir),
                    "WANYARD_RECORDER_SOCKET": str(socket_path),
                    "WANYARD_WEB_PORT": str(web_port),
                }
            )
            log_path = root / "process.log"
            log = log_path.open("wb")
            publisher = _Publisher("continuity-source")
            recorder: subprocess.Popen | None = None
            web: subprocess.Popen | None = None

            def launch(command: str) -> subprocess.Popen:
                return subprocess.Popen(
                    [
                        sys.executable,
                        "-c",
                        "from wanyard.cli import main; raise SystemExit(main())",
                        "-c",
                        str(config_path),
                        command,
                    ],
                    cwd=root,
                    env=env,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                )

            def stop_process(proc: subprocess.Popen | None) -> None:
                if proc is None or proc.poll() is not None:
                    return
                proc.terminate()
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait(timeout=5)

            def assert_alive(proc: subprocess.Popen | None, label: str) -> None:
                if proc is not None and proc.poll() is not None:
                    log.flush()
                    detail = log_path.read_text(encoding="utf-8", errors="replace")
                    raise AssertionError(f"{label} exited ({proc.returncode}):\n{detail}")

            try:
                publisher.start()
                recorder = launch("record")
                _wait_for("recorder socket", lambda: socket_path.exists())
                web = launch("serve")
                _wait_for("web status endpoint", lambda: _http_status(web_port))

                def recording_ready() -> dict:
                    assert_alive(recorder, "recorder")
                    assert_alive(web, "web server")
                    status = _http_status(web_port)
                    self.assertTrue(status.get("recording_threads", {}).get(SOURCE_ID))
                    worker = status.get("recording_workers", {}).get(SOURCE_ID, {})
                    self.assertIsNotNone(worker.get("segment_started_ts"))
                    return status

                initial_status: list[dict] = []

                def capture_initial() -> bool:
                    initial_status[:] = [recording_ready()]
                    return True

                _wait_for("recording thread to start", capture_initial)
                initial = initial_status[0]
                self.assertIsInstance(initial, dict)
                first_started = initial["recording_workers"][SOURCE_ID]["segment_started_ts"]
                self.assertIsNotNone(first_started)
                first_size = _recorded_bytes(video_dir)
                _wait_for("recording file to grow", lambda: _recorded_bytes(video_dir) > first_size, timeout=30)

                stop_process(web)
                web = None
                files = list(video_dir.rglob("*.mp4"))
                self.assertEqual(len(files), 1)
                archive = files[0]
                offline_size = archive.stat().st_size
                _wait_for("same MP4 to grow while web is offline",
                          lambda: archive.stat().st_size > offline_size)
                web = launch("serve")

                def recording_survived_restart() -> bool:
                    assert_alive(recorder, "recorder")
                    assert_alive(web, "restarted web server")
                    status = _http_status(web_port)
                    worker = status.get("recording_workers", {}).get(SOURCE_ID, {})
                    return (
                        status.get("recording_threads", {}).get(SOURCE_ID) is True
                        and worker.get("segment_started_ts") == first_started
                    )

                _wait_for("same recorder generation after web restart", recording_survived_restart)
                size_after_restart = archive.stat().st_size
                _wait_for(
                    "recording file to keep growing after web restart",
                    lambda: archive.stat().st_size > size_after_restart,
                    timeout=30,
                )
                from wanyard.recorder import RecorderClient
                client = RecorderClient(str(socket_path))
                source_db.delete(SOURCE_ID)
                client.remove_source(SOURCE_ID)
                self.assertEqual(client.recorder_status(), {})
                stop_process(recorder)
                self.assertFalse(_http_status(web_port)["recorder_connected"])
            finally:
                stop_process(web)
                stop_process(recorder)
                publisher.stop()
                log.close()

            self.assertFalse(socket_path.exists(), "recorder socket was not cleaned up")


def _recorded_bytes(video_dir: Path) -> int:
    return sum(path.stat().st_size for path in video_dir.rglob("*.mp4") if path.is_file())


if __name__ == "__main__":
    unittest.main()
