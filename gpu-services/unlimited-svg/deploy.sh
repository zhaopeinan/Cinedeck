#!/usr/bin/env bash
# Deploy Unlimited-SVG HTTP service to gpu05 GPU 6.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
REMOTE_DIR=/data/home/pnzhao/unlimited-svg/service
REMOTE_LOG=/data/home/pnzhao/unlimited-svg/logs/service.log
PORT="${UNLIMITED_SVG_PORT:-18186}"
SSH_OPTS=(-o BatchMode=yes -J bjtu-jump,v100-jump)

echo "[deploy] sync code + offline wheels -> gpu05:$REMOTE_DIR"
ssh "${SSH_OPTS[@]}" gpu05 "mkdir -p $REMOTE_DIR/wheels /data/home/pnzhao/unlimited-svg/logs"
rsync -avh -e "ssh ${SSH_OPTS[*]}" \
  "$ROOT/infer_fp16.py" \
  "$ROOT/server.py" \
  "$ROOT/requirements.txt" \
  "gpu05:$REMOTE_DIR/"
rsync -avh -e "ssh ${SSH_OPTS[*]}" \
  "$ROOT/wheels/" \
  "gpu05:$REMOTE_DIR/wheels/"

echo "[deploy] offline pip install + start on GPU6"
ssh "${SSH_OPTS[@]}" gpu05 "bash -s" <<REMOTE
set -euo pipefail
VENV=/data/home/pnzhao/unlimited-svg/venv
"\$VENV/bin/pip" install --no-index --find-links $REMOTE_DIR/wheels \
  fastapi uvicorn starlette pydantic pydantic-core python-multipart \
  anyio sniffio idna h11 click annotated-types typing-extensions \
  httptools uvloop watchfiles websockets pyyaml || true
# stop old — kill ALL matching servers (orphans can keep VRAM/GPU busy for hours)
if [[ -f /data/home/pnzhao/unlimited-svg/service.pid ]]; then
  old=\$(cat /data/home/pnzhao/unlimited-svg/service.pid || true)
  if [[ -n "\$old" ]] && kill -0 "\$old" 2>/dev/null; then
    kill "\$old" || true
    sleep 2
    kill -9 "\$old" 2>/dev/null || true
  fi
fi
pkill -f 'unlimited-svg/service/server.py' 2>/dev/null || true
pkill -9 -f 'unlimited-svg/service/server.py' 2>/dev/null || true
sleep 2
# also reap any leftover venv python still holding GPU 6 from this service
for p in \$(pgrep -f '/data/home/pnzhao/unlimited-svg/venv/bin/python' || true); do
  if tr '\\0' ' ' < /proc/\$p/cmdline 2>/dev/null | grep -q 'server.py'; then
    kill -9 "\$p" 2>/dev/null || true
  fi
done
sleep 1
cd $REMOTE_DIR
export CUDA_VISIBLE_DEVICES=6
export UNLIMITED_SVG_MODEL=/data/home/pnzhao/unlimited-svg/model
export UNLIMITED_SVG_PORT=$PORT
export UNLIMITED_SVG_PRELOAD=1
nohup "\$VENV/bin/python" server.py > $REMOTE_LOG 2>&1 &
echo \$! > /data/home/pnzhao/unlimited-svg/service.pid
echo "pid=\$(cat /data/home/pnzhao/unlimited-svg/service.pid)"
sleep 3
for i in \$(seq 1 90); do
  if curl -sf "http://127.0.0.1:$PORT/health" >/tmp/usvg_health.json 2>/dev/null; then
    cat /tmp/usvg_health.json
    echo
    exit 0
  fi
  # surface crash early
  if ! kill -0 "\$(cat /data/home/pnzhao/unlimited-svg/service.pid)" 2>/dev/null; then
    echo "process died; log:"
    tail -60 $REMOTE_LOG || true
    exit 1
  fi
  sleep 5
done
echo "health timeout; tail log:"
tail -60 $REMOTE_LOG || true
exit 1
REMOTE

echo "[deploy] OK  port=$PORT  (from laptop: ssh -L $PORT:127.0.0.1:$PORT gpu05)"
