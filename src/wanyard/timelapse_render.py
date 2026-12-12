"""Video rendering primitives for the archive timelapse endpoint."""

from __future__ import annotations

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

    def send_frame(frame, epoch: float) -> None:
        nonlocal last_time
        if epoch < start or epoch >= end or epoch <= last_time + 1e-6:
            return
        scaled = frame.reformat(width=width, height=height, format="yuv420p")
        assert encoder.stdin is not None
        encoder.stdin.write(scaled.to_ndarray().tobytes())
        actual_times.append(epoch)
        if on_frame:
            on_frame(epoch)
        last_time = epoch

    try:
        # Process all targets for a segment together, keeping each container
        # open once even when many output frames come from it.
        by_row: dict[int, list[tuple[float, float, float]]] = {}
        row_index = 0
        for target, lo, hi in targets:
            while row_index < len(resolved_rows) and resolved_rows[row_index][3] <= target:
                row_index += 1
            if row_index < len(resolved_rows) and resolved_rows[row_index][2] <= target:
                by_row.setdefault(row_index, []).append((target, lo, hi))

        for index, (_, path, epoch, segment_end) in enumerate(resolved_rows):
            previous = completed
            wanted = by_row.get(index, ())
            if not wanted:
                continue
            if cancelled.is_set():
                raise InterruptedError("Timelapse render cancelled")
            try:
                with av.open(os.fspath(path)) as container:
                    if not container.streams.video:
                        completed = previous + len(wanted)
                        continue
                    stream = container.streams.video[0]
                    stream.thread_count = 1
                    accurate = step < 3.0
                    stream.codec_context.skip_frame = "DEFAULT" if accurate else "NONKEY"
                    for target, lo, hi in wanted:
                        if cancelled.is_set():
                            raise InterruptedError("Timelapse render cancelled")
                        offset = max(0.0, target - epoch)
                        container.seek(int(offset / float(stream.time_base)), stream=stream,
                                       backward=True, any_frame=False)
                        decoded = iter(container.decode(stream))
                        chosen = None
                        chosen_epoch = None
                        for frame in decoded:
                            if cancelled.is_set():
                                raise InterruptedError("Timelapse render cancelled")
                            if frame.time is None:
                                continue
                            frame_epoch = epoch + float(frame.time)
                            if frame_epoch < epoch - 0.05 or frame_epoch >= segment_end + 0.1:
                                continue
                            # A backward seek can return a keyframe before sunrise.
                            if frame_epoch < lo:
                                continue
                            if frame_epoch >= hi:
                                break
                            if not accurate:
                                chosen, chosen_epoch = frame, frame_epoch
                                break
                            # Decode forward to target and retain the closest
                            # neighboring frame rather than an arbitrary keyframe.
                            if chosen is None or abs(frame_epoch - target) + 1e-6 < abs(chosen_epoch - target):
                                chosen, chosen_epoch = frame, frame_epoch
                            if frame_epoch >= target:
                                break
                        if chosen is not None:
                            send_frame(chosen, chosen_epoch)
                        completed += 1
                        progress(min(99, int(completed * 100 / frame_count)))
            except InterruptedError:
                raise
            except BrokenPipeError:
                raise
            except (av.error.FFmpegError, OSError):
                # Corrupt or transiently unreadable segments should leave a
                # gap in the film rather than aborting an otherwise useful render.
                completed = previous + len(wanted)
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
