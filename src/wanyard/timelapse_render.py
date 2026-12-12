"""Video rendering primitives for the archive timelapse endpoint."""

from __future__ import annotations

from bisect import bisect_left
import math
import os
import subprocess
import threading
from pathlib import Path
from typing import Callable

from .daylight import sample_windows


def render(
    video_dir: Path,
    rows: list[dict],
    start: int,
    end: int,
    duration: int,
    height: int,
    output: Path,
    progress: Callable[[int], None],
    cancelled: threading.Event,
    on_frame: Callable[[float], None] | None = None,
    windows: list[tuple[float, float]] | None = None,
    stills=None,
    store=None,
) -> list[float]:
    """Render a silent 30fps timelapse and return each frame's source epoch.

    ``duration`` is the requested output duration in seconds. Source frames are
    sampled evenly over ``[start, end)``. Long source intervals use nearby
    keyframes; short intervals decode to the closest frame for accurate timing.
    """
    import av

    if end <= start or duration <= 0 or height <= 0:
        raise ValueError("Timelapse start, end, duration and height must be positive")
    if height % 2:
        height += 1
    width = height * 16 // 9
    width += width % 2
    root = Path(video_dir).resolve()
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    temp_output = output.with_name(output.stem + ".rendering" + output.suffix)

    # Targets are exclusive of end, matching the requested source interval.
    frame_count = max(1, int(duration) * 30)
    step, targets = sample_windows(windows if windows is not None else [(start, end)], frame_count)

    # Resolve and validate every path before starting an encoder. This also
    # blocks symlinks inside the archive that point outside it.
    resolved_rows: list[tuple[dict, Path, float, float]] = []
    for row in sorted(rows, key=lambda item: float(item["media_epoch"])):
        rel = Path(str(row["path"]))
        path = (root / rel).resolve()
        try:
            path.relative_to(root)
        except ValueError as exc:
            raise ValueError(f"Timelapse segment is outside the video directory: {rel}") from exc
        epoch = float(row["media_epoch"])
        length = float(row["duration_sec"])
        if math.isfinite(epoch) and math.isfinite(length) and length > 0:
            resolved_rows.append((row, path, epoch, epoch + length))

    # Publish complete one-second fragments atomically for the player.
    playlist = output.with_name("preview.m3u8")
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "yuv420p", "-s", f"{width}x{height}",
        "-r", "30", "-i", "-", "-an", "-c:v", "libx264", "-threads", "3",
        "-preset", "veryfast", "-crf", "18", "-g", "30", "-sc_threshold", "0",
        "-bf", "0", "-f", "hls", "-hls_time", "1", "-hls_playlist_type", "event",
        "-hls_segment_type", "fmp4", "-hls_flags", "temp_file+independent_segments",
        str(playlist),
    ]
    encoder = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                               stderr=subprocess.PIPE)
    actual_times: list[float] = []
    last_time = -math.inf
    completed = 0
    progress(0)

    def send_frame(frame, epoch: float, hold=False) -> None:
        nonlocal last_time
        if epoch < start or epoch >= end or epoch < last_time or (not hold and epoch <= last_time + 1e-6):
            return
        scaled = frame.reformat(width=width, height=height, format="yuv420p")
        assert encoder.stdin is not None
        encoder.stdin.write(scaled.to_ndarray().tobytes())
        actual_times.append(epoch)
        if on_frame:
            on_frame(epoch)
        last_time = epoch

    def decode(stream, container, target, lo, hi, epoch, segment_end):
        offset = max(0.0, target - epoch)
        container.seek(int(offset / float(stream.time_base)), stream=stream,
                       backward=True, any_frame=False)
        chosen = None
        for frame in container.decode(stream):
            if cancelled.is_set():
                raise InterruptedError("Timelapse render cancelled")
            if frame.time is None:
                continue
            ts = epoch + float(frame.time)
            if ts < max(lo, epoch - .05) or ts >= segment_end + .1:
                continue
            if ts >= hi:
                break
            if step >= 3:
                return frame, ts
            if chosen is None or abs(ts-target) + 1e-6 < abs(chosen[1]-target):
                chosen = frame, ts
            if ts >= target:
                break
        return chosen

    def source_frames():
        # Walk targets in time order, reusing the open segment between seeks.
        index = 0
        container = stream = None
        opened = -1
        try:
            for target, lo, hi in targets:
                if cancelled.is_set():
                    raise InterruptedError("Timelapse render cancelled")
                while index < len(resolved_rows) and resolved_rows[index][3] <= target:
                    index += 1
                chosen = None
                if index < len(resolved_rows) and resolved_rows[index][2] <= target:
                    _, path, epoch, segment_end = resolved_rows[index]
                    try:
                        if opened != index:
                            if container:
                                container.close()
                            opened, stream, container = index, None, None
                            container = av.open(os.fspath(path))
                            if container.streams.video:
                                stream = container.streams.video[0]
                                stream.thread_count = 1
                                stream.codec_context.skip_frame = "DEFAULT" if step < 3 else "NONKEY"
                        if stream:
                            chosen = decode(stream, container, target, lo, hi, epoch, segment_end)
                    except InterruptedError:
                        raise
                    except (av.error.FFmpegError, OSError):
                        pass
                yield target, lo, hi, chosen
        finally:
            if container:
                container.close()

    try:
        cached = None
        for completed, (target, lo, hi, chosen) in enumerate(source_frames(), 1):
            if chosen and chosen[1] > last_time:
                send_frame(*chosen)
            elif stills:
                # Keep repeated samples of a sparse still for their allotted time.
                pos = bisect_left(stills, target)
                nearby = [t for t in stills[max(0, pos-1):pos+1]
                          if lo <= t < hi and t >= last_time and abs(t-target) <= 3603]
                if nearby:
                    ts = min(nearby, key=lambda t: abs(t-target))
                    if cached is None or cached[0] != ts:
                        from PIL import Image
                        try:
                            with Image.open(store.path(round(ts*1000))) as image:
                                cached = ts, av.VideoFrame.from_image(image.convert("RGB"))
                        except OSError:
                            cached = None
                    if cached:
                        send_frame(cached[1], ts, hold=True)
            progress(min(99, int(completed * 100 / frame_count)))

        if not actual_times:
            raise ValueError("No readable video frames were found in the selected time range")
        assert encoder.stdin is not None
        encoder.stdin.close()
        stderr = encoder.stderr.read() if encoder.stderr else b""
        status = encoder.wait()
        if encoder.stderr:
            encoder.stderr.close()
        if status:
            raise RuntimeError("Timelapse encoding failed" + (f": {stderr.decode(errors='replace').strip()}" if stderr else ""))
        if cancelled.is_set():
            raise InterruptedError("Timelapse render cancelled")
        # Reuse the encoded video for the standalone, seekable download.
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-i", str(playlist),
            "-c", "copy", "-movflags", "+faststart", str(temp_output),
        ], check=True, timeout=90)
        os.replace(temp_output, output)
        progress(100)
        return actual_times
    except BaseException:
        if encoder.poll() is None:
            encoder.terminate()
            try:
                encoder.wait(timeout=5)
            except subprocess.TimeoutExpired:
                encoder.kill()
                encoder.wait()
        if encoder.stdin and not encoder.stdin.closed:
            encoder.stdin.close()
        if encoder.stderr:
            encoder.stderr.close()
        try:
            temp_output.unlink()
        except FileNotFoundError:
            pass
        raise
