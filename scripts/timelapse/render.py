"""Read a JSON segment list from stdin and render a garden day in /out."""
import json
import subprocess
import sys
from pathlib import Path

import av

rows = json.load(sys.stdin)
start = round(rows[0][1])
end = round(rows[-1][1] + rows[-1][2])
target = start + 30
count = 0
out = Path('/out')
with subprocess.Popen([
    'ffmpeg', '-loglevel', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'yuv420p',
    '-s', '1280x720', '-r', '30', '-i', '-', '-c:v', 'libx264', '-threads', '3',
    '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart', '/out/temp.mp4'
], stdin=subprocess.PIPE) as encoder:
    for path, epoch, duration in rows:
        with av.open('/video/' + path) as video:
            stream = video.streams.video[0]
            stream.thread_count = 1
            stream.codec_context.skip_frame = 'NONKEY'
            while target < epoch + duration:
                if target < epoch - 8:
                    raise ValueError('Missing footage at ' + str(target))
                video.seek(int(max(0, target - epoch) / stream.time_base), stream=stream)
                frame = next(video.decode(stream))
                if abs(frame.time + epoch - target) > 8:
                    raise ValueError('Unexpected keyframe time')
                scaled = frame.reformat(width=1280, height=720, format='yuv420p')
                encoder.stdin.write(scaled.to_ndarray().tobytes())
                target += 60
                count += 1
    encoder.stdin.close()
    if encoder.wait():
        raise RuntimeError('Encoding failed')
(out / 'temp.mp4').replace(out / 'film.mp4')
(out / 'meta.json').write_text(json.dumps(dict(start=start, end=end, camera='Garden')))
print(count, 'frames', start, end)
