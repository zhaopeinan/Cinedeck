# 造乐师运维说明

## 远程服务（gpu05 · T4 入口）

- 对外：`http://172.31.246.72:23766`（反向隧道 → gpu05 GPU7）
- 健康：`GET /health`
- 异步生成：`POST /v1/generate` + `"wait":false` → `id` / `status_url` / `audio_url`
- 查询：`GET /v1/sessions/<id>`
- 下载：`GET /v1/sessions/<id>/audio.wav`（48 kHz stereo WAV）

可选字段：`prompt`、`duration`、`lyrics`、`seed`、`bpm`、`key`、`timeout`。

远程本身支持排队：busy 时再 `wait:false` 会进入 `info.queued`。

## Cinedeck 侧

- 页面：`/music-studio`
- API：`/api/v1/music/*`
- 任务表：`music_jobs`；音频落盘 `data/music-jobs/<id>/result.wav`
- dispatcher 环境变量：
  - `MUSIC_GEN_BASE_URL`（默认宿主机 `http://host.docker.internal:23766`）
  - `MUSIC_GEN_MAX_INFLIGHT`（本地同时提交到远程的上限，默认 8）
  - `MUSIC_GEN_POLL_MS`（轮询间隔，默认 4s）

队列策略：本地可堆积多个 `queued`；worker 用 `wait:false` 批量提交，再轮询 session 直至完成并下载 WAV。

多样本：`POST /api/v1/music/jobs` 传 `sampleCount`（1–10）会为同一 prompt 创建多个任务；未指定 seed 时自动分配递增 seed，便于挑一条。

时长：`durationSec` 允许 5–3000；非法值直接 400，不再静默回退成 30。长曲目生成与下载可能很久，可调大 `MUSIC_GEN_TIMEOUT_MS`。
