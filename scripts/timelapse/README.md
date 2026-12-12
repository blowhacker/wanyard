Disposable Banana preview for 11 December 2026, Garden, 07:00–17:00 GMT.
Copy this directory's source files to ~/wanyard-timelapse on Banana.
Run bash render.sh while the original segments are retained, then bash serve.sh.
The preview at http://192.168.1.40:8093/ is unauthenticated on the LAN.
Stop and remove its container with docker stop wanyard-timelapse.
The rendered copy remains under ~/wanyard-timelapse/public outside normal retention.
The displayed time is approximate. One keyframe per minute, within eight seconds
of the target, plays at 30 fps. Only the rendered files are mounted for serving.
