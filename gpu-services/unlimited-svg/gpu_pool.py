"""GPU discovery helpers for Unlimited-SVG multi-card scheduling."""
from __future__ import annotations

import json
import os
import re
import subprocess
from dataclasses import dataclass
from typing import List


@dataclass
class GpuStat:
    index: int
    name: str
    memory_total_mb: int
    memory_used_mb: int
    memory_free_mb: int
    utilization: int


def _parse_int(s: str) -> int:
    m = re.search(r"-?\d+", s.replace(",", ""))
    return int(m.group(0)) if m else 0


def list_gpus() -> List[GpuStat]:
    """Query nvidia-smi for all visible GPUs (host indices)."""
    try:
        out = subprocess.check_output(
            [
                "nvidia-smi",
                "--query-gpu=index,name,memory.total,memory.used,memory.free,utilization.gpu",
                "--format=csv,noheader,nounits",
            ],
            text=True,
            stderr=subprocess.DEVNULL,
            timeout=8,
        )
    except Exception:
        return []

    gpus: List[GpuStat] = []
    for line in out.strip().splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) < 6:
            continue
        try:
            gpus.append(
                GpuStat(
                    index=int(parts[0]),
                    name=parts[1],
                    memory_total_mb=_parse_int(parts[2]),
                    memory_used_mb=_parse_int(parts[3]),
                    memory_free_mb=_parse_int(parts[4]),
                    utilization=_parse_int(parts[5]),
                )
            )
        except Exception:
            continue
    return gpus


def allowlist() -> List[int] | None:
    """
    Optional allowlist via UNLIMITED_SVG_GPU_ALLOWLIST=0,1,6,7
    Empty / unset => all GPUs eligible for consideration.
    """
    raw = os.environ.get("UNLIMITED_SVG_GPU_ALLOWLIST", "").strip()
    if not raw:
        return None
    out: List[int] = []
    for part in raw.split(","):
        part = part.strip()
        if not part:
            continue
        try:
            out.append(int(part))
        except ValueError:
            continue
    return out or None


def min_free_mb() -> int:
    # Model footprint ~13–15 GiB FP16; require headroom before spawning a new worker.
    return int(os.environ.get("UNLIMITED_SVG_MIN_FREE_MB", "16000"))


def worker_base_port() -> int:
    return int(os.environ.get("UNLIMITED_SVG_WORKER_BASE_PORT", "18200"))


def gpus_to_json(gpus: List[GpuStat]) -> list:
    return [
        {
            "index": g.index,
            "name": g.name,
            "memory_total_mb": g.memory_total_mb,
            "memory_used_mb": g.memory_used_mb,
            "memory_free_mb": g.memory_free_mb,
            "utilization": g.utilization,
        }
        for g in gpus
    ]


def dump_gpus() -> str:
    return json.dumps(gpus_to_json(list_gpus()), ensure_ascii=False)
