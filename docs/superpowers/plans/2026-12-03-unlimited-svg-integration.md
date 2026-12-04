# Unlimited-SVG 图/文转矢量 Integration Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 Cinedeck 中一步到位接入「图片转 SVG」与「文字转 SVG」，异步任务、可下载、进任务中心；推理跑在 gpu05 GPU6，不占本机显卡。

**Architecture:** gpu05 常驻 FastAPI 推理服务（仅 `CUDA_VISIBLE_DEVICES=6`，单队列）。Cinedeck `server` 用 Job + Worker 调该服务；文字路径先由 LLM/本地画布渲成 PNG，再走同一图转 SVG 接口。前端新 Hub 入口 `/svg-studio`。

**Tech Stack:** FastAPI + PyTorch FP16（gpu05）、Express/better-sqlite3 Job、React/Ant Design 页面、现有 LLM（`llmService`）用于文→草图描述或直接辅助。

## Global Constraints

- 推理只允许 gpu05 **GPU 6**，禁止动 0–5（maya 等业务）。
- 模型路径固定：`/data/home/pnzhao/unlimited-svg/model`，venv：`.../unlimited-svg/venv`。
- Node 侧不加载权重；只 HTTP 调用 `UNLIMITED_SVG_BASE_URL`。
- 任务异步：上传/提交 → queued/running → 可下载 SVG；超时默认 ≥10 分钟。
- 访问控制沿用现有 `authRequired` + `AccessControl`。
- UI 文案中文；不引入默认紫色 AI 风花活，沿用 Hub/现有页面风格。
- 不把 `.cache/Unlimited-SVG*` 大文件提交进 Git。

## File Map

| Path | Responsibility |
|------|----------------|
| `gpu-services/unlimited-svg/server.py` | FastAPI：`/health`、`/v1/image2svg`、单飞队列 |
| `gpu-services/unlimited-svg/infer_fp16.py` | 从现有 `infer_hf_fp16.py` 抽出可 import 的推理核 |
| `gpu-services/unlimited-svg/deploy.sh` | rsync + systemd/nohup 部署到 gpu05 |
| `server/src/db/schema.ts` | `svg_jobs` 表 |
| `server/src/services/svgJobService.ts` | CRUD、状态、产物路径 |
| `server/src/services/svgWorker.ts` | 泵队列：文→图（可选）→调 GPU API→落盘 |
| `server/src/services/svgRemoteClient.ts` | HTTP 客户端 + 健康检查 |
| `server/src/services/svgTextRaster.ts` | 文字模式：LLM 结构化草图或 Pillow/HTML 渲 PNG |
| `server/src/routes/svg.ts` | REST：创建/列表/详情/下载/取消 |
| `server/src/index.ts` | 挂载路由与 worker |
| `server/src/services/jobRegistry.ts` | 注册 `svg` kind |
| `client/src/pages/SvgStudioPage/index.tsx` | 上传图 / 输入文字、进度、预览下载 |
| `client/src/api/index.ts` | SVG API |
| `client/src/App.tsx` / `HubPage` | 路由与入口 |

---

### Task 1: gpu05 FastAPI 推理服务

**Files:**
- Create: `gpu-services/unlimited-svg/infer_fp16.py`
- Create: `gpu-services/unlimited-svg/server.py`
- Create: `gpu-services/unlimited-svg/requirements.txt`
- Create: `gpu-services/unlimited-svg/deploy.sh`

- [x] Step 1: 把现有 `infer_hf_fp16.py` 抽成 `convert_image_to_svg(path) -> str`，强制 FP16、GPU6
- [x] Step 2: FastAPI：`GET /health`（含 cuda/model loaded）、`POST /v1/image2svg`（multipart image → svg text）；进程内 `asyncio.Lock` 单飞
- [x] Step 3: `deploy.sh` rsync 到 gpu05 并后台拉起（端口默认 `18186`，仅内网）
- [x] Step 4: 用已有 sample.png 打一发 curl 冒烟，确认返回合法 `<svg`

**Done when:** 从跳板可 `curl http://127.0.0.1:18186/health` 与 image2svg 成功。

---

### Task 2: Server 数据模型与 Job 服务

**Files:**
- Modify: `server/src/db/schema.ts`
- Create: `server/src/services/svgJobService.ts`
- Create: `server/src/services/svgRemoteClient.ts`

- [x] Step 1: 建表 `svg_jobs`（id, user_id, mode image|text, status, progress, message, error, source_path, prompt, result_svg_path, created/updated/started/finished）
- [x] Step 2: `SvgJobService`：create / list / get / updateProgress / complete / fail / cancel
- [x] Step 3: `svgRemoteClient`：health + postImage（超时、错误映射中文）

**Done when:** 单测或手动脚本能 create job 行并 mock remote。

---

### Task 3: Worker + 文字栅格化

**Files:**
- Create: `server/src/services/svgTextRaster.ts`
- Create: `server/src/services/svgWorker.ts`

- [ ] Step 1: `svgTextRaster`：文字 → 白底 PNG（标题/要点排版）；可选调 `llmService` 把长文收成短标签列表再画
- [ ] Step 2: `pumpSvgQueue`：取 queued → 若 text 先栅格 → 调 remote → 写 `data/svg-jobs/<id>/output.svg` → complete
- [ ] Step 3: 失败写入 error；GPU 不可达时明确「SVG 服务不可用」

**Done when:** 本地用 mock remote 或真服务跑通 image/text 各一单。

---

### Task 4: HTTP 路由与任务中心

**Files:**
- Create: `server/src/routes/svg.ts`
- Modify: `server/src/index.ts`
- Modify: `server/src/services/jobRegistry.ts`
- Modify: `client` 任务中心若按 kind 过滤则补 `svg`

- [ ] Step 1: `POST /api/v1/svg/jobs`（multipart image 或 json `{prompt}`）、`GET` 列表/详情、`GET .../result.svg`、`POST .../cancel`
- [ ] Step 2: 挂载 `authRequired`；启动时 `pumpSvgQueue`
- [ ] Step 3: `JobKind` 增加 `svg`，任务中心可取消/跳转 `/svg-studio?job=`

**Done when:** 用 curl + token 能建任务并下载 SVG。

---

### Task 5: 前端 SvgStudio 页面

**Files:**
- Create: `client/src/pages/SvgStudioPage/index.tsx`
- Modify: `client/src/api/index.ts`
- Modify: `client/src/App.tsx`
- Modify: `client/src/pages/HubPage/index.tsx`

- [ ] Step 1: API 封装 create/list/get/download
- [ ] Step 2: 页面：Tab「图片」「文字」；上传/粘贴；轮询进度；完成后 inline 预览 + 下载
- [ ] Step 3: Hub 卡片「矢量工坊」；路由 `/svg-studio`
- [ ] Step 4: 服务 health 角标（可用/不可用）

**Done when:** 浏览器可完整走通图转与文转。

---

### Task 6: 配置、运维与收尾

**Files:**
- Modify: `server` env 示例 / Settings 只读展示（若有系统设置页）
- Modify: `README.md` 简短说明外挂服务
- Optional: `docs/unlimited-svg-ops.md` 部署与排障

- [ ] Step 1: `UNLIMITED_SVG_BASE_URL` 文档化；默认指向可经跳板转发的地址策略（本机 ssh -L 或内网反代）
- [ ] Step 2: README「可选服务」一节
- [ ] Step 3: 端到端：复杂架构图 + 一段文字说明各一单
- [ ] Step 4: 提交代码（不含权重）；确认 gpu05 服务仍在跑

**Done when:** 文档可复现部署；产品路径闭环。

---

## Execution Order

1 → 2 → 3 → 4 → 5 → 6。每完成一 Task 再开下一 Task；不跨 Task 大改。

## Out of Scope（本轮不做）

- vLLM 加速 / 多卡并行
- 把 SVG 自动塞进 HyperFrame/Explain 时间线（可后续 Task）
- 本机 macOS 上跑模型
