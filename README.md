# Wanyard

Website: https://wanyard.com

RTSP camera capture with an SEI frame clock stamped onto every frame, YOLO
object detection, live HLS, and a LAN web viewer.

## Quick start

```bash
git clone https://github.com/blowhacker/wanyard.git
cd wanyard
docker compose up --build -d
```

Open `http://localhost:8091/settings` to add cameras. YOLO model downloads automatically on first run.
Docker installs the exact Python package set in `requirements.lock`; dependency
updates should change that file deliberately and pass the full test suite.

For GPU acceleration, copy the override file:

```bash
cp docker-compose.gpu.yml docker-compose.override.yml
docker compose up --build -d
```

## What it does

- Stamps Unix time onto each frame as an H.264 SEI clock before recording and
  detection (codec copy — zero generation loss, archive = camera bits)
- Records stamped camera streams through a persistent RTSP subscription,
  rotating MP4 storage files without reconnecting at file boundaries
- Serves rolling live HLS streams for browser playback
- Runs live YOLO detection plus MP4 backfill, with detections keyed by clock time
- **Live wall (god view)** — all cameras at once on the landing page, instant
  load with near-zero-latency WebRTC; click a camera to open its full viewer
- Web UI: live view, timeline filmstrip, event feed with class filtering, clip export
- **Spatial views (experimental)** — reconstruct synchronized frames from two or
  more overlapping cameras as an interactive point cloud, with live colour and
  PLY export
- Auto-cleanup of old footage by age or disk usage

## Timelapse

### Interactive archive

Open **Settings → Archive** to enable still capture per camera. It starts off
on new installations. The web service backfills completed recordings in time
order, then picks up newly completed segments. Choose an interval, maximum
height, daylight hours, age limit and storage budget. Daylight uses the site
location. A shorter interval fills missing time slots where completed recordings
still exist. Existing frames are kept, including those whose videos expired.
The worker respects daylight, age and previous storage evictions. Disabling
capture pauses per-camera cleanup.

**Max storage across all cameras** sets a shared budget in decimal GB. Zero
(the default) leaves only per-camera limits in effect. After each capture
batch the worker removes the oldest stills first, including those from
inactive or removed cameras. This budget never removes source recordings.

Open **Timelapse** at `/timelapse` to play saved frames immediately. Old
`/archive` links redirect here. Hover to preview, click or
drag to select, and scroll to zoom. Use Space to play or pause, arrow keys
to step, and F for fullscreen. Playback and export follow the time between
captures. A five-minute interval plays for five times as long as a one-minute
interval. Gaps over an hour are skipped so playback can jump to the next day.
Open the original recording while it is still
retained. MP4 export uses the selected date range at 24 fps, sampling evenly
if it exceeds 2,400 frames. The export worker handles one job at a time,
with limits of 2 GiB input, 4,096 pixels per side and 10 billion total pixels.

The archive lives under `data/timelapse` (override with
`WANYARD_ARCHIVE_DIR` on a persistent volume). Back up this directory with
the settings database. Each camera has a SQLite index and one full-resolution AVIF
per timestamp (quality 45 for new captures). The filmstrip, scrubbing and
playback share the same image URL. The oldest stills expire under
the camera's limits. Zero days removes the age limit. The storage cap counts
image bytes, excluding filesystem overhead and the index. Capture pauses
when less than 2 GB is free. Video cleanup is independent.

### Exporting MP4

Select **Export MP4** on the same screen. **Auto** shows the estimated duration and uses the saved
frames in the selected range. Choose a 15, 20, 30 or 60 second film to
sample recordings at 30 fps and select 720p or 1080p. The renderer fills
older portions of the range from saved frames where recordings have expired.
Gaps without either source can shorten the result. Cameras without archived
frames can still export completed recordings. The time range applies to
both playback and export. Zooming the strip changes only the view.

**Daylight only** samples each day from approximate sunrise to sunset. It
uses the location saved under **Settings → Location** across cameras and browsers.
Search for a nearby town or city and select it from the list. Advanced settings
allow manual coordinates. New installations have no preset location.
Search runs locally in your browser. Place data is adapted from
[GeoNames](https://www.geonames.org/export/) under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
To refresh the compressed, population-sorted index, download `cities5000.zip`,
`countryInfo.txt` and `admin1CodesASCII.txt` from the [GeoNames dump](https://download.geonames.org/export/dump/)
and run `python3 scripts/build_places.py <download-directory>`.

Sunrise and sunset are computed locally
using [NOAA solar equations](https://gml.noaa.gov/grad/solcalc/solareqns.PDF).
When daylight filtering is enabled, nights consume no playback time.

A streaming preview starts during custom rendering on supported browsers. Pause and
select **Open recording** to view the source camera at that frame in a new tab.
The viewer renders one film at a time. It keeps up to four recent results for
one hour or until the viewer restarts. Download the silent MP4 to keep it.
The playback speed control does not change exported films.

## Spatial views (experimental)

Spatial views require the GPU Compose override, an NVIDIA CUDA GPU, and a VGGT
checkpoint. Wanyard does not download that checkpoint automatically because
VGGT checkpoints have their own licence terms:

1. Choose a checkpoint from the
   [official VGGT project](https://github.com/facebookresearch/vggt). The
   original `VGGT-1B` checkpoint is non-commercial; use a checkpoint licensed
   for your intended use.
2. Save the downloaded checkpoint as `models/vggt/model.pt`.
3. Start Wanyard with `docker-compose.gpu.yml`, then open
   `http://localhost:8091/spatial`.

Select two or more cameras with overlapping coverage, check the connection, and
create a view. Geometry is reconstructed on demand; current camera colour can
then be projected onto the result. Density presets trade filtering and browser
load for more points, up to a two-million-point safety cap at Full density.

VGGT geometry has relative scale. Camera calibration is required before lengths
or distances can be interpreted as metric measurements. Sky, reflections,
moving subjects, low-texture surfaces, and weak overlap can produce noise or
missing geometry.

## Architecture

Ingest: `camera → go2rtc → mediamtx → stamper → recorder/yolo`. go2rtc is the
single camera puller; it serves the live wall over WebRTC directly (instant,
low latency) while MediaMTX sources from it for stamping and detection — no
extra pull from the physical camera.

For each enabled source, the app keeps one archive FFmpeg subscribed to the
stamped relay for the lifetime of that relay epoch. FFmpeg's segment muxer
rotates crash-tolerant fragmented MP4 files without closing RTSP; sealed files
are remuxed to fast-start MP4 and indexed from their decoded SEI frame clocks.
A second, isolated FFmpeg produces the clock-aware rolling HLS fallback. An HLS
failure therefore cannot block or restart the archive subscriber. Both
processes have continuously drained diagnostics and video-progress watchdogs;
an archive reconnect happens only after upstream EOF/failure or a real progress
stall, never because a storage boundary was reached.

Live detection is a separate subscriber. When an MP4 is sealed, detections are
reconciled against its exact stamped-frame clock, so a live detection without
corresponding archived pixels is not exposed as retained footage.

Main services in `docker-compose.yml`:

- **app** (`wanyard`) — web server, APIs and clock-aware HLS/MP4 serving
- **recorder** (`wanyard-recorder`) — persistent archive recording, live HLS
  helper and camera watchdog. A private Unix socket carries status and stop requests.
- **go2rtc** — camera ingest; serves the live wall over WebRTC (WHEP)
- **mediamtx** — RTSP relay (sources from go2rtc) and native low-latency HLS
- **stamper** — attaches the SEI frame clock and republishes stamped streams
- **yolo** (`wanyard-yolo`) — live detector, thumbnail crops, MP4 backfill

## Recorder handover and releases

For an existing combined installation, use `scripts/deploy.sh --handover` once
during a maintenance window. This builds and checks the new image, stops the
combined app, then starts the recorder and web service. Expect a recording gap.
Do not run a standalone recorder alongside the old combined app. New installations
can use the normal Compose quick start.

After handover, `scripts/deploy.sh` updates only the web service and checks that
the recorder container and its start time stayed unchanged. A browser connection
may drop during this update. Other services keep their existing code.
Use `scripts/deploy.sh --full` for a coordinated stack update including ingest
or recorder changes. This interrupts recording.

Verify that each previously active camera appears in
`/api/settings/status` with a live thread and a growing archive file.
If the handover fails, use the same Compose files as the deploy (including
the host override and GPU overlay). Stop the standalone recorder and web app
before restoring the previous revision and tagged image on the host.

```bash
docker compose stop -t 90 recorder app
git switch --detach <previous-revision>
docker image tag wanyard:before-recorder-split wanyard:latest
docker compose up -d --no-deps --no-build --pull never --force-recreate app
```

## Commands

```bash
wanyard serve        # web server, embedded recording unless WANYARD_RECORDER_SOCKET is set
wanyard record       # standalone recorder using WANYARD_RECORDER_SOCKET
wanyard stamp        # SEI frame-clock stamper
wanyard yolo-serve   # YOLO live detection + MP4 backfill
wanyard stereo-inspect tapo-front garden-old  # geometry + moving-vehicle timing report
```

`stereo-inspect` reads recorded frames and detections only. Its default
three-hour timing window looks for up to 30 shared moving vehicles, estimates
the right-camera clock offset at 10 ms resolution, and writes a confidence
gate, offset plot, paired-vehicle montage, and uncalibrated rectification
alongside the geometry report. The rectification validates the shared view but
remains projective: lens calibration and a measured baseline are required for
metric depth.

## Tests

Run the fast unit suite:

```bash
python3 -m unittest discover -s tests -v
```

Run the isolated recorder fault suite with real FFmpeg and MediaMTX processes:

```bash
./scripts/test-recorder-faults.sh
```

The fault suite uses a separate Compose project, synthetic RTSP publishers,
temporary databases, and temporary video directories. It does not read camera
configuration or production footage.

## Web UI

- `http://localhost:8091` — live wall (all cameras); click one for its viewer
- `http://localhost:8091/detections` — object-tag filters and detection thumbnails grouped by camera
- `http://localhost:8091/spatial` — multi-camera Spatial views, on-demand reconstruction, live colour, and PLY export
- `http://localhost:8091/?source=<id>&live=1` — single-camera timeline viewer + event feed
- `http://localhost:8091/settings` — cameras, detection classes, media health history, notifications, and storage
