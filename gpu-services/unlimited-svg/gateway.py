#!/usr/bin/env python3
"""
Unlimited-SVG multi-GPU gateway.

- Monitors host GPUs 0..N via nvidia-smi
- Spawns one single-flight worker per GPU that has enough free VRAM
  (Maya / other tenants on a card → free VRAM too low → skipped automatically)
- Proxies /v1/image2svg to an idle worker
- External port stays UNLIMITED_SVG_PORT (default 18186); workers use 18200+gpu
"""
from __future__ import annotations

import asyncio
import os
import signal
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

import requests
import uvicorn
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse, Response, StreamingResponse

from gpu_pool import (
    allowlist,
    gpus_to_json,
    list_gpus,
    min_free_mb,
    worker_base_port,
)

HOST = os.environ.get("UNLIMITED_SVG_HOST", "0.0.0.0")
PORT = int(os.environ.get("UNLIMITED_SVG_PORT", "18186"))
MODEL_DIR = os.environ.get("UNLIMITED_SVG_MODEL", "/data/home/pnzhao/unlimited-svg/model")
VENV_PYTHON = os.environ.get(
    "UNLIMITED_SVG_PYTHON",
    sys.executable,
)
SERVICE_DIR = Path(__file__).resolve().parent
LOG_DIR = Path(os.environ.get("UNLIMITED_SVG_LOG_DIR", "/data/home/pnzhao/unlimited-svg/logs"))
RECONCILE_SEC = float(os.environ.get("UNLIMITED_SVG_RECONCILE_SEC", "20"))
WORKER_BOOT_TIMEOUT = float(os.environ.get("UNLIMITED_SVG_WORKER_BOOT_SEC", "600"))
PRELOAD = os.environ.get("UNLIMITED_SVG_PRELOAD", "1") not in ("0", "false", "False")

app = FastAPI(title="Unlimited-SVG Gateway", version="2.0.0")


@dataclass
class Worker:
    gpu: int
    port: int
    proc: Optional[subprocess.Popen] = None
    log_path: Optional[Path] = None
    ready: bool = False
    busy: bool = False
    last_ms: Optional[float] = None
    started_at: float = field(default_factory=time.time)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)


_workers: Dict[int, Worker] = {}
_workers_guard = threading.Lock()
_stop = threading.Event()
_reconcile_thread: Optional[threading.Thread] = None


def _worker_url(w: Worker, path: str = "/health") -> str:
    return f"http://127.0.0.1:{w.port}{path}"


def _kill_proc(proc: Optional[subprocess.Popen]) -> None:
    if not proc or proc.poll() is not None:
        return
    try:
        proc.send_signal(signal.SIGTERM)
    except Exception:
        pass
    try:
        proc.wait(timeout=8)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _spawn_worker(gpu: int) -> Worker:
    port = worker_base_port() + gpu
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    log_path = LOG_DIR / f"worker_gpu{gpu}.log"
    env = os.environ.copy()
    env["CUDA_VISIBLE_DEVICES"] = str(gpu)
    env["UNLIMITED_SVG_PORT"] = str(port)
    env["UNLIMITED_SVG_HOST"] = "127.0.0.1"
    env["UNLIMITED_SVG_MODEL"] = MODEL_DIR
    env["UNLIMITED_SVG_PRELOAD"] = "1" if PRELOAD else "0"
    env["UNLIMITED_SVG_WORKER_GPU"] = str(gpu)
    # Avoid nested gateways
    env.pop("UNLIMITED_SVG_ROLE", None)
    env["UNLIMITED_SVG_ROLE"] = "worker"

    logf = open(log_path, "a", buffering=1)
    proc = subprocess.Popen(
        [VENV_PYTHON, str(SERVICE_DIR / "server.py")],
        cwd=str(SERVICE_DIR),
        env=env,
        stdout=logf,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    return Worker(gpu=gpu, port=port, proc=proc, log_path=log_path, ready=False)


def _wait_worker_ready(w: Worker, timeout: float = WORKER_BOOT_TIMEOUT) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline and not _stop.is_set():
        if w.proc and w.proc.poll() is not None:
            return False
        try:
            r = requests.get(_worker_url(w), timeout=2)
            if r.status_code == 200:
                data = r.json()
                if data.get("ok") and data.get("model_loaded", True):
                    w.ready = True
                    return True
                # model still loading
                if data.get("ok"):
                    time.sleep(2)
                    continue
        except Exception:
            pass
        time.sleep(2)
    return False


def _stop_worker(gpu: int) -> None:
    with _workers_guard:
        w = _workers.pop(gpu, None)
    if not w:
        return
    _kill_proc(w.proc)


def _eligible_gpus() -> List[int]:
    allow = allowlist()
    need = min_free_mb()
    out: List[int] = []
    for g in list_gpus():
        if allow is not None and g.index not in allow:
            continue
        # Already running our worker: keep it (even if free looks low due to our own VRAM)
        with _workers_guard:
            if g.index in _workers:
                out.append(g.index)
                continue
        if g.memory_free_mb >= need:
            out.append(g.index)
    return out


def reconcile_once() -> None:
    """Start workers on free GPUs; reap dead workers."""
    wanted = set(_eligible_gpus())

    with _workers_guard:
        existing = dict(_workers)

    # Reap dead
    for gpu, w in list(existing.items()):
        if w.proc and w.proc.poll() is not None:
            w.ready = False
            _stop_worker(gpu)
            existing.pop(gpu, None)

    # Start missing
    for gpu in sorted(wanted):
        if gpu in existing and existing[gpu].ready:
            continue
        if gpu in existing and existing[gpu].proc and existing[gpu].proc.poll() is None:
            # still booting
            if not existing[gpu].ready:
                ok = _wait_worker_ready(existing[gpu], timeout=30)
                if not ok and existing[gpu].proc and existing[gpu].proc.poll() is not None:
                    _stop_worker(gpu)
            continue

        print(f"[gateway] spawning worker on GPU {gpu}", flush=True)
        w = _spawn_worker(gpu)
        with _workers_guard:
            _workers[gpu] = w
        ok = _wait_worker_ready(w)
        if not ok:
            print(f"[gateway] worker GPU {gpu} failed to become ready", flush=True)
            _stop_worker(gpu)
        else:
            print(f"[gateway] worker GPU {gpu} ready on :{w.port}", flush=True)

    # Optional: stop workers on GPUs no longer wanted AND idle
    # (e.g. allowlist changed). Do not stop just because free_mb dropped —
    # that is our own model.
    with _workers_guard:
        current = list(_workers.keys())
    allow = allowlist()
    for gpu in current:
        if allow is not None and gpu not in allow:
            w = _workers.get(gpu)
            if w and not w.busy:
                print(f"[gateway] stopping worker GPU {gpu} (not in allowlist)", flush=True)
                _stop_worker(gpu)


def _reconcile_loop() -> None:
    # Initial pass may take long (model load per GPU)
    while not _stop.is_set():
        try:
            reconcile_once()
        except Exception as e:
            print(f"[gateway] reconcile error: {e}", flush=True)
        _stop.wait(RECONCILE_SEC)


def _pick_idle_worker() -> Optional[Worker]:
    with _workers_guard:
        ready = [w for w in _workers.values() if w.ready and w.proc and w.proc.poll() is None]
    # Prefer currently idle; refresh busy from worker health when unsure
    idle: List[Worker] = []
    for w in ready:
        if w.busy:
            continue
        try:
            r = requests.get(_worker_url(w), timeout=2)
            data = r.json() if r.status_code == 200 else {}
            if data.get("busy") or (data.get("inflight") or 0) > 0:
                w.busy = True
                continue
            w.busy = False
            idle.append(w)
        except Exception:
            continue
    if not idle:
        return None
    # Least recently started first → spread across cards
    idle.sort(key=lambda x: x.started_at)
    return idle[0]


def _snapshot() -> dict:
    gpus = list_gpus()
    with _workers_guard:
        workers = list(_workers.values())
    worker_rows = []
    idle = 0
    busy_n = 0
    for w in sorted(workers, key=lambda x: x.gpu):
        wh = None
        try:
            r = requests.get(_worker_url(w), timeout=2)
            wh = r.json() if r.status_code == 200 else None
        except Exception:
            wh = None
        is_busy = bool(w.busy or (wh and (wh.get("busy") or (wh.get("inflight") or 0) > 0)))
        if w.ready and not is_busy:
            idle += 1
        if is_busy:
            busy_n += 1
        worker_rows.append(
            {
                "gpu": w.gpu,
                "port": w.port,
                "ready": w.ready,
                "busy": is_busy,
                "pid": w.proc.pid if w.proc else None,
                "last_ms": w.last_ms,
                "worker_health": wh,
            }
        )
    return {
        "ok": True,
        "gateway": True,
        "cuda": any(True for _ in gpus),
        "device": "multi-gpu-gateway",
        "model_dir": MODEL_DIR,
        "model_loaded": any(w.ready for w in workers),
        "dtype": "float16",
        "min_free_mb": min_free_mb(),
        "allowlist": allowlist(),
        "gpus": gpus_to_json(gpus),
        "workers": worker_rows,
        "workers_total": len([w for w in workers if w.ready]),
        "workers_idle": idle,
        "workers_busy": busy_n,
        "busy": idle == 0,
        "inflight": busy_n,
    }


@app.on_event("startup")
def _startup() -> None:
    global _reconcile_thread
    LOG_DIR.mkdir(parents=True, exist_ok=True)
    _stop.clear()
    _reconcile_thread = threading.Thread(target=_reconcile_loop, name="usvg-reconcile", daemon=True)
    _reconcile_thread.start()


@app.on_event("shutdown")
def _shutdown() -> None:
    _stop.set()
    with _workers_guard:
        gpus = list(_workers.keys())
    for gpu in gpus:
        _stop_worker(gpu)


@app.get("/health")
def health():
    return _snapshot()


@app.post("/v1/reconcile")
def force_reconcile():
    reconcile_once()
    return _snapshot()


@app.post("/v1/image2svg")
async def image2svg(request: Request, file: UploadFile = File(...), stream: bool = False):
    suffix = Path(file.filename or "input.png").suffix.lower() or ".png"
    if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}:
        raise HTTPException(status_code=400, detail="unsupported image type")

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="empty upload")
    if len(raw) > 80 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="image too large")

    worker = _pick_idle_worker()
    if worker is None:
        # Try a quick reconcile in case a GPU freed up
        await asyncio.get_running_loop().run_in_executor(None, reconcile_once)
        worker = _pick_idle_worker()
    if worker is None:
        snap = _snapshot()
        raise HTTPException(
            status_code=409,
            detail={
                "message": "SVG service busy (no idle GPU worker)",
                "workers_total": snap.get("workers_total"),
                "workers_busy": snap.get("workers_busy"),
                "gpus": snap.get("gpus"),
            },
        )

    await worker.lock.acquire()
    worker.busy = True
    t0 = time.time()
    url = _worker_url(worker, f"/v1/image2svg?stream={'1' if stream else '0'}")
    files = {"file": (file.filename or f"input{suffix}", raw, file.content_type or "application/octet-stream")}

    def _release() -> None:
        worker.last_ms = (time.time() - t0) * 1000.0
        worker.busy = False
        try:
            worker.lock.release()
        except RuntimeError:
            pass

    try:
        if not stream:
            def _post():
                return requests.post(url, files=files, timeout=None)

            try:
                resp = await asyncio.get_running_loop().run_in_executor(None, _post)
                if resp.status_code >= 400:
                    raise HTTPException(status_code=resp.status_code, detail=resp.text[:800])
                return PlainTextResponse(resp.text, media_type="image/svg+xml; charset=utf-8")
            finally:
                _release()

        # Streaming proxy
        queue: asyncio.Queue = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def _run_stream():
            try:
                with requests.post(url, files=files, stream=True, timeout=None) as resp:
                    if resp.status_code >= 400:
                        body = resp.text[:800]
                        loop.call_soon_threadsafe(queue.put_nowait, ("error", resp.status_code, body))
                        return
                    for chunk in resp.iter_content(chunk_size=65536):
                        if chunk:
                            loop.call_soon_threadsafe(queue.put_nowait, ("data", chunk))
                loop.call_soon_threadsafe(queue.put_nowait, ("end", None))
            except Exception as e:
                loop.call_soon_threadsafe(queue.put_nowait, ("error", 500, str(e)[:800]))

        fut = loop.run_in_executor(None, _run_stream)

        async def events():
            try:
                while True:
                    item = await queue.get()
                    kind = item[0]
                    if kind == "data":
                        yield item[1]
                    elif kind == "end":
                        break
                    elif kind == "error":
                        detail = item[2]
                        yield (f'{{"event":"error","detail":{detail!r}}}\n').encode()
                        break
                await fut
            finally:
                _release()

        return StreamingResponse(events(), media_type="application/x-ndjson; charset=utf-8")
    except HTTPException:
        # non-stream path already released in its finally; stream path only hits here
        # before StreamingResponse is returned.
        if worker.lock.locked():
            _release()
        raise
    except Exception as e:
        if worker.lock.locked():
            _release()
        raise HTTPException(status_code=500, detail=str(e)[:800]) from e


@app.exception_handler(Exception)
async def _unhandled(_req, exc: Exception):
    return JSONResponse(status_code=500, content={"detail": str(exc)[:800]})


def main():
    uvicorn.run(
        "gateway:app",
        host=HOST,
        port=PORT,
        workers=1,
        log_level="info",
    )


if __name__ == "__main__":
    main()
