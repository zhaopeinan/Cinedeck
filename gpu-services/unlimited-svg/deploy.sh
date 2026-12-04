#!/usr/bin/env bash
# Deploy Unlimited-SVG multi-GPU gateway to gpu05.
# Gateway (:18186) monitors GPUs 0-7 and spawns workers on cards with enough free VRAM.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
REMOTE_DIR=/data/home/pnzhao/unlimited-svg/service
REMOTE_LOG=/data/home/pnzhao/unlimited-svg/logs/gateway.log
PORT="${UNLIMITED_SVG_PORT:-18186}"
SSH_OPTS=(-o BatchMode=yes -J bjtu-jump,v100-jump)

echo "[deploy] sync code + offline wheels -> gpu05:$REMOTE_DIR"
ssh "${SSH_OPTS[@]}" gpu05 "mkdir -p $REMOTE_DIR/wheels /data/home/pnzhao/unlimited-svg/logs"
rsync -avh -e "ssh ${SSH_OPTS[*]}" \
  "$ROOT/infer_fp16.py" \
  "$ROOT/server.py" \
  "$ROOT/gateway.py" \
  "$ROOT/gpu_pool.py" \
  "$ROOT/requirements.txt" \
  "gpu05:$REMOTE_DIR/"
rsync -avh -e "ssh ${SSH_OPTS[*]}" \
  "$ROOT/wheels/" \
  "gpu05:$REMOTE_DIR/wheels/"

echo "[deploy] offline pip install + start gateway (dynamic multi-GPU)"
ssh "${SSH_OPTS[@]}" gpu05 "bash -s" <<REMOTE
set -euo pipefail
VENV=/data/home/pnzhao/unlimited-svg/venv
"\$VENV/bin/pip" install --no-index --find-links $REMOTE_DIR/wheels \
  fastapi uvicorn starlette pydantic pydantic-core python-multipart \
  anyio sniffio idna h11 click annotated-types typing-extensions \
  httptools uvloop watchfiles websockets pyyaml requests urllib3 certifi charset-normalizer || true

# stop old gateway + workers
if [[ -f /data/home/pnzhao/unlimited-svg/service.pid ]]; then
  old=\$(cat /data/home/pnzhao/unlimited-svg/service.pid || true)
  if [[ -n "\$old" ]] && kill -0 "\$old" 2>/dev/null; then
    kill "\$old" || true
    sleep 2
    kill -9 "\$old" 2>/dev/null || true
  fi
fi
pkill -f 'unlimited-svg/service/gateway.py' 2>/dev/null || true
pkill -f 'unlimited-svg/service/server.py' 2>/dev/null || true
sleep 2
pkill -9 -f 'unlimited-svg/service/gateway.py' 2>/dev/null || true
pkill -9 -f 'unlimited-svg/service/server.py' 2>/dev/null || true
sleep 2

cd $REMOTE_DIR
# Gateway sees all GPUs; workers set CUDA_VISIBLE_DEVICES per card.
unset CUDA_VISIBLE_DEVICES || true
export UNLIMITED_SVG_MODEL=/data/home/pnzhao/unlimited-svg/model
export UNLIMITED_SVG_PORT=$PORT
export UNLIMITED_SVG_PRELOAD=1
export UNLIMITED_SVG_MIN_FREE_MB="\${UNLIMITED_SVG_MIN_FREE_MB:-16000}"
export UNLIMITED_SVG_WORKER_BASE_PORT="\${UNLIMITED_SVG_WORKER_BASE_PORT:-18200}"
export UNLIMITED_SVG_LOG_DIR=/data/home/pnzhao/unlimited-svg/logs
export UNLIMITED_SVG_PYTHON="\$VENV/bin/python"
# Empty allowlist = consider all GPUs; occupied cards (maya) are skipped by free-VRAM check.
export UNLIMITED_SVG_GPU_ALLOWLIST="\${UNLIMITED_SVG_GPU_ALLOWLIST:-}"

nohup "\$VENV/bin/python" gateway.py > $REMOTE_LOG 2>&1 &
echo \$! > /data/home/pnzhao/unlimited-svg/service.pid
echo "gateway_pid=\$(cat /data/home/pnzhao/unlimited-svg/service.pid)"
sleep 5
for i in \$(seq 1 120); do
  if curl -sf "http://127.0.0.1:$PORT/health" >/tmp/usvg_health.json 2>/dev/null; then
    python3 - <<'PY'
import json
p=json.load(open("/tmp/usvg_health.json"))
print(json.dumps({
  "ok": p.get("ok"),
  "gateway": p.get("gateway"),
  "workers_total": p.get("workers_total"),
  "workers_idle": p.get("workers_idle"),
  "workers_busy": p.get("workers_busy"),
  "min_free_mb": p.get("min_free_mb"),
  "gpus": [{"index":g["index"],"free_mb":g["memory_free_mb"],"used_mb":g["memory_used_mb"]} for g in (p.get("gpus") or [])],
  "workers": [{"gpu":w.get("gpu"),"ready":w.get("ready"),"busy":w.get("busy")} for w in (p.get("workers") or [])],
}, ensure_ascii=False, indent=2))
PY
    # Wait until at least one worker is ready (model load can take minutes)
    idle=\$(python3 -c 'import json;print(json.load(open("/tmp/usvg_health.json")).get("workers_total") or 0)')
    if [[ "\$idle" -ge 1 ]]; then
      exit 0
    fi
    echo "[deploy] gateway up, waiting for workers... (\$i)"
  fi
  if ! kill -0 "\$(cat /data/home/pnzhao/unlimited-svg/service.pid)" 2>/dev/null; then
    echo "gateway died; log:"
    tail -80 $REMOTE_LOG || true
    exit 1
  fi
  sleep 5
done
echo "health/worker timeout; tail log:"
tail -80 $REMOTE_LOG || true
exit 1
REMOTE

echo "[deploy] OK  port=$PORT  (dynamic multi-GPU gateway)"
