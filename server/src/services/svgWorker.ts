/**
 * Queue worker for svg_jobs → Unlimited-SVG remote (multi-GPU gateway).
 * Concurrency follows remote idle workers (one job per free GPU worker).
 */
import fs from 'fs';
import path from 'path';
import { SvgJobService, jobWorkDir } from './svgJobService';
import { checkSvgRemoteHealth, remoteImageToSvgStreaming } from './svgRemoteClient';
import { rasterizeTextPrompt } from './svgTextRaster';
import type { LlmService } from './llmService';

let pumping = false;
let llmRef: LlmService | null = null;
let jobsRef: SvgJobService | null = null;
/** In-flight runOne promises started by this process (avoids double-claim races). */
const localRunning = new Set<string>();

/** Mid-gen SVG often only has <defs>; inject a visible placeholder so preview isn't a blank box. */
function annotateDefsOnlyPreview(svg: string, rawChars = 0): string {
  if (/正在构建图形定义/.test(svg)) return svg;
  const defsEnd = svg.toLowerCase().lastIndexOf('</defs>');
  const after = defsEnd >= 0 ? svg.slice(defsEnd + 7) : svg;
  // Visible scene outside defs (ignore closing svg tag)
  const scene = after.replace(/<\/svg>\s*$/i, '');
  if (/<(path|rect|g|text|circle|use|image|polygon|polyline|ellipse|line)\b/i.test(scene)) {
    return svg;
  }
  const note = rawChars > 0
    ? `生成中：defs 阶段 · 约 ${rawChars} 字符`
    : '生成中：正在构建图形定义（defs）…';
  const placeholder =
    '<rect width="1024" height="1024" fill="#f5f7fa"/>'
    + `<text x="512" y="490" text-anchor="middle" font-family="sans-serif" font-size="28" fill="#8c8c8c">${note}</text>`
    + '<text x="512" y="530" text-anchor="middle" font-family="sans-serif" font-size="18" fill="#bfbfbf">主画面元素稍后出现</text>';
  if (/<\/svg>\s*$/i.test(svg)) {
    return svg.replace(/<\/svg>\s*$/i, `${placeholder}</svg>`);
  }
  return `${svg}${placeholder}</svg>`;
}

export function initSvgWorker(jobs: SvgJobService, llm?: LlmService | null) {
  jobsRef = jobs;
  llmRef = llm || null;
  try {
    const n = jobs.recoverStaleRunning();
    if (n > 0) console.warn(`[svgWorker] recovered ${n} stale running job(s)`);
  } catch (e) {
    console.warn('[svgWorker] stale recovery failed', e);
  }
}

export function pumpSvgQueue(): void {
  if (pumping || !jobsRef) return;
  pumping = true;
  void fillQueue().finally(() => {
    pumping = false;
  });
}

async function fillQueue(): Promise<void> {
  const jobs = jobsRef;
  if (!jobs) return;

  let idleSlots = 1;
  try {
    const health = await checkSvgRemoteHealth();
    if (!health.ok) return;
    if (typeof health.workers_idle === 'number' && health.gateway) {
      idleSlots = Math.max(0, health.workers_idle);
    } else {
      idleSlots = health.busy ? 0 : 1;
    }
  } catch {
    idleSlots = jobs.countRunning() > 0 ? 0 : 1;
  }
  if (idleSlots <= 0) return;

  const queued = jobs.listQueued();
  const toStart = Math.min(idleSlots, queued.length);
  for (let i = 0; i < toStart; i++) {
    const id = queued[i].id;
    if (localRunning.has(id)) continue;
    localRunning.add(id);
    void runOne(id).finally(() => {
      localRunning.delete(id);
      setImmediate(() => pumpSvgQueue());
    });
  }
}

async function runOne(jobId: string): Promise<void> {
  const jobs = jobsRef!;
  const row = jobs.get(jobId);
  if (!row || row.status !== 'queued') return;

  jobs.patch(jobId, {
    status: 'running',
    progress: 5,
    message: '开始处理',
    started_at: new Date().toISOString(),
    finished_at: null,
    duration_ms: null,
  });

  const dir = jobWorkDir(jobId);
  try {
    let imagePath = row.source_path;
    if (row.mode === 'text') {
      jobs.patch(jobId, { progress: 15, message: '文字排版为图片…' });
      const pngPath = path.join(dir, 'text_source.png');
      const raster = await rasterizeTextPrompt(row.prompt || '', pngPath, {
        llm: llmRef || undefined,
        userId: row.user_id,
      });
      imagePath = raster.path;
      jobs.patch(jobId, {
        source_path: imagePath,
        title: raster.title || row.title,
        progress: 35,
        message: '调用 SVG 推理服务…',
      });
    } else {
      if (!imagePath || !fs.existsSync(imagePath)) {
        throw new Error('缺少上传图片');
      }
      jobs.patch(jobId, { progress: 25, message: '调用 SVG 推理服务…' });
    }

    const previewPath = path.join(dir, 'preview.svg');
    let lastPartialAt = 0;
    const svg = await remoteImageToSvgStreaming(imagePath!, ({ svg: partial, chars }) => {
      try {
        fs.writeFileSync(previewPath, annotateDefsOnlyPreview(partial, chars), 'utf-8');
      } catch {
        // ignore preview IO errors
      }
      const now = Date.now();
      if (now - lastPartialAt < 1500) return;
      lastPartialAt = now;
      const latest = jobs.get(jobId);
      if (!latest || latest.status !== 'running') return;
      // Map raw chars into 30–90% progress (soft estimate)
      const est = Math.min(90, Math.max(30, Math.round(30 + Math.min(chars, 40000) / 40000 * 60)));
      jobs.patch(jobId, {
        progress: est,
        message: `生成中（中间预览已更新，约 ${chars} 字符）`,
      });
    });
    // re-check cancel
    const latest = jobs.get(jobId);
    if (latest?.status === 'cancelled') {
      jobs.patch(jobId, { message: '已取消', progress: latest.progress });
      return;
    }

    jobs.saveNewVersion(jobId, svg);
    try {
      if (fs.existsSync(previewPath)) fs.unlinkSync(previewPath);
    } catch {
      // ignore
    }
  } catch (e: any) {
    const latest = jobs.get(jobId);
    if (latest?.status === 'cancelled') return;
    const msg = String(e?.message || e);
    // Soft busy: put back to queue so another GPU slot can pick it up
    if (/正忙|busy|409/i.test(msg) && latest?.status === 'running') {
      jobs.patch(jobId, {
        status: 'queued',
        progress: 0,
        message: '等待空闲 GPU…',
        error: null,
        started_at: null,
        finished_at: null,
        duration_ms: null,
      });
      setTimeout(() => pumpSvgQueue(), 2000);
      return;
    }
    const finishedAt = new Date().toISOString();
    jobs.patch(jobId, {
      status: 'failed',
      progress: latest?.progress ?? 0,
      message: '失败',
      error: msg.slice(0, 800),
      finished_at: finishedAt,
      // duration_ms auto-filled by patch from started_at/finished_at
    });
  }
}
