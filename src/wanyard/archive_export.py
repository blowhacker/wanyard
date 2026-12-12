"""Bounded MP4 export for archived AVIF image sequences."""

from __future__ import annotations

import asyncio
import os
import shutil
import tempfile
from fractions import Fraction
from pathlib import Path

from starlette.background import BackgroundTask
from starlette.requests import Request
from starlette.responses import FileResponse, JSONResponse, Response

MAX_IMAGES = 2400
MAX_INPUT_BYTES = 2 * 1024 * 1024 * 1024
MAX_IMAGE_DIMENSION = 4096
MAX_TOTAL_PIXELS = 10_000_000_000
MIN_FPS = 1
MAX_FPS = 60
MAX_RENDER_CONCURRENCY = 1

_render_slots = asyncio.Semaphore(MAX_RENDER_CONCURRENCY)


def _fps(request: Request) -> int:
    raw = request.query_params.get("fps", "24")
    if not raw.isascii() or not raw.isdecimal():
        raise ValueError("fps must be a whole number from 1 to 60")
    try:
        fps = int(raw)
    except (TypeError, ValueError) as exc:
        raise ValueError("fps must be a whole number from 1 to 60") from exc
    if not MIN_FPS <= fps <= MAX_FPS:
        raise ValueError("fps must be a whole number from 1 to 60")
    return fps


def _inspect(paths: list[Path]) -> tuple[int, int]:
    """Check input budgets and find a common, even output canvas."""
    import av

    if not paths:
        raise ValueError("No AVIF images were selected")
    if len(paths) > MAX_IMAGES:
        raise OverflowError(f"An export can contain at most {MAX_IMAGES} images")
    total_bytes = 0
    total_pixels = 0
    width = height = 0
    for path in paths:
        try:
            size = path.stat().st_size
            total_bytes += size
            if total_bytes > MAX_INPUT_BYTES:
                raise OverflowError("Selected AVIF images exceed the 2 GB export limit")
            with av.open(os.fspath(path)) as source:
                if not source.streams.video:
                    continue
                stream = source.streams.video[0]
                w, h = int(stream.codec_context.width), int(stream.codec_context.height)
            if w <= 0 or h <= 0:
                continue
            if w > MAX_IMAGE_DIMENSION or h > MAX_IMAGE_DIMENSION:
                raise OverflowError("An image exceeds the 4096 pixel dimension limit")
            total_pixels += w * h
            if total_pixels > MAX_TOTAL_PIXELS:
                raise OverflowError("Selected AVIF images exceed the pixel processing limit")
            width, height = max(width, w), max(height, h)
        except FileNotFoundError as exc:
            raise FileNotFoundError(f"An image disappeared before export: {path.name}") from exc
    if width == 0 or height == 0:
        raise ValueError("No decodable AVIF images were selected")
    # yuv420p requires even dimensions.
    return width + width % 2, height + height % 2


def _encode(paths: list[Path], fps: int, output_path: Path) -> None:
    import av
    from PIL import Image, ImageOps

    width, height = _inspect(paths)
    with av.open(os.fspath(output_path), mode="w", format="mp4",
                 options={"movflags": "+faststart"}) as output:
        stream = output.add_stream("libx264", rate=fps)
        stream.width = width
        stream.height = height
        stream.pix_fmt = "yuv420p"
        stream.options = {"preset": "veryfast", "crf": "20", "threads": "2"}
        time_base = Fraction(1, fps)
        written = 0
        for path in paths:
            try:
                with Image.open(path) as source:
                    image = source.convert("RGB")
                    if image.size != (width, height):
                        image = ImageOps.pad(image, (width, height), color="black")
                    video_frame = av.VideoFrame.from_image(image)
            except FileNotFoundError as exc:
                raise FileNotFoundError(f"An image disappeared during export: {path.name}") from exc
            video_frame.pts = written
            video_frame.time_base = time_base
            for packet in stream.encode(video_frame):
                output.mux(packet)
            written += 1
        for packet in stream.encode():
            output.mux(packet)
        if written == 0:
            raise ValueError("No readable AVIF images could be encoded")


async def export(request: Request, paths: list[Path]) -> Response:
    """Encode selected AVIF files and return a temporary MP4 download."""
    try:
        fps = _fps(request)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=422)
    if not paths:
        return JSONResponse({"error": "No AVIF images were selected"}, status_code=422)
    if len(paths) > MAX_IMAGES:
        return JSONResponse({"error": f"An export can contain at most {MAX_IMAGES} images"}, status_code=413)

    if _render_slots.locked():
        return JSONResponse({"error": "Another archive export is running. Try again shortly."}, status_code=409)
    temp_dir = Path(tempfile.mkdtemp(prefix="wanyard-archive-export-"))
    await _render_slots.acquire()
    output_path = temp_dir / "archive.mp4"
    worker = asyncio.create_task(asyncio.to_thread(_encode, paths, fps, output_path))
    try:
        # Shield the worker so cancellation cannot release the concurrency slot
        # or delete its output directory while the encoder is still running.
        try:
            await asyncio.shield(worker)
        except asyncio.CancelledError:
            try:
                await worker
            finally:
                shutil.rmtree(temp_dir, ignore_errors=True)
                raise
        return FileResponse(
            output_path,
            media_type="video/mp4",
            filename="wanyard-archive.mp4",
            background=BackgroundTask(shutil.rmtree, temp_dir, ignore_errors=True),
        )
    except FileNotFoundError as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        return JSONResponse({"error": str(exc)}, status_code=409)
    except OverflowError as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        return JSONResponse({"error": str(exc)}, status_code=413)
    except ValueError as exc:
        shutil.rmtree(temp_dir, ignore_errors=True)
        return JSONResponse({"error": str(exc)}, status_code=422)
    except Exception:
        shutil.rmtree(temp_dir, ignore_errors=True)
        return JSONResponse({"error": "Unable to encode the selected AVIF images"}, status_code=500)
    finally:
        _render_slots.release()
