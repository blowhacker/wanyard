"""Independent still archive sampled from completed recordings."""
import asyncio
from bisect import bisect_right
from itertools import accumulate
from contextlib import ExitStack, closing, contextmanager
import heapq
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import shutil
import sqlite3
import time

from starlette.responses import FileResponse, JSONResponse
from starlette.routing import Route

from .daylight import daylight_windows

LOG = logging.getLogger(__name__)
DEFAULTS = dict(enabled=False, interval=5, resolution=1080, daylight=False, days=0, limit=100)
SUFFIX = {"full": ".avif", "preview": ".preview.jpg", "thumb": ".thumb.jpg"}


def valid(settings):
    return (isinstance(settings, dict) and settings.keys() == DEFAULTS.keys()
            and all(type(settings[k]) is type(v) for k, v in DEFAULTS.items())
            and settings["interval"] in (1, 5, 10, 15, 60)
            and settings["resolution"] in (0, 720, 1080)
            and 0 <= settings["days"] <= 36500 and 1 <= settings["limit"] <= 10000)


def windows(location, start, end):
    if not location:
        return []
    return daylight_windows(start, end, location["latitude"], location["longitude"])


def samples(rows, step, after, sun):
    # Centre each UTC bucket so segment boundaries rarely coincide with seeks.
    jobs = {}
    for row in rows:
        epoch = row["media_epoch"]
        end = epoch + row["duration_sec"]
        target = math.ceil((max(epoch, after) - step / 2) / step) * step + step // 2
        while target < end:
            if sun is None or any(a <= target < b for a, b in sun):
                jobs[target] = row
            target += step
    return sorted(jobs.items())


def timed_frames(frames, limit):
    """Match the player's clock. Collapse long outages and nights to one tick."""
    if len(frames) < 2:
        return frames
    minutes = [max(1, math.floor((b-a)/60 + .5)) for a, b in zip(frames, frames[1:])]
    tick = min(60, min(minutes))
    durations = [gap if gap <= 60 else tick for gap in minutes] + [tick]
    ends = list(accumulate(durations))
    count = min(limit, max(2, round(ends[-1]/tick)))
    # Sample on the compressed clock without materialising a frame per minute.
    return [frames[bisect_right(ends, i*(ends[-1]-tick)/(count-1))] for i in range(count)]


def extract(root, row, target, height):
    import av
    root = root.resolve()
    path = (root / row["path"]).resolve()
    path.relative_to(root)
    epoch = row["media_epoch"]
    with av.open(str(path)) as video:
        stream = video.streams.video[0]
        stream.thread_count = 1
        video.seek(int((target - epoch) / float(stream.time_base)), stream=stream,
                   backward=True, any_frame=False)
        for frame in video.decode(stream):
            if frame.time is None or frame.time < 0:
                continue
            ts = epoch + float(frame.time)
            if ts < target - 3:
                continue
            if ts >= epoch + row["duration_sec"] or ts > target + 3:
                break
            h = min(height or frame.height, frame.height)
            w = round(frame.width * h / frame.height)
            return round(ts * 1000), frame.reformat(width=w, height=h, format="rgb24").to_image()
    raise ValueError("No frame near sample time")


class Store:
    def __init__(self, root, camera=None):
        self.root = root if camera is None else root / hashlib.sha256(camera.encode()).hexdigest()

    @classmethod
    def existing(cls, root):
        # Include archives of disabled or removed cameras in the disk budget.
        for path in root.glob("*/index.sqlite"):
            folder = path.parent
            if (len(folder.name) == 64 and all(c in "0123456789abcdef" for c in folder.name)
                    and not folder.is_symlink() and not path.is_symlink()):
                yield cls(folder)

    def path(self, stamp, kind="full"):
        return self.root / str(stamp // 86400000) / (str(stamp) + SUFFIX[kind])

    @contextmanager
    def connect(self):
        self.root.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(self.root / "index.sqlite")
        try:
            with db:
                db.execute("CREATE TABLE IF NOT EXISTS frames (stamp INTEGER PRIMARY KEY, "
                           "target INTEGER UNIQUE, size INTEGER NOT NULL)")
                db.execute("CREATE TABLE IF NOT EXISTS cutoff (target INTEGER)")
                yield db
        finally:
            db.close()

    def stats(self):
        if not self.root.exists():
            return 0, 0, None, None
        with self.connect() as db:
            return db.execute("SELECT count(*),coalesce(sum(size),0),min(stamp)/1000.,"
                              "max(stamp)/1000. FROM frames").fetchone()

    def save(self, target, stamp, image):
        path = self.path(stamp)
        path.parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as db:
            if db.execute("SELECT 1 FROM frames WHERE stamp=? OR target=?", (stamp, target)).fetchone():
                return
            try:
                image.save(path, "AVIF", quality=45, speed=6, max_threads=2)
                db.execute("INSERT INTO frames VALUES(?,?,?)", (stamp, target, path.stat().st_size))
                db.commit()
            except Exception:
                path.unlink(missing_ok=True)
                raise

    def prune(self, oldest, limit):
        with self.connect() as db:
            total = db.execute("SELECT coalesce(sum(size),0) FROM frames").fetchone()[0]
            while True:
                row = db.execute("SELECT stamp,target,size FROM frames ORDER BY stamp LIMIT 1").fetchone()
                if not row or (row[0] >= oldest * 1000 and total <= limit):
                    break
                stamp, target, size = row
                for kind in SUFFIX:
                    self.path(stamp, kind).unlink(missing_ok=True)
                total -= size
                db.execute("DELETE FROM frames WHERE stamp=?", (stamp,))
                db.execute("DELETE FROM cutoff")
                db.execute("INSERT INTO cutoff VALUES(?)", (target,))
            # A cap eviction must not trigger another backfill on restart.
            return db.execute("SELECT coalesce(max(target),0) FROM cutoff").fetchone()[0]

    def occupied(self, since, step):
        # Scheduled targets are stable even if the decoded keyframe was early.
        with self.connect() as db:
            return {t // step for t, in db.execute(
                "SELECT target FROM frames WHERE target >= ?", (since - step,))}


def enforce_budget(root, limit_bytes):
    """Find the oldest frames across stores, then prune each store once."""
    stores = list(Store.existing(root))
    budgets = [store.stats()[1] for store in stores]
    excess = sum(budgets) - limit_bytes
    if excess <= 0:
        return
    # Release SQLite readers before writing. Only the capture worker mutates stores.
    changed = set()
    with ExitStack() as stack:
        streams = []
        for i, store in enumerate(stores):
            db = stack.enter_context(store.connect())
            cursor = db.execute("SELECT stamp,?,size FROM frames ORDER BY stamp", (i,))
            # A partially consumed cursor can keep SQLite's read lock after close().
            streams.append(stack.enter_context(closing(cursor)))
        for _, i, size in heapq.merge(*streams):
            budgets[i] -= size
            excess -= size
            changed.add(i)
            if excess <= 0:
                break
    for i in changed:
        stores[i].prune(0, budgets[i])


class Archive:
    def __init__(self, timelapses):
        self.source = timelapses
        self.root = Path(os.getenv("WANYARD_ARCHIVE_DIR", "data/timelapse"))
        self.progress = {}
        self.retry_after = {}
        self.wake = asyncio.Event()

    def budget(self):
        db = self.source.source_db
        return int(db.get_setting("timelapse_storage_gb") or 0) if db is not None else 0

    def storage(self):
        return {"limit": self.budget(),
                "bytes": sum(store.stats()[1] for store in Store.existing(self.root))}

    async def set_budget(self, request):
        if self.source.source_db is None:
            return JSONResponse({"error": "Settings database unavailable."}, 503)
        if request.headers.get("content-type", "").split(";")[0] != "application/json":
            return JSONResponse({"error": "Expected JSON."}, 415)
        try:
            data = await request.json()
        except ValueError:
            data = None
        limit = data.get("limit") if isinstance(data, dict) else None
        if type(limit) is not int or not 0 <= limit <= 1000000:
            return JSONResponse({"error": "Enter a whole number of GB from 0 to 1,000,000."}, 400)
        await asyncio.to_thread(self.source.source_db.set_setting, "timelapse_storage_gb", limit)
        self.wake.set()
        return JSONResponse(await asyncio.to_thread(self.storage))

    def settings(self, camera):
        db = self.source.source_db
        raw = db.get_setting("archive:" + camera) if db is not None else None
        return json.loads(raw) if raw else DEFAULTS.copy()

    def status(self, camera):
        count, size, first, last = Store(self.root, camera).stats()
        pending, error = self.progress.get(camera, (0, None))
        return dict(id=camera, **self.settings(camera), count=count, bytes=size,
                    oldest=first, newest=last, pending=pending, error=error)

    def rows(self, camera):
        if self.source.db is None:
            return []
        return [r for r in self.source.db.list_segments(camera)
                if r["source_id"] == camera and r["end_ts"] and r["media_epoch"]
                and (r["duration_sec"] or 0) > 0]

    def plan(self, camera, config):
        store = Store(self.root, camera)
        oldest = time.time() - config["days"] * 86400 if config["days"] else 0
        cutoff = store.prune(oldest, config["limit"] * 10**9)
        rows = self.rows(camera)
        if not rows:
            return []
        sun = None
        if config["daylight"]:
            location = self.source.saved_location()
            if not location:
                raise ValueError("Set a location in Settings to resume daylight capture.")
            sun = windows(location, min(r["media_epoch"] for r in rows), time.time() + 1)
        step = config["interval"] * 60
        since = max(cutoff + 1, oldest, min(r["media_epoch"] for r in rows))
        occupied = store.occupied(since, step)
        now = time.monotonic()
        self.retry_after = {key: until for key, until in self.retry_after.items() if until > now}
        return [(target, row) for target, row in samples(rows, step, since, sun)
                if target // step not in occupied and (camera, target) not in self.retry_after]

    def capture(self, camera, config, target, row):
        store = Store(self.root, camera)
        if shutil.disk_usage(store.root).free < 2 * 10**9:
            raise OSError("Less than 2 GB free")
        import av
        try:
            stamp, image = extract(Path(self.source.video_dir), row, target, config["resolution"])
        except FileNotFoundError:
            raise
        except av.error.FFmpegError as exc:
            raise ValueError("Recording could not be decoded") from exc
        if config["daylight"] and not windows(self.source.saved_location(), stamp/1000, stamp/1000+.001):
            return False
        store.save(target, stamp, image)
        return True

    async def run(self):
        while True:
            self.wake.clear()
            busy = False
            try:
                for camera in await asyncio.to_thread(self.source.cameras):
                    try:
                        config = await asyncio.to_thread(self.settings, camera)
                        if not config["enabled"]:
                            self.progress.pop(camera, None)
                            continue
                        jobs = await asyncio.to_thread(self.plan, camera, config)
                        pending = len(jobs)
                        error = None
                        self.progress[camera] = pending, error
                        for target, row in jobs[:12]:
                            if self.wake.is_set():
                                break
                            saved = False
                            try:
                                saved = await asyncio.to_thread(self.capture, camera, config, target, row)
                            except FileNotFoundError:
                                error = "An older recording expired during backfill."
                            except OSError:
                                raise
                            except Exception:
                                LOG.warning("Skipped archive sample %s %s", camera, target, exc_info=True)
                                error = "A recording could not be decoded."
                            if not saved:
                                # Missing or corrupt input must not starve newer recordings.
                                self.retry_after[camera, target] = time.monotonic() + 3600
                            pending -= 1
                            self.progress[camera] = pending, error
                        busy |= len(jobs) > 12
                    except Exception as exc:
                        LOG.warning("Archive paused for %s", camera, exc_info=True)
                        self.progress[camera] = 0, str(exc) if isinstance(exc, ValueError) else "Capture paused. Check disk space and logs."
                limit = await asyncio.to_thread(self.budget)
                if limit:
                    await asyncio.to_thread(enforce_budget, self.root, limit * 10**9)
            except Exception:
                LOG.exception("Archive scan failed")
            try:
                await asyncio.wait_for(self.wake.wait(), .2 if busy else 30)
            except asyncio.TimeoutError:
                pass

    def stills(self, camera, start, end):
        store = Store(self.root, camera)
        with store.connect() as db:
            frames = [r[0]/1000 for r in db.execute(
                "SELECT stamp FROM frames WHERE stamp BETWEEN ? AND ? ORDER BY stamp",
                (round(start*1000), round(end*1000)))]
        return store, frames

    def manifest(self, camera, start, end):
        _, frames = self.stills(camera, start, end)
        location = self.source.saved_location()
        sun = windows(location, frames[0], frames[-1] + .001) if frames else []
        recordings = sorted((r["media_epoch"], r["media_epoch"] + r["duration_sec"])
                            for r in self.rows(camera))
        return dict(frames=frames, recordings=recordings, daylight=sun, hasLocation=bool(location))

    async def handle(self, request):
        camera = request.path_params.get("camera")
        cameras = await asyncio.to_thread(self.source.cameras)
        if not camera:
            items = await asyncio.to_thread(lambda: [self.status(c) for c in cameras])
            storage = await asyncio.to_thread(self.storage)
            return JSONResponse({"cameras": items, "storage": storage}, headers={"Cache-Control": "no-store"})
        if camera not in cameras:
            return JSONResponse({"error": "Unknown camera."}, 404)
        if request.method == "POST":
            if request.headers.get("content-type", "").split(";")[0] != "application/json":
                return JSONResponse({"error": "Expected JSON."}, 415)
            try:
                config = await request.json()
            except ValueError:
                config = None
            if not valid(config):
                return JSONResponse({"error": "Invalid archive settings."}, 400)
            if self.source.source_db is None or self.source.db is None:
                return JSONResponse({"error": "Recording database unavailable."}, 503)
            if config["enabled"] and config["daylight"] and not await asyncio.to_thread(self.source.saved_location):
                return JSONResponse({"error": "Save a location before enabling daylight capture."}, 400)
            await asyncio.to_thread(self.source.source_db.set_setting, "archive:" + camera, json.dumps(config))
            self.wake.set()
            return JSONResponse(await asyncio.to_thread(self.status, camera))
        store = Store(self.root, camera)
        if "kind" in request.path_params:
            kind = request.path_params["kind"]
            try:
                stamp = round(float(request.path_params["epoch"]) * 1000)
                if kind not in SUFFIX or not 0 < stamp < 253402300800000:
                    raise ValueError
                # Older open tabs may still request /thumb or /preview.
                path = store.path(stamp)
                if not await asyncio.to_thread(path.is_file):
                    raise ValueError
            except (ValueError, OverflowError):
                return JSONResponse({"error": "Frame unavailable."}, 404)
            return FileResponse(path, media_type="image/avif",
                                headers={"Cache-Control": "private, max-age=3600"})
        query = request.query_params
        try:
            start, end = float(query.get("start", 0)), float(query.get("end", 253402300799))
            if not 0 <= start <= end <= 253402300799:
                raise ValueError
        except ValueError:
            return JSONResponse({"error": "Invalid range."}, 400)
        result = await asyncio.to_thread(self.manifest, camera, start, end)
        if request.url.path.endswith("/export"):
            from .archive_export import MAX_IMAGES, export
            frames = result["frames"]
            if query.get("daylight") == "1":
                sun = iter(result["daylight"])
                lo, hi = next(sun, (math.inf, math.inf))
                selected = []
                for ts in frames:
                    while ts >= hi:
                        lo, hi = next(sun, (math.inf, math.inf))
                    if ts >= lo:
                        selected.append(ts)
                frames = selected
            if not frames:
                return JSONResponse({"error": "No archived frames in range."}, 404)
            frames = await asyncio.to_thread(timed_frames, frames, MAX_IMAGES)
            return await export(request, [store.path(round(ts*1000)) for ts in frames])
        return JSONResponse(result, headers={"Cache-Control": "no-store"})

    def routes(self):
        base = "/api/archive"
        camera = base + "/{camera}"
        return [Route(base, self.handle),
                Route("/api/settings/archive-storage", self.set_budget, methods=["POST"]),
                Route(camera, self.handle, methods=["POST"]),
                Route(camera + "/frames", self.handle), Route(camera + "/export", self.handle),
                Route(camera + "/{epoch}/{kind}", self.handle)]
