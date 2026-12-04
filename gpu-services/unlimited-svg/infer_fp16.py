#!/usr/bin/env python3
"""Unlimited-SVG FP16 inference core for V100 (GPU visible as cuda:0)."""
from __future__ import annotations

import os
import re
import threading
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

_lock = threading.Lock()
_tokenizer = None
_model = None
_loaded_dir: Path | None = None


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

        def generate(*args, **kwargs):
            kwargs.pop("temperature", None)
            kwargs.update(
                max_new_tokens=30000,
                no_repeat_ngram_size=0,
                do_sample=False,
                repetition_penalty=1,
            )
            return original_generate(*args, **kwargs)

        model.generate = generate
        _tokenizer, _model, _loaded_dir = tokenizer, model, model_dir
        return _tokenizer, _model


def extract_svg(raw: str) -> str:
    match = re.search(r"<svg\b.*?</svg>", raw, re.DOTALL)
    if match is None:
        raise RuntimeError("Incomplete SVG: model output missing <svg>…</svg>")
    svg = match.group()
    ElementTree.fromstring(svg)
    return svg


def convert_image_to_svg(image_path: str | Path, model_dir: Path | None = None) -> str:
    """Convert an image file to SVG markup (blocking, GPU)."""
    tokenizer, model = ensure_model(model_dir)
    image_path = Path(image_path)
    if not image_path.is_file():
        raise FileNotFoundError(str(image_path))

    with TemporaryDirectory() as directory:
        prepared = Path(directory) / "input.png"
        with Image.open(image_path) as image:
            ImageOps.pad(
                flatten_alpha(ImageOps.exif_transpose(image)),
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
    return extract_svg(raw)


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
