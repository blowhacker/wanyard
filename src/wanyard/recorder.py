"""Private recorder control socket shared only with the web service."""
from __future__ import annotations

import fcntl
import json
import os
from pathlib import Path
import signal
import socket
import socketserver
import threading

from .runner import CaptureWorker


class RecorderClient:
    def __init__(self, path: str):
        self.path = path

    def _call(self, command: dict, timeout: float):
        with socket.socket(socket.AF_UNIX) as conn:
            conn.settimeout(timeout)
            conn.connect(self.path)
            conn.sendall(json.dumps(command).encode() + b"\n")
            with conn.makefile("rb") as response:
                line = response.readline(1024 * 1024)
            if not line:
                raise ConnectionError("recorder disconnected")
            result = json.loads(line)
            if "error" in result:
                raise OSError(result["error"])
            return result["data"]

    def recorder_status(self):
        return self._call({"action": "status"}, 2)

    def remove_source(self, source_id: str):
        self._call({"action": "remove", "id": source_id}, 45)


class _Handler(socketserver.StreamRequestHandler):
    def handle(self):
        self.connection.settimeout(3)
        worker = self.server.worker
        try:
            request = json.loads(self.rfile.readline(4096))
            if request["action"] == "status":
                data = worker.recorder_status()
            elif request["action"] == "remove":
                worker.remove_source(request["id"])
                data = None
            else:
                raise ValueError("unknown command")
            reply = {"data": data}
        except (ValueError, KeyError, TypeError, OSError, RuntimeError) as exc:
            reply = {"error": str(exc)}
        self.wfile.write(json.dumps(reply).encode() + b"\n")


def run(worker: CaptureWorker, path: str):
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    # Acquire before unlinking a stale socket or starting any camera.
    with open(path + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        endpoint = Path(path)
        if endpoint.is_socket():
            endpoint.unlink()
        with socketserver.UnixStreamServer(path, _Handler) as server:
            endpoint.chmod(0o600)
            server.worker = worker
            server.timeout = 0.5
            try:
                worker.start()
                while not stop.is_set():
                    server.handle_request()
            finally:
                endpoint.unlink(missing_ok=True)
                worker.stop()
    return 0


def check():
    workers = RecorderClient(os.environ["WANYARD_RECORDER_SOCKET"]).recorder_status()
    return int(any(not status["thread_alive"] for status in workers.values()))
