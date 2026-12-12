"""One background render at a time, with short-lived, private MP4 files."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import logging
from pathlib import Path
import tempfile
import threading
import time
import uuid

from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route

from .timelapse_render import render

LOG = logging.getLogger(__name__)


@dataclass
class Job:
    key: tuple
    folder: tempfile.TemporaryDirectory = field(default_factory=tempfile.TemporaryDirectory)
    cancel: threading.Event = field(default_factory=threading.Event)
    status: dict = field(default_factory=lambda: {"state": "running", "progress": 0})
    task: asyncio.Task | None = None

    @property
    def film(self):
        return Path(self.folder.name) / "film.mp4"

    def progress(self, value):
        self.status["progress"] = value


def error(message, code=400):
    return JSONResponse({"error": message}, status_code=code)


class Timelapses:
    def __init__(self, video_dir, db, cameras):
        self.video_dir = video_dir
        self.db = db
        self.cameras = cameras
        self.jobs: dict[str, Job] = {}

    def routes(self):
        base = "/api/timelapse"
        return [
            Route(base + "/cameras", self.list_cameras),
            Route(base + "/jobs", self.create, methods=["POST"]),
            Route(base + "/jobs/{id}", self.status, methods=["GET", "DELETE"]),
            Route(base + "/jobs/{id}/film.mp4", self.film),
        ]

    async def list_cameras(self, request):
        return JSONResponse(await asyncio.to_thread(self.cameras))

    async def create(self, request):
        if self.db is None or not self.video_dir:
            return error("Recording storage is unavailable.", 503)
        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            return error("Expected JSON.", 415)
        try:
            data = await request.json()
            camera, start, end, duration, height = key = tuple(
                data[k] for k in ("camera", "start", "end", "duration", "height"))
        except (TypeError, ValueError, KeyError):
            return error("Invalid timelapse settings.")
        if not all(type(n) is int for n in (start, end, duration, height)):
            return error("Times, duration and resolution must be integers.")
        if not 0 < start < end <= time.time() + 60 or end - start > 7 * 86400:
            return error("Choose a past interval of up to seven days.")
        if duration not in (15, 20, 30, 60) or height not in (720, 1080):
            return error("Unsupported duration or resolution.")
        if not camera or camera == "all" or camera not in await asyncio.to_thread(self.cameras):
            return error("Choose an available camera.")
        for ident, job in self.jobs.items():
            if job.key == key and job.status["state"] == "done":
                return JSONResponse({"id": ident})
        if any(j.status["state"] == "running" for j in self.jobs.values()):
            return error("Another timelapse is rendering. Try again shortly.", 409)
        while len(self.jobs) >= 4:
            self.expire(next(iter(self.jobs)))
        ident = uuid.uuid4().hex
        job = self.jobs[ident] = Job(key)
        job.task = asyncio.create_task(self.run(ident, job))
        return JSONResponse({"id": ident}, status_code=202)

    def encode(self, job):
        camera, start, end, duration, height = job.key
        rows = self.db.list_segments(camera, start, end)
        closed = [r for r in rows if r["source_id"] == camera and r["end_ts"]
                  and r["media_epoch"] and (r["duration_sec"] or 0) > 0]
        if not closed:
            raise ValueError("No completed recordings in this range. Try an earlier time.")
        closed.sort(key=lambda r: r["media_epoch"])
        return render(Path(self.video_dir), closed, start, end, duration, height,
                      job.film, job.progress, job.cancel)

    async def run(self, ident, job):
        try:
            times = await asyncio.to_thread(self.encode, job)
            job.status.update(state="done", progress=100, times=times,
                              missing=max(0, job.key[3] * 30 - len(times)))
        except ValueError as exc:
            job.status.update(state="error", error=str(exc))
        except Exception:
            if not job.cancel.is_set():
                LOG.exception("timelapse failed")
            job.status.update(state="error", error="Unable to encode this range.")
        finally:
            if job.cancel.is_set():
                job.status = {"state": "cancelled", "progress": job.status["progress"]}
            if job.status["state"] != "done":
                job.folder.cleanup()
            asyncio.get_running_loop().call_later(3600, self.expire, ident)

    def expire(self, ident):
        job = self.jobs.pop(ident, None)
        if job:
            job.folder.cleanup()

    async def close(self):
        for job in self.jobs.values():
            job.cancel.set()
        await asyncio.gather(*(job.task for job in self.jobs.values()))
        for ident in list(self.jobs):
            self.expire(ident)

    async def status(self, request):
        job = self.jobs.get(request.path_params["id"])
        if not job:
            return error("Render expired. Please render again.", 404)
        if request.method == "DELETE" and job.status["state"] == "running":
            job.cancel.set()
            await asyncio.shield(job.task)
        return JSONResponse(job.status, headers={"Cache-Control": "no-store"})

    async def film(self, request):
        job = self.jobs.get(request.path_params["id"])
        if not job or job.status["state"] != "done":
            return error("Film unavailable. Please render again.", 404)
        return FileResponse(job.film, media_type="video/mp4",
                            headers={"Cache-Control": "private, no-store"})
