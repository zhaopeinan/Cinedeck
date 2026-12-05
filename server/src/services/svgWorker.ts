/**
 * Queue worker for svg_jobs → Unlimited-SVG remote (multi-GPU gateway).
 * Concurrency follows remote idle workers; stalled / incomplete runs auto-retry.
 */
import fs from 'fs';
import path from 'path';
import { SvgJobService, jobWorkDir, type SvgJobRow } from './svgJobService';
import { checkSvgRemoteHealth, remoteImageToSvgStreaming } from './svgRemoteClient';
import { rasterizeTextPrompt } from './svgTextRaster';
import type { LlmService } from './llmService';

let pumping = false;
let llmRef: LlmService | null = null;
let jobsRef: SvgJobService | null = null;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

/** In-flight runOne promises started by this process (avoids double-claim races). */
const localRunning = new Set<string>();

type JobControl = {
  abort: () => void;
  /** Last time we saw a meaningful partial (chars advancing). */
  lastProgressAt: number;
  lastChars: number;
};
const jobControls = new Map<string, JobControl>();

const MAX_ATTEMPTS = Math.max(1, Number(process.env.UNLIMITED_SVG_MAX_ATTEMPTS || 3));
/** No char progress for this long ⇒ stall (abort + retry). */
const STALL_MS = Math.max(60_000, Number(process.env.UNLIMITED_SVG_STALL_MS || 2 * 60 * 1000));
const WATCHDOG_MS = 15_000;

/** Mid-gen SVG often only has <defs>; inject a visible placeholder so preview isn't a blank box. */
function annotateDefsOnlyPreview(svg: string, rawChars = 0): string {
  if (/正在构建图形定义/.test(svg) || /defs 阶段/.test(svg)) return svg;
  const defsEnd = svg.toLowerCase().lastIndexOf('</defs>');
  const after = defsEnd >= 0 ? svg.slice(defsEnd + 7) : svg;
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

function isRetryableFailure(msg: string): boolean {
  return /Incomplete SVG|未闭合|停滞|中止|返回内容无效|ECONNRESET|socket hang up|timeout|超时|正忙|busy|409/i.test(msg);
}

function requeueOrFail(row: SvgJobRow, reason: string): void {
  const jobs = jobsRef;
  if (!jobs) return;
  const attempts = row.attempt_count ?? 0;
  if (attempts < MAX_ATTEMPTS && isRetryableFailure(reason)) {
    jobs.patch(row.id, {
      status: 'queued',
      progress: 0,
      message: `自动重试中（${attempts}/${MAX_ATTEMPTS}）…`,
      error: reason.slice(0, 800),
      started_at: null,
      finished_at: null,
      duration_ms: null,
    });
    console.warn(`[svgWorker] requeue ${row.id} after: ${reason.slice(0, 120)}`);
    setTimeout(() => pumpSvgQueue(), 1500);
    return;
  }
  jobs.patch(row.id, {
    status: 'failed',
    progress: row.progress ?? 0,
    message: '失败',
    error: `${reason.slice(0, 700)}${attempts >= MAX_ATTEMPTS ? `（已重试 ${attempts} 次）` : ''}`,
    finished_at: new Date().toISOString(),
  });
}

/** Abort in-flight HTTP stream for a job (cancel / delete). */
export function abortSvgJob(jobId: string): void {
  const ctrl = jobControls.get(jobId);
  if (ctrl) {
    try {
      ctrl.abort();
    } catch {
      // ignore
    }
  }
}

export function initSvgWorker(jobs: SvgJobService, llm?: LlmService | null) {
  jobsRef = jobs;
  llmRef = llm || null;
  try {
    // Orphaned "running" rows after restart → requeue for retry instead of hard-fail once
    const running = jobs.listRunning();
    for (const row of running) {
      requeueOrFail(row, '任务中断：服务重启或推理连接丢失');
    }
    if (running.length > 0) {
      console.warn(`[svgWorker] recovered ${running.length} stale running job(s)`);
    }
  } catch (e) {
    console.warn('[svgWorker] stale recovery failed', e);
  }
  if (!watchdogTimer) {
    watchdogTimer = setInterval(() => {
      try {
        stallWatchdog();
        // Keep draining the queue whenever GPUs free up (dual-card parallel).
        pumpSvgQueue();
      } catch (e) {
        console.warn('[svgWorker] watchdog error', e);
      }
    }, WATCHDOG_MS);
    // unref so it doesn't keep process alive in tests
    if (typeof watchdogTimer === 'object' && 'unref' in watchdogTimer) {
      (watchdogTimer as NodeJS.Timeout).unref?.();
    }
  }
}

function stallWatchdog(): void {
  const jobs = jobsRef;
  if (!jobs) return;
  const now = Date.now();
  for (const row of jobs.listRunning()) {
    const ctrl = jobControls.get(row.id);
    const lastProgress = ctrl?.lastProgressAt ?? (Date.parse(row.updated_at || '') || 0);
    if (!lastProgress || now - lastProgress < STALL_MS) continue;

    if (localRunning.has(row.id) && ctrl) {
      console.warn(`[svgWorker] stall abort ${row.id} (no progress ${Math.round((now - lastProgress) / 1000)}s)`);
      ctrl.abort();
      continue;
    }
    // Orphaned running row (no local worker)
    requeueOrFail(row, `生成停滞：超过 ${Math.round(STALL_MS / 60000)} 分钟无进度更新`);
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
      jobControls.delete(id);
      setImmediate(() => pumpSvgQueue());
    });
  }
}

async function runOne(jobId: string): Promise<void> {
  const jobs = jobsRef!;
  const row = jobs.get(jobId);
  if (!row || row.status !== 'queued') return;

  const attempt = (row.attempt_count ?? 0) + 1;
  const ac = new AbortController();
  jobControls.set(jobId, {
    abort: () => ac.abort(),
    lastProgressAt: Date.now(),
    lastChars: 0,
  });

  jobs.patch(jobId, {
    status: 'running',
    progress: 5,
    message: attempt > 1 ? `开始处理（第 ${attempt}/${MAX_ATTEMPTS} 次）` : '开始处理',
    error: null,
    started_at: new Date().toISOString(),
    finished_at: null,
    duration_ms: null,
    attempt_count: attempt,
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
    const svg = await remoteImageToSvgStreaming(
      imagePath!,
      ({ svg: partial, chars }) => {
        const ctrl = jobControls.get(jobId);
        if (ctrl && chars > ctrl.lastChars) {
          ctrl.lastChars = chars;
          ctrl.lastProgressAt = Date.now();
        } else if (ctrl && partial) {
          // ping with chars=0 shouldn't reset stall if no advance — ignore
        }

        if (partial) {
          try {
            fs.writeFileSync(previewPath, annotateDefsOnlyPreview(partial, chars), 'utf-8');
          } catch {
            // ignore preview IO errors
          }
        }
        const now = Date.now();
        if (now - lastPartialAt < 1500) return;
        lastPartialAt = now;
        const latest = jobs.get(jobId);
        if (!latest || latest.status !== 'running') return;
        if (!chars) return;
        const est = Math.min(90, Math.max(30, Math.round(30 + Math.min(chars, 40000) / 40000 * 60)));
        const attemptNote = attempt > 1 ? ` · 第${attempt}次` : '';
        jobs.patch(jobId, {
          progress: est,
          message: `生成中（约 ${chars} 字符${attemptNote}）`,
        });
      },
      ac.signal,
    );

    const latest = jobs.get(jobId);
    if (latest?.status === 'cancelled') {
      jobs.patch(jobId, { message: '已取消', progress: latest.progress });
      return;
    }
    if (!svg || !/<\/svg>/i.test(svg)) {
      throw new Error('Incomplete SVG：模型输出未闭合，将自动重试');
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
    if (/正忙|busy|409/i.test(msg) && latest) {
      // Don't burn an attempt on transient busy — roll attempt back
      jobs.patch(jobId, {
        status: 'queued',
        progress: 0,
        message: '等待空闲 GPU…',
        error: null,
        started_at: null,
        finished_at: null,
        duration_ms: null,
        attempt_count: Math.max(0, (latest.attempt_count ?? 1) - 1),
      });
      setTimeout(() => pumpSvgQueue(), 2000);
      return;
    }
    if (latest) requeueOrFail(latest, msg);
  }
}
