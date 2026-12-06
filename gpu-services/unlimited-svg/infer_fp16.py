#!/usr/bin/env python3
"""Unlimited-SVG FP16 inference core for V100 (GPU visible as cuda:0)."""
from __future__ import annotations

import html
import os
import re
import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree

import torch
from PIL import Image, ImageOps
from safetensors import safe_open
from safetensors.torch import load_file
from transformers import AutoModel, AutoTokenizer

DEFAULT_MODEL_DIR = Path(
    os.environ.get("UNLIMITED_SVG_MODEL", "/data/home/pnzhao/unlimited-svg/model")
).resolve()
FAIL_DIR = Path(
    os.environ.get("UNLIMITED_SVG_FAIL_DIR", "/data/home/pnzhao/unlimited-svg/logs/fail")
)
LAST_RAW_PATH = Path(
    os.environ.get("UNLIMITED_SVG_LAST_RAW", "/data/home/pnzhao/unlimited-svg/logs/last_raw.txt")
)

_lock = threading.Lock()
_tokenizer = None
_model = None
_loaded_dir: Path | None = None
_partial_cb_local = threading.local()
# Cooperative cancel for in-flight generate (client disconnect / stall abort).
_cancel_event = threading.Event()

PARTIAL_INTERVAL_SEC = float(os.environ.get("UNLIMITED_SVG_PARTIAL_SEC", "3"))
PARTIAL_MIN_CHARS = int(os.environ.get("UNLIMITED_SVG_PARTIAL_MIN_CHARS", "600"))


def request_cancel() -> None:
    """Ask the active generate loop to stop consuming tokens ASAP."""
    _cancel_event.set()


def clear_cancel() -> None:
    _cancel_event.clear()


def cancel_requested() -> bool:
    return _cancel_event.is_set()


def flatten_alpha(image: Image.Image) -> Image.Image:
    if image.mode not in ("RGBA", "LA", "PA") and "transparency" not in image.info:
        return image.convert("RGB")
    rgba = image.convert("RGBA")
    white = Image.new("RGB", rgba.size, (255, 255, 255))
    white.paste(rgba, mask=rgba.getchannel("A"))
    return white


def patch_model_sources_to_fp16(model_dir: Path) -> None:
    for name in ("modeling_unlimitedsvg.py", "deepencoder.py"):
        path = model_dir / name
        if not path.exists():
            continue
        text = path.read_text(encoding="utf-8")
        patched = text.replace("torch.bfloat16", "torch.float16")
        if patched != text:
            bak = path.with_suffix(path.suffix + ".bf16bak")
            if not bak.exists():
                bak.write_text(text, encoding="utf-8")
            path.write_text(patched, encoding="utf-8")


def ensure_model(model_dir: Path | None = None):
    global _tokenizer, _model, _loaded_dir
    model_dir = (model_dir or DEFAULT_MODEL_DIR).resolve()
    with _lock:
        if _model is not None and _loaded_dir == model_dir:
            return _tokenizer, _model

        if not torch.cuda.is_available():
            raise RuntimeError("CUDA unavailable")

        patch_model_sources_to_fp16(model_dir)
        tokenizer = AutoTokenizer.from_pretrained(str(model_dir), trust_remote_code=True)
        if getattr(tokenizer, "pad_token_id", None) is None and getattr(tokenizer, "eos_token_id", None) is not None:
            tokenizer.pad_token = tokenizer.eos_token
        options: dict = {"low_cpu_mem_usage": True}
        weights = list(model_dir.glob("model*.safetensors"))
        if len(weights) == 1:
            with safe_open(str(weights[0]), framework="pt", device="cpu") as shard:
                metadata = shard.metadata()
            if metadata is None:
                options = {"low_cpu_mem_usage": False, "state_dict": load_file(str(weights[0]))}

        model = AutoModel.from_pretrained(
            str(model_dir),
            trust_remote_code=True,
            use_safetensors=True,
            torch_dtype=torch.float16,
            attn_implementation="eager",
            **options,
        ).eval().cuda()

        original_generate = model.generate
        eos_id = tokenizer.eos_token_id

        def generate(*args, **kwargs):
            kwargs.pop("temperature", None)
            # Keep modeling_unlimitedsvg.infer's no_repeat_ngram_size (35 in eval_mode).
            # Force a higher max_new_tokens: infer() hardcodes 8192 which truncates
            # complex diagrams mid-</path> before </svg>.
            # Model context is 32768; values like 2.4M only make generation run forever
            # after the useful window and keep the service busy (409 for everyone else).
            requested = int(os.environ.get("UNLIMITED_SVG_MAX_NEW_TOKENS", "24576"))
            kwargs["max_new_tokens"] = max(1024, min(requested, 28000))
            kwargs.setdefault("do_sample", False)
            if eos_id is not None:
                kwargs.setdefault("eos_token_id", eos_id)
                kwargs.setdefault("pad_token_id", eos_id)

            on_partial = getattr(_partial_cb_local, "cb", None)
            if on_partial is None or kwargs.get("streamer") is not None:
                return original_generate(*args, **kwargs)

            # Stream tokens so we can emit repaired mid-SVG previews.
            from transformers import TextIteratorStreamer

            streamer = TextIteratorStreamer(
                tokenizer,
                skip_prompt=True,
                skip_special_tokens=False,
                # If the consumer stops (degen abort), timed put unblocks generate.
                timeout=2.0,
            )
            kwargs["streamer"] = streamer
            holder: dict = {}

            def _run():
                holder["out"] = original_generate(*args, **kwargs)

            th = threading.Thread(target=_run, daemon=True)
            th.start()
            raw = ""
            last_t = 0.0
            last_chars = 0
            stop_str = "<｜end▁of▁sentence｜>"
            degen_err: str | None = None
            cancel_err: str | None = None
            try:
                for piece in streamer:
                    if cancel_requested():
                        cancel_err = (
                            f"SVG generation cancelled (chars={len(raw)}); releasing worker"
                        )
                        break
                    raw += piece
                    # Abort early when the model collapses into empty path spam
                    # (previously burned 20–60+ minutes then failed Incomplete SVG).
                    if len(raw) > 8000:
                        tail = raw[-4000:]
                        if tail.count("M0 0H0") >= 40 or tail.count("M0 0V0") >= 40:
                            degen_err = (
                                "SVG generation degenerated into empty path loop "
                                f"(chars={len(raw)}); aborting for retry"
                            )
                            break
                    now = time.time()
                    if (
                        now - last_t >= PARTIAL_INTERVAL_SEC
                        and len(raw) - last_chars >= PARTIAL_MIN_CHARS
                    ):
                        preview = try_partial_svg(raw, annotate=True)
                        # Always heartbeat progress — even when SVG cannot be repaired yet —
                        # otherwise the UI freezes on the last successful preview forever.
                        payload = preview or annotate_preview_svg(
                            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"></svg>',
                            len(raw),
                        )
                        try:
                            on_partial(payload, len(raw))
                        except Exception:
                            pass
                        last_t = now
                        last_chars = len(raw)
            finally:
                # Bound join so a stopped consumer cannot hang the worker forever.
                # Cancelled runs use a short join; orphan CUDA work is reaped by
                # gateway force_idle (worker process restart) if needed.
                th.join(timeout=15 if (cancel_err or cancel_requested()) else 120)

            if cancel_err:
                _persist_raw(raw, failed=True)
                raise RuntimeError(cancel_err)

            if degen_err:
                _persist_raw(raw, failed=True)
                raise RuntimeError(degen_err)

            # Final partial if useful
            cleaned = raw
            if cleaned.endswith(stop_str):
                cleaned = cleaned[: -len(stop_str)]
            preview = try_partial_svg(cleaned.strip(), annotate=True)
            if preview:
                try:
                    on_partial(preview, len(cleaned))
                except Exception:
                    pass
            elif cleaned:
                try:
                    on_partial(
                        annotate_preview_svg(
                            '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024"></svg>',
                            len(cleaned),
                        ),
                        len(cleaned),
                    )
                except Exception:
                    pass
            return holder.get("out")

        model.generate = generate
        _tokenizer, _model, _loaded_dir = tokenizer, model, model_dir
        return _tokenizer, _model


def _persist_raw(raw: str, image_path: Path | None = None, *, failed: bool = False) -> Path:
    FAIL_DIR.mkdir(parents=True, exist_ok=True)
    LAST_RAW_PATH.parent.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y%m%d_%H%M%S")
    text = raw or ""
    has_open = re.search(r"<svg\b", text, re.I) is not None
    has_close = re.search(r"</svg>", text, re.I) is not None
    meta = (
        "image={}\nchars={}\nhas_svg_open={}\nhas_svg_close={}\nfailed={}\n{}\n".format(
            image_path, len(text), has_open, has_close, failed, "=" * 60
        )
    )
    body = meta + text
    LAST_RAW_PATH.write_text(body, encoding="utf-8", errors="replace")
    path = FAIL_DIR / ("fail_{}.txt".format(stamp) if failed else "raw_{}.txt".format(stamp))
    path.write_text(body, encoding="utf-8", errors="replace")
    return path


def _repair_truncated_svg(text: str) -> str | None:
    """Rebuild truncated SVG with a tag stack; auto-close mismatched / illegal nests."""
    open_m = re.search(r"<svg\b[^>]*>", text, re.IGNORECASE)
    if not open_m:
        return None
    chunk = text[open_m.start():].strip()
    last_gt = chunk.rfind(">")
    if last_gt < 0:
        return None
    chunk = chunk[: last_gt + 1]
    chunk = re.sub(r"((?:M0 \d+ 0 \d+)+)\1{3,}", r"\1", chunk)

    voidish = {
        "path", "rect", "circle", "ellipse", "line", "polyline", "polygon",
        "stop", "use", "image", "meta", "link", "br", "hr",
    }
    # these should only contain stops / descriptive leaves, not structural groups
    leaf_containers = {"lineargradient", "radialgradient"}

    # stack entries keep original tag case for XML-correct closers
    stack: list[str] = []
    out: list[str] = []
    pos = 0

    def close_until(predicate) -> None:
        while stack and not predicate(stack[-1].lower()):
            top = stack.pop()
            out.append("</%s>" % top)

    for m in re.finditer(r"<(/?)([A-Za-z][\w:-]*)([^>]*)>", chunk):
        if m.start() > pos:
            out.append(chunk[pos:m.start()])
        pos = m.end()

        closing = bool(m.group(1))
        raw_tag = m.group(2)
        tag = raw_tag.lower()
        rest = m.group(3) or ""
        self_close = rest.rstrip().endswith("/") or tag in voidish
        token = m.group(0)

        if closing:
            names = [s.lower() for s in stack]
            if tag in names:
                close_until(lambda top, t=tag: top == t)
                if stack and stack[-1].lower() == tag:
                    stack.pop()
                    out.append(token)
            continue

        if self_close:
            out.append(token)
            continue

        if stack and stack[-1].lower() in leaf_containers and tag not in {"stop", "animate", "title", "desc"}:
            close_until(lambda top: top not in leaf_containers)

        stack.append(raw_tag)
        out.append(token)

    if pos < len(chunk):
        out.append(chunk[pos:])

    while stack:
        out.append("</%s>" % stack.pop())

    return "".join(out)


def _candidates_from_raw(text: str) -> list[str]:
    """Collect possible SVG strings from model output."""
    out: list[str] = []
    if not text:
        return out

    # markdown / code fence
    for m in re.finditer(r"```(?:svg|xml)?\s*(.*?)```", text, re.DOTALL | re.IGNORECASE):
        out.append(m.group(1).strip())

    # full paired tags
    for m in re.finditer(r"<svg\b.*?</svg>", text, re.DOTALL | re.IGNORECASE):
        out.append(m.group(0).strip())

    # HTML-escaped
    if "&lt;svg" in text.lower():
        unescaped = html.unescape(text)
        for m in re.finditer(r"<svg\b.*?</svg>", unescaped, re.DOTALL | re.IGNORECASE):
            out.append(m.group(0).strip())

    repaired = _repair_truncated_svg(text)
    if repaired:
        out.append(repaired)

    # dedupe preserve order
    seen = set()
    uniq = []
    for c in out:
        if c and c not in seen:
            seen.add(c)
            uniq.append(c)
    return uniq


def _normalize_root(svg: str) -> str:
    svg = svg.strip()
    if not svg.lower().startswith("<svg"):
        return svg
    svg = re.sub(r"^<SVG\b", "<svg", svg, count=1, flags=re.IGNORECASE)
    svg = re.sub(r"</SVG>\s*$", "</svg>", svg, count=1, flags=re.IGNORECASE)
    return svg


def _svg_has_visible_scene(svg: str) -> bool:
    """True if there is drawable content outside <defs> (not just symbol library)."""
    try:
        root = ElementTree.fromstring(svg)
    except Exception:
        return False
    for child in list(root):
        tag = child.tag.split("}")[-1].lower() if isinstance(child.tag, str) else ""
        if tag in {"defs", "title", "desc", "metadata", "style", "script"}:
            continue
        return True
    return False


def annotate_preview_svg(svg: str, raw_chars: int = 0) -> str:
    """Make mid-generation previews visible even when only <defs> exist so far."""
    if _svg_has_visible_scene(svg):
        return svg
    # Inject a placeholder scene so <img> is not a blank box.
    note = "生成中：正在构建图形定义（defs）…"
    if raw_chars > 0:
        note = f"生成中：defs 阶段 · 约 {raw_chars} 字符"
    placeholder = (
        '<rect width="1024" height="1024" fill="#f5f7fa"/>'
        f'<text x="512" y="490" text-anchor="middle" font-family="sans-serif" '
        f'font-size="28" fill="#8c8c8c">{note}</text>'
        '<text x="512" y="530" text-anchor="middle" font-family="sans-serif" '
        'font-size="18" fill="#bfbfbf">主画面元素稍后出现</text>'
    )
    if re.search(r"</svg>\s*$", svg, re.I):
        return re.sub(r"</svg>\s*$", placeholder + "</svg>", svg, count=1, flags=re.I)
    return svg + placeholder + "</svg>"


def try_partial_svg(raw: str, *, annotate: bool = True) -> str | None:
    """Best-effort mid-generation SVG for preview (None if not yet usable)."""
    for cand in _candidates_from_raw(raw or ""):
        svg = _normalize_root(cand)
        try:
            ElementTree.fromstring(svg)
            if annotate:
                return annotate_preview_svg(svg, len(raw or ""))
            return svg
        except Exception:
            continue
    return None


def extract_svg(raw: str, image_path: Path | None = None) -> str:
    text = raw or ""
    _persist_raw(text, image_path, failed=False)

    last_err: Exception | None = None
    for cand in _candidates_from_raw(text):
        svg = _normalize_root(cand)
        try:
            ElementTree.fromstring(svg)
            return svg
        except Exception as e:  # noqa: BLE001 — try next candidate
            last_err = e
            continue

    dump = _persist_raw(text, image_path, failed=True)
    preview = text.strip().replace("\n", "\\n")[:300]
    raise RuntimeError(
        f"Incomplete SVG: model output missing usable <svg>…</svg> "
        f"(chars={len(text)}, dump={dump}, preview={preview!r}"
        + (f", parse_err={last_err}" if last_err else "")
        + ")"
    )


def convert_image_to_svg(
    image_path: str | Path,
    model_dir: Path | None = None,
    on_partial=None,
) -> str:
    """Convert an image file to SVG markup (blocking, GPU).

    on_partial: optional callback(svg: str, raw_chars: int) for mid-generation previews.
    """
    tokenizer, model = ensure_model(model_dir)
    image_path = Path(image_path)
    if not image_path.is_file():
        raise FileNotFoundError(str(image_path))

    _partial_cb_local.cb = on_partial
    try:
        with TemporaryDirectory() as directory:
            prepared = Path(directory) / "input.png"
            with Image.open(image_path) as image:
                rgb = flatten_alpha(ImageOps.exif_transpose(image))
                ImageOps.pad(
                    rgb,
                    (2048, 2048),
                    method=Image.Resampling.BICUBIC,
                    color=(127, 127, 127),
                ).save(prepared)
            with torch.inference_mode():
                raw = model.infer(
                    tokenizer,
                    prompt="<image> SVG:",
                    image_file=str(prepared),
                    output_path=directory,
                    base_size=2048,
                    image_size=2048,
                    crop_mode=False,
                    eval_mode=True,
                )
        return extract_svg(raw, image_path=image_path)
    finally:
        _partial_cb_local.cb = None


def health_payload() -> dict:
    cuda = torch.cuda.is_available()
    name = torch.cuda.get_device_name(0) if cuda else None
    return {
        "ok": True,
        "cuda": cuda,
        "device": name,
        "model_dir": str(DEFAULT_MODEL_DIR),
        "model_loaded": _model is not None,
        "dtype": "float16",
    }
