#!/usr/bin/env python3
"""Unlimited-SVG HTTP service — bind GPU via CUDA_VISIBLE_DEVICES (use 6 on gpu05)."""
from __future__ import annotations

import asyncio
import os
import tempfile
import time
from pathlib import Path

from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import JSONResponse, PlainTextResponse

from infer_fp16 import convert_image_to_svg, ensure_model, health_payload

HOST = os.environ.get("UNLIMITED_SVG_HOST", "0.0.0.0")
PORT = int(os.environ.get("UNLIMITED_SVG_PORT", "18186"))
PRELOAD = os.environ.get("UNLIMITED_SVG_PRELOAD", "1") not in ("0", "false", "False")

app = FastAPI(title="Unlimited-SVG", version="1.0.0")
_infer_lock = asyncio.Lock()
_busy = False
_last_ms: float | None = None


@app.on_event("startup")
def _startup():
    if PRELOAD:
        ensure_model()


@app.get("/health")
def health():
    payload = health_payload()
    payload["busy"] = _busy
    payload["last_infer_ms"] = _last_ms
    return payload


@app.post("/v1/image2svg")
async def image2svg(file: UploadFile = File(...)):
    global _busy, _last_ms
    suffix = Path(file.filename or "input.png").suffix.lower() or ".png"
    if suffix not in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".tif", ".tiff"}:
        raise HTTPException(status_code=400, detail="unsupported image type")

    raw = await file.read()
    if not raw:
        raise HTTPException(status_code=400, detail="empty upload")
    if len(raw) > 80 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="image too large")

    if _infer_lock.locked():
        raise HTTPException(status_code=409, detail="SVG service busy, retry later")

    async with _infer_lock:
        _busy = True
        t0 = time.time()
        tmp_path = None
        try:
            with tempfile.NamedTemporaryFile(suffix=suffix, delete=False) as tmp:
                tmp.write(raw)
                tmp_path = tmp.name
            svg = await asyncio.to_thread(convert_image_to_svg, tmp_path)
            _last_ms = (time.time() - t0) * 1000.0
            return PlainTextResponse(svg, media_type="image/svg+xml; charset=utf-8")
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e)[:800]) from e
        finally:
            _busy = False
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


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
