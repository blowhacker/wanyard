#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
test -s public/film.mp4
cp index.html public/
docker run -d --name wanyard-timelapse --rm --read-only --cap-drop ALL \
  -p 192.168.1.40:8093:8093 -v "$PWD/public:/public:ro" \
  --entrypoint python "$(docker inspect wanyard --format '{{.Image}}')" \
  -c "import asyncio
from hypercorn.asyncio import serve
from hypercorn.config import Config
from starlette.applications import Starlette
from starlette.staticfiles import StaticFiles
app = Starlette()
app.mount('/', StaticFiles(directory='/public', html=True))
config = Config()
config.bind = ['0.0.0.0:8093']
asyncio.run(serve(app, config))"
