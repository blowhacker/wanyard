#!/usr/bin/env bash
#
# Default to a viewer-only release. The first split requires --handover.
# --full also recreates camera ingest and interrupts recording.
# Usage: scripts/deploy.sh [--web|--handover|--full]
# Env:     WANYARD_DEPLOY_HOST (default: banana)
#          WANYARD_DEPLOY_DIR  (default: ~/work/wanyard)
set -euo pipefail

MODE="${1:---web}"
case "$MODE" in
  --web|--full|--handover) ;;
  *) echo "Expected --web, --handover or --full" >&2; exit 2 ;;
esac

HOST="${WANYARD_DEPLOY_HOST:-banana}"
REMOTE_DIR="${WANYARD_DEPLOY_DIR:-~/work/wanyard}"

BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" = "HEAD" ]; then
  echo "FATAL: detached HEAD — check out a branch before deploying." >&2
  exit 1
fi

echo ">> pushing $BRANCH to origin"
git push origin "$BRANCH"

echo ">> deploying $BRANCH on $HOST:$REMOTE_DIR"
# Pass locals as an env prefix to the remote shell; the script body is a quoted
# heredoc (no local interpolation) so it runs verbatim on the host.
ssh "$HOST" "MODE=$MODE BRANCH=$(printf %q "$BRANCH") REMOTE_DIR=$(printf %q "$REMOTE_DIR") bash -s" <<'REMOTE'
set -euo pipefail
cd "${REMOTE_DIR/#\~/$HOME}"

previous="$(git rev-parse HEAD)"
echo ">> pulling $BRANCH"
git fetch --prune origin
git checkout "$BRANCH"
git pull --ff-only origin "$BRANCH"

# Build COMPOSE_FILE ourselves: base + local override (ports, per-host) + the
# GPU overlay, which is mandatory. Setting it here overrides whatever COMPOSE_FILE
# a drifted .env carries, while .env is still loaded for variable substitution.
if [ ! -f docker-compose.gpu.yml ]; then
  echo "FATAL: docker-compose.gpu.yml missing — refusing to deploy without the GPU overlay." >&2
  exit 1
fi
files="docker-compose.yml"
[ -f docker-compose.override.yml ] && files="$files:docker-compose.override.yml"
files="$files:docker-compose.gpu.yml"
export COMPOSE_FILE="$files"
echo ">> COMPOSE_FILE=$COMPOSE_FILE"

# Never start a second recorder alongside the legacy embedded worker.
recorder="$(docker compose ps -q recorder)"
if [ "$MODE" = --handover ]; then
  if [ -n "$recorder" ]; then
    echo "Recorder already running; use --web" >&2
    exit 1
  fi
  legacy="$(docker compose ps -q app)"
  test -n "$legacy"
  docker image tag "$(docker inspect -f '{{.Image}}' "$legacy")" wanyard:before-recorder-split
  echo "Rollback revision: $previous, image: wanyard:before-recorder-split"
  docker compose build app </dev/null
  docker compose run --rm --no-deps -T --entrypoint python recorder -c 'from wanyard.recorder import run' </dev/null
  docker compose stop -t 90 app </dev/null
  docker compose up -d --no-deps --no-build --pull never recorder app </dev/null
else
  if [ -z "$recorder" ]; then
    echo "Standalone recorder missing. Check service state before handover." >&2
    exit 1
  fi
  if [ "$MODE" = --web ]; then
    docker compose exec -T recorder python -c 'from wanyard.recorder import check; exit(check())' </dev/null
    before="$(docker inspect -f '{{.State.StartedAt}}' "$recorder")"
    docker compose up -d --build --no-deps --force-recreate app </dev/null
    test "$recorder" = "$(docker compose ps -q recorder)"
    test "$before" = "$(docker inspect -f '{{.State.StartedAt}}' "$recorder")"
  else
    docker compose up -d --build --force-recreate </dev/null
  fi
fi

echo ">> verifying GPU passthrough"
fail=0
for svc in app yolo stamper; do
  cid="$(docker compose ps -q "$svc" || true)"
  if [ -z "$cid" ]; then
    echo "  ! $svc: no container" >&2; fail=1; continue
  fi
  dr="$(docker inspect "$cid" --format '{{json .HostConfig.DeviceRequests}}')"
  if [ "$dr" = "null" ] || [ -z "$dr" ]; then
    echo "  ! $svc: no GPU device reservation (DeviceRequests=null)" >&2; fail=1
  else
    echo "  ok $svc: device reservation present"
  fi
done

# app and yolo can have the device but still have an unusable CUDA runtime. Retry:
# the container needs a few seconds after (re)create before python is up.
# </dev/null is load-bearing: this whole script arrives on bash's stdin (bash -s
# heredoc), and docker compose exec inherits that stdin — without the redirect
# it EATS the remainder of the script, silently skipping every check below.
for svc in app yolo; do
  cuda_ok=0
  for _ in 1 2 3 4 5 6; do
    if docker compose exec -T "$svc" python3 -c 'import torch,sys; sys.exit(0 if torch.cuda.is_available() else 1)' </dev/null 2>/dev/null; then
      cuda_ok=1; break
    fi
    sleep 5
  done
  if [ "$cuda_ok" = 1 ]; then
    echo "  ok $svc: torch.cuda.is_available()=True"
  else
    echo "  ! $svc: torch.cuda.is_available()=False" >&2; fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "DEPLOY FAILED: GPU not fully wired; inspect the failed checks above and re-run." >&2
  exit 1
fi
for attempt in {1..30}; do
  if docker compose exec -T app sh /app/healthcheck.sh </dev/null; then
    break
  fi
  if [ "$attempt" = 30 ]; then exit 1; fi
  sleep 2
done
echo ">> deploy OK — GPU wired for app + yolo + stamper"
REMOTE

echo ">> done"
