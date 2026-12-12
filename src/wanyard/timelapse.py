"""One background render at a time, with short-lived, private MP4 files."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
import json
import logging
import re
from pathlib import Path
import tempfile
import threading
import time
import uuid

from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route

from .daylight import daylight_windows
from .timelapse_render import render

LOG = logging.getLogger(__name__)


@dataclass
class Job:
    key: tuple
    folder: tempfile.TemporaryDirectory = field(default_factory=tempfile.TemporaryDirectory)
    cancel: threading.Event = field(default_factory=threading.Event)
    status: dict = field(default_factory=lambda: {"state": "running", "progress": 0})
    times: list[float] = field(default_factory=list)
    task: asyncio.Task | None = None

    @property
    def film(self):
        return Path(self.folder.name) / "film.mp4"

    def progress(self, value):
        self.status["progress"] = value


def error(message, code=400):
    return JSONResponse({"error": message}, status_code=code)


def valid_coordinates(value):
    if not isinstance(value, dict):
        return False
    lat, lon = value.get("latitude"), value.get("longitude")
    return (type(lat) in (float, int) and type(lon) in (float, int)
            and -90 <= lat <= 90 and -180 <= lon <= 180)


class Timelapses:
    def __init__(self, video_dir, db, cameras, source_db=None):
        self.source_db = source_db
        self.video_dir = video_dir
        self.db = db
        self.cameras = cameras
        self.jobs: dict[str, Job] = {}
        self.archive = None

    def routes(self):
        base = "/api/timelapse"
        return [
            Route("/api/settings/location", self.location, methods=["GET", "POST"]),
            Route(base + "/cameras", self.list_cameras),
            Route(base + "/jobs", self.create, methods=["POST"]),
            Route(base + "/jobs/{id}", self.status, methods=["GET", "DELETE"]),
            Route(base + "/jobs/{id}/film.mp4", self.film),
            Route(base + "/jobs/{id}/preview/{name}", self.preview),
        ]

    def saved_location(self):
        if self.source_db is None:
            return None
        raw = self.source_db.get_setting("site_location")
        return json.loads(raw) if raw else None

    async def location(self, request):
        if request.method == "POST":
            if self.source_db is None:
                return error("Settings database unavailable.", 503)
            if request.headers.get("content-type", "").split(";")[0] != "application/json":
                return error("Expected JSON.", 415)
            try:
                value = await request.json()
            except ValueError:
                return error("Invalid location.")
            if value is None:
                await asyncio.to_thread(self.source_db.delete_setting, "site_location")
            else:
                if not valid_coordinates(value):
                    return error("Enter a latitude from −90 to 90 and a longitude from −180 to 180.")
                name = value.get("name", "")
                if not isinstance(name, str) or len(name) > 80:
                    return error("Use a location name of up to 80 characters.")
                location = dict(name=name.strip(), latitude=value["latitude"], longitude=value["longitude"])
                await asyncio.to_thread(self.source_db.set_setting, "site_location", json.dumps(location))
        return JSONResponse({"location": await asyncio.to_thread(self.saved_location)},
                            headers={"Cache-Control": "no-store"})

    async def list_cameras(self, request):
        return JSONResponse(await asyncio.to_thread(self.cameras))

    async def create(self, request):
        if self.db is None or not self.video_dir:
            return error("Recording storage is unavailable.", 503)
        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            return error("Expected JSON.", 415)
        try:
            data = await request.json()
            camera, duration, height = data["camera"], data["duration"], data["height"]
            entire_archive = data.get("preset") == "all"
            if not entire_archive:
                start, end = data["start"], data["end"]
        except (TypeError, ValueError, KeyError):
            return error("Invalid timelapse settings.")
        location = data.get("daylight")
        if location is True:
            location = await asyncio.to_thread(self.saved_location)
            if location is None:
                return error("Set a location in Settings to use Daylight only.")
        elif location is False:
            location = None
        # Accept explicit coordinates from older clients.
        if location is not None:
            if not valid_coordinates(location):
                return error("Enter a valid latitude and longitude.")
            lat, lon = location["latitude"], location["longitude"]
        if type(duration) is not int or type(height) is not int:
            return error("Duration and resolution must be integers.")
        if not entire_archive and not (type(start) is int and type(end) is int
                                       and 0 < start < end <= 253402300799):
            return error("Choose a valid time range.")
        if duration not in (15, 20, 30, 60) or height not in (720, 1080):
            return error("Unsupported duration or resolution.")
        if not camera or camera == "all" or camera not in await asyncio.to_thread(self.cameras):
            return error("Choose an available camera.")
        # Snap to the media clock before choosing the sampling interval or cache key.
        if entire_archive:
            rows = await asyncio.to_thread(self.db.list_segments, camera)
        else:
            rows = await asyncio.to_thread(self.db.list_segments, camera, start, min(end, time.time()))
        closed = [r for r in rows if r["source_id"] == camera and r["end_ts"]
                  and r["media_epoch"] and (r["duration_sec"] or 0) > 0]
        stills = []
        store = None
        if self.archive and data.get("include_stills") is True:
            store, stills = await asyncio.to_thread(
                self.archive.stills, camera, 0 if entire_archive else start,
                time.time() if entire_archive else min(end, time.time()))
        if not closed and not stills:
            return error("No recordings or saved frames overlap this range.")
        closed.sort(key=lambda r: r["media_epoch"])
        first = min([r["media_epoch"] for r in closed] + stills[:1])
        last = min(time.time(), max([r["media_epoch"] + r["duration_sec"] for r in closed]
                                    + [t + .001 for t in stills[-1:]]))
        start, end = (first, last) if entire_archive else (max(start, first), min(end, last))
        if start >= end:
            return error("No completed recordings overlap this range.")
        windows = None
        if location is not None:
            windows = daylight_windows(start, end, lat, lon)
            if not windows:
                return error("This range is entirely at night. Include daylight or turn off Daylight only.")
            start, end = windows[0][0], windows[-1][1]
        if stills:
            # Sample only covered time, avoiding overnight holds in older history.
            coverage = [(r["media_epoch"], r["media_epoch"] + r["duration_sec"]) for r in closed]
            lo = prev = stills[0]
            for ts in stills[1:]:
                if ts - prev > 3603:
                    coverage.append((lo, prev + .001))
                    lo = ts
                prev = ts
            coverage.append((lo, prev + .001))
            merged = []
            for a, b in sorted(coverage):
                if merged and a <= merged[-1][1]:
                    merged[-1] = (merged[-1][0], max(b, merged[-1][1]))
                else:
                    merged.append((a, b))
            spans = windows or [(start, end)]
            windows = []
            j = 0
            for a, b in merged:
                while j < len(spans) and spans[j][1] <= a:
                    j += 1
                k = j
                while k < len(spans) and spans[k][0] < b:
                    lo, hi = spans[k]
                    windows.append((max(a, lo), min(b, hi)))
                    k += 1
            if not windows:
                return error("No footage in the selected daylight hours.")
            start, end = windows[0][0], windows[-1][1]
        key = camera, start, end, duration, height, tuple(windows or ()), len(stills)
        for ident, job in self.jobs.items():
            if job.key == key and job.status["state"] == "done":
                return JSONResponse({"id": ident, "start": start, "end": end})
        if any(j.status["state"] == "running" for j in self.jobs.values()):
            return error("Another timelapse is rendering. Try again shortly.", 409)
        while len(self.jobs) >= 4:
            self.expire(next(iter(self.jobs)))
        ident = uuid.uuid4().hex
        job = self.jobs[ident] = Job(key)
        job.task = asyncio.create_task(self.run(ident, job, closed, windows, stills, store))
        return JSONResponse({"id": ident, "start": start, "end": end}, status_code=202)

    async def run(self, ident, job, closed, windows, stills, store):
        _, start, end, duration, height, _, _ = job.key
        try:
            times = await asyncio.to_thread(
                render, Path(self.video_dir), closed, start, end, duration, height,
                job.film, job.progress, job.cancel, on_frame=job.times.append, windows=windows,
                stills=stills, store=store)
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
        status = job.status.copy()
        if status["state"] == "running" and job.film.with_name("preview.m3u8").is_file():
            status.update(preview=True, times=job.times.copy())
        return JSONResponse(status, headers={"Cache-Control": "no-store"})

    async def preview(self, request):
        job = self.jobs.get(request.path_params["id"])
        name = request.path_params["name"]
        if not job or not re.fullmatch(r"preview\.m3u8|init\.mp4|preview[0-9]+\.m4s", name):
            return error("Preview unavailable.", 404)
        path = job.film.with_name(name)
        if not path.is_file():
            return error("Preview unavailable.", 404)
        mime = "application/vnd.apple.mpegurl" if name.endswith(".m3u8") else "video/mp4"
        return FileResponse(path, media_type=mime, headers={"Cache-Control": "no-store"})

    async def film(self, request):
        job = self.jobs.get(request.path_params["id"])
        if not job or job.status["state"] != "done":
            return error("Film unavailable. Please render again.", 404)
        return FileResponse(job.film, media_type="video/mp4",
                            headers={"Cache-Control": "private, no-store"})
