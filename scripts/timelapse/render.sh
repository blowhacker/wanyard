#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p public
docker exec wanyard python -c "
import sqlite3,json
db = sqlite3.connect('file:/app/video/video.db?mode=ro',uri=True)
print(json.dumps(db.execute('SELECT path,media_epoch,duration_sec FROM segments WHERE source_id=? AND media_epoch BETWEEN ? AND ? ORDER BY media_epoch', ('garden',1796972400-5,1796972400+36000-5)).fetchall()))
" | docker run --entrypoint python --rm -i --network none --cpus 4 -v "$HOME/work/wanyard/video:/video:ro" -v "$PWD/render.py:/render.py:ro" -v "$PWD/public:/out" "$(docker inspect wanyard --format '{{.Image}}')" /render.py
