# Unlimited-SVG 运维说明

## 部署（gpu05 · 多卡动态调度）

```bash
./gpu-services/unlimited-svg/deploy.sh
```

- 代码目录：`/data/home/pnzhao/unlimited-svg/service`
- 模型：`/data/home/pnzhao/unlimited-svg/model`
- **网关端口**：`18186`（对外唯一入口；T4 隧道不变）
- Worker 端口：`18200 + GPU_INDEX`（仅本机）
- 日志：`/data/home/pnzhao/unlimited-svg/logs/gateway.log`、`worker_gpu*.log`
- PID：`/data/home/pnzhao/unlimited-svg/service.pid`（网关）

调度策略：

- 周期性用 `nvidia-smi` 监测 **GPU 0–7** 空闲显存
- 空闲显存 ≥ `UNLIMITED_SVG_MIN_FREE_MB`（默认 **16000**）的卡会自动拉起 worker
- 已被 Maya 等业务占满的卡（自由显存不足）会自动跳过，不会强占
- 某卡腾空后，下一轮 reconcile 会自动启用

可选环境变量：

| 变量 | 含义 | 默认 |
|------|------|------|
| `UNLIMITED_SVG_MIN_FREE_MB` | 拉起 worker 所需空闲显存 | `16000` |
| `UNLIMITED_SVG_GPU_ALLOWLIST` | 仅允许这些卡，如 `6,7`；空=全部考虑 | 空 |
| `UNLIMITED_SVG_WORKER_BASE_PORT` | worker 端口基数 | `18200` |

健康检查：

```bash
ssh gpu05 'curl -s http://127.0.0.1:18186/health | python3 -m json.tool'
```

关注字段：`workers_total` / `workers_idle` / `workers_busy` / `gpus[]`。

## 本机联调

```bash
ssh -N -L 18186:127.0.0.1:18186 gpu05
# 另开终端
export UNLIMITED_SVG_BASE_URL=http://127.0.0.1:18186
cd server && npm run dev
```

## T4（https://172.31.246.72/）

- 宿主机 systemd：`unlimited-svg-tunnel`（`:18186` → gpu05 网关）
- dispatcher：`UNLIMITED_SVG_BASE_URL=http://host.docker.internal:18186`
- dispatcher 按 `workers_idle` **并发**出队，一路任务对应一个空闲 GPU worker
- `UNLIMITED_SVG_TIMEOUT_MS` 默认 5 小时
- 停滞保护：`UNLIMITED_SVG_STALL_MS` 默认 2 分钟无有效字符进度则中止并自动重试
- 自动重试：`UNLIMITED_SVG_MAX_ATTEMPTS` 默认 3 次（含 Incomplete SVG / 路径退化）
- **僵尸 GPU 清理**：客户端中止后 worker 仍 `busy` 时，网关 `POST /v1/force_idle` 会重启孤儿 worker；dispatcher 在本地无 running 且远程 busy 时自动调用。也可手动：
  `curl -X POST http://127.0.0.1:18186/v1/force_idle`

## 产品入口

- 页面：`/svg-studio`
- API：`/api/v1/svg/*`
- 任务中心 kind：`svg`

## 注意

- 不要手动往 Maya 已占满的卡塞模型；交给空闲显存阈值即可。
- 复杂图单路仍可能数十分钟；多卡只提高**并行路数**，不缩短单路生成时间。
- **复杂图模式**（前端勾选）：上传图 2×2 重叠切分 → 分块 image2svg（并发最多 2）→ clip 后合成一张 SVG；无需 LLM。
- 文字模式：先 Pillow 排版 PNG，再走 image2svg。
