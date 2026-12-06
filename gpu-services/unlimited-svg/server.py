#!/usr/bin/env python3
"""Unlimited-SVG HTTP service — bind GPU via CUDA_VISIBLE_DEVICES (use 6 on gpu05)."""
from __future__ import annotations

import asyncio
import json
import os
import tempfile
import time
from pathlib import Path
from typing import AsyncIterator

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse, StreamingResponse

from infer_fp16 import (
    clear_cancel,
    convert_image_to_svg,
    ensure_model,
    health_payload,
    request_cancel,
)

HOST = os.environ.get("UNLIMITED_SVG_HOST", "0.0.0.0")
PORT = int(os.environ.get("UNLIMITED_SVG_PORT", "18186"))
PRELOAD = os.environ.get("UNLIMITED_SVG_PRELOAD", "1") not in ("0", "false", "False")

app = FastAPI(title="Unlimited-SVG", version="1.0.0")
_infer_lock = asyncio.Lock()
_busy = False
_last_ms: float | None = None
_inflight: int = 0


@app.on_event("startup")
def _startup():
    if PRELOAD:
        ensure_model()


@app.get("/health")
def health():
    payload = health_payload()
    payload["busy"] = _busy or _infer_lock.locked() or _inflight > 0
    payload["last_infer_ms"] = _last_ms
    payload["inflight"] = _inflight
    payload["role"] = os.environ.get("UNLIMITED_SVG_ROLE", "worker")
    payload["worker_gpu"] = os.environ.get("UNLIMITED_SVG_WORKER_GPU")
    return payload


@app.post("/v1/force_idle")
def force_idle():
    """Cooperative cancel + clear busy flags (gateway may still restart process)."""
    global _busy, _inflight
    request_cancel()
    _inflight = 0
    _busy = False
    try:
        if _infer_lock.locked():
            _infer_lock.release()
    except RuntimeError:
        pass
    return {"ok": True, "busy": False, "inflight": 0, "cancelled": True}


def _ndjson(obj: dict) -> bytes:
    return (json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8")


@app.post("/v1/image2svg")
async def image2svg(file: UploadFile = File(...), stream: bool = False):
    """Convert image to SVG.

    - Default: plain SVG response (legacy).
    - stream=1: NDJSON lines with partial / done / error events for mid-generation preview.
    """
    global _busy, _last_ms, _inflight
    suffix = Path(file.filename or "input.png").suffix.lower() or ".png"
    if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}:
        raise HTTPException(status_code=400, detail="unsupported image type")

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="empty upload")
    if len(raw) > 80 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="image too large")

    if _infer_lock.locked() or _inflight > 0:
        raise HTTPException(status_code=409, detail="SVG service busy, retry later")

    if not stream:
        async with _infer_lock:
            _busy = True
            _inflight += 1
            t0 = time.time()
            tmp_path = None
            try:
                with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
                    tmp.write(raw)
                    tmp_path = tmp.name
                fut = asyncio.get_running_loop().run_in_executor(
                    None, convert_image_to_svg, tmp_path
                )
                try:
                    svg = await asyncio.shield(fut)
                except asyncio.CancelledError:
                    svg = await fut
                _last_ms = (time.time() - t0) * 1000.0
                return PlainTextResponse(svg, media_type="image/svg+xml; charset=utf-8")
            except HTTPException:
                raise
            except Exception as e:
                raise HTTPException(status_code=500, detail=str(e)[:800]) from e
            finally:
                _inflight = max(0, _inflight - 1)
                _busy = _inflight > 0
                if tmp_path:
                    try:
                        os.unlink(tmp_path)
                    except OSError:
                        pass

    # ---- streaming NDJSON ----
    await _infer_lock.acquire()
    clear_cancel()
    _busy = True
    _inflight += 1
    t0 = time.time()
    tmp_path = None
    with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
        tmp.write(raw)
        tmp_path = tmp.name

    queue: asyncio.Queue = asyncio.Queue()
    loop = asyncio.get_running_loop()

    def on_partial(svg: str, chars: int) -> None:
        loop.call_soon_threadsafe(
            queue.put_nowait, {"event": "partial", "chars": chars, "svg": svg}
        )

    def run_infer() -> str:
        return convert_image_to_svg(tmp_path, on_partial=on_partial)

    async def events() -> AsyncIterator[bytes]:
        global _busy, _last_ms, _inflight
        fut = loop.run_in_executor(None, run_infer)
        client_gone = False
        try:
            yield _ndjson({"event": "start"})
            while True:
                if fut.done():
                    break
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=0.5)
                    yield _ndjson(item)
                except asyncio.TimeoutError:
                    # Keepalive so proxies/tunnels don't idle-drop the stream
                    yield _ndjson({"event": "ping", "chars": 0})
                    continue
            # drain remaining partials
            while not queue.empty():
                yield _ndjson(queue.get_nowait())
            try:
                svg = await fut
                _last_ms = (time.time() - t0) * 1000.0
                yield _ndjson({"event": "done", "chars": len(svg), "svg": svg, "ms": _last_ms})
            except Exception as e:
                yield _ndjson({"event": "error", "detail": str(e)[:800]})
        except (asyncio.CancelledError, GeneratorExit):
            client_gone = True
            request_cancel()
            raise
        finally:
            if client_gone or not fut.done():
                request_cancel()
            # Bound wait after abort. transformers.generate cannot be hard-cancelled;
            # if CUDA is still stuck, exit the process so the gateway respawns an idle worker
            # instead of leaving a multi-minute "zombie busy" that blocks the queue.
            if not fut.done():
                try:
                    await asyncio.wait_for(asyncio.shield(fut), timeout=8.0)
                except Exception:
                    pass
            _inflight = max(0, _inflight - 1)
            _busy = _inflight > 0 and fut.done() and not client_gone
            if client_gone:
                _inflight = 0
                _busy = False
            try:
                _infer_lock.release()
            except RuntimeError:
                pass
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
            if client_gone and not fut.done():
                print(
                    "[worker] client gone but CUDA generate still running — exiting so gateway can respawn",
                    flush=True,
                )
                os._exit(71)

    return StreamingResponse(events(), media_type="application/x-ndjson; charset=utf-8")


@app.exception_handler(Exception)
async def _unhandled(_req, exc: Exception):
    return JSONResponse(status_code=500, content={"detail": str(exc)[:800]})


def main():
    import uvicorn

    uvicorn.run(
        "server:app",
        host=HOST,
        port=PORT,
        workers=1,
        log_level="info",
    )


if __name__ == "__main__":
    main()
