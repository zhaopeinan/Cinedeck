# Unlimited-SVG 运维说明

## 部署（gpu05 · GPU 6）

```bash
./gpu-services/unlimited-svg/deploy.sh
```

- 代码目录：`/data/home/pnzhao/unlimited-svg/service`
- 模型：`/data/home/pnzhao/unlimited-svg/model`
- 端口：`18186`（仅本机/内网）
- 日志：`/data/home/pnzhao/unlimited-svg/logs/service.log`
- PID：`/data/home/pnzhao/unlimited-svg/service.pid`

健康检查：

```bash
ssh gpu05 'curl -s http://127.0.0.1:18186/health'
```

## 本机联调

```bash
ssh -N -L 18186:127.0.0.1:18186 gpu05
# 另开终端
export UNLIMITED_SVG_BASE_URL=http://127.0.0.1:18186
cd server && npm run dev
```

## 产品入口

- 页面：`/svg-studio`
- API：`/api/v1/svg/*`
- 任务中心 kind：`svg`

## 注意

- 禁止占用 gpu05 的 GPU 0–5。
- 复杂图推理可达数分钟；服务单飞队列，忙时返回 409。
- 文字模式：先 Pillow 排版 PNG，再走 image2svg。
