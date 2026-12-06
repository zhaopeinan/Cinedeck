/**
 * Queue worker for svg_jobs → Unlimited-SVG remote (multi-GPU gateway).
 * Concurrency follows remote idle workers; stalled / incomplete runs auto-retry.
 */
import fs from 'fs';
import path from 'path';
import { SvgJobService, jobWorkDir, type SvgJobRow } from './svgJobService';
import { checkSvgRemoteHealth, forceSvgRemoteIdle, remoteImageToSvgStreaming } from './svgRemoteClient';
import { rasterizeTextPrompt } from './svgTextRaster';
import { mapPool, mergeTileSvgs, splitImageToQuadrants } from './svgComplexTiles';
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
/** Cooldown between orphan GPU force_idle calls. */
const ORPHAN_FORCE_COOLDOWN_MS = Math.max(45_000, Number(process.env.UNLIMITED_SVG_ORPHAN_FORCE_MS || 90_000));
/** No chars yet: allow long vision-encode / first-token window before stall. */
const FIRST_TOKEN_GRACE_MS = Math.max(STALL_MS, Number(process.env.UNLIMITED_SVG_FIRST_TOKEN_GRACE_MS || 8 * 60 * 1000));
let lastOrphanForceAt = 0;
let orphanForceInflight = false;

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
  return /Incomplete SVG|未闭合|停滞|中止|返回内容无效|ECONNRESET|socket hang up|timeout|超时|正忙|busy|409|unknown error|连接丢失|服务重启|force_idle|EPIPE/i.test(msg);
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

/**
 * User cancel / delete: abort HTTP and promptly release GPU orphans.
 * Does not use force_all, so other still-proxying jobs are preserved.
 */
export function abortAndReleaseSvgJob(jobId: string): void {
  abortSvgJob(jobId);
  localRunning.delete(jobId);
  jobControls.delete(jobId);
  // Bypass cooldown — user explicitly asked to free the card.
  lastOrphanForceAt = 0;
  orphanForceInflight = false;
  setTimeout(() => {
    void clearOrphanRemoteWorkers('user-cancel', { force: true });
  }, 600);
  setTimeout(() => {
    if (localRunning.size === 0) {
      void clearOrphanRemoteWorkers('user-cancel-followup', { force: true });
    }
    pumpSvgQueue();
  }, 4_000);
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
  let abortedLive = false;
  for (const row of jobs.listRunning()) {
    const ctrl = jobControls.get(row.id);
    const lastProgress = ctrl?.lastProgressAt ?? (Date.parse(row.updated_at || '') || 0);
    if (!lastProgress) continue;
    const idleFor = now - lastProgress;
    // Before any real tokens, use a longer grace (vision encode can take minutes).
    const limit = (ctrl && ctrl.lastChars <= 0) ? FIRST_TOKEN_GRACE_MS : STALL_MS;
    if (idleFor < limit) continue;

    if (localRunning.has(row.id) && ctrl) {
      console.warn(`[svgWorker] stall abort ${row.id} (no progress ${Math.round(idleFor / 1000)}s, chars=${ctrl.lastChars})`);
      ctrl.abort();
      abortedLive = true;
      continue;
    }
    // Orphaned running row (no local worker) — DB zombie
    requeueOrFail(row, `生成停滞：超过 ${Math.round(limit / 60000)} 分钟无进度更新`);
  }
  if (abortedLive) {
    // After abort, worker should self-exit; force_idle is a backup if proxy stuck.
    setTimeout(() => {
      if (localRunning.size === 0) void clearOrphanRemoteWorkers('stall-abort');
    }, 12_000);
  }
  // Safety: local fully idle but remote still busy for a while → orphan CUDA.
  if (localRunning.size === 0 && jobs.countRunning() === 0) {
    void maybeReapRemoteOrphans();
  }
}

/** Only force_idle when remote busy persists across two watchdog ticks with no local work. */
let idleBusyTicks = 0;
async function maybeReapRemoteOrphans(): Promise<void> {
  try {
    const health = await checkSvgRemoteHealth();
    if (!health.ok || !health.gateway) {
      idleBusyTicks = 0;
      return;
    }
    const busy = Number(health.workers_busy || 0);
    if (busy <= 0 || localRunning.size > 0) {
      idleBusyTicks = 0;
      return;
    }
    idleBusyTicks += 1;
    // ~30s of sustained orphan busy (watchdog every 15s)
    if (idleBusyTicks >= 2) {
      idleBusyTicks = 0;
      await clearOrphanRemoteWorkers('watchdog-idle-persistent');
    }
  } catch {
    idleBusyTicks = 0;
  }
}

async function clearOrphanRemoteWorkers(
  reason: string,
  opts?: { all?: boolean; force?: boolean },
): Promise<void> {
  const now = Date.now();
  if (!opts?.force && orphanForceInflight) return;
  if (!opts?.force && now - lastOrphanForceAt < ORPHAN_FORCE_COOLDOWN_MS) return;
  orphanForceInflight = true;
  lastOrphanForceAt = now;
  try {
    const health = await checkSvgRemoteHealth();
    if (!health.ok || !health.gateway) return;
    const busy = Number(health.workers_busy || 0);
    const idle = Number(health.workers_idle || 0);
    if (busy <= 0 && !opts?.all) return;
    // Only force when we have nothing local running (true orphans), or after stall abort.
    if ((reason === 'watchdog-idle' || reason === 'fill-queue-blocked' || reason === 'watchdog-idle-persistent')
      && localRunning.size > 0) return;
    // User cancel while another job still runs: only reap orphans (not force_all).
    if (reason.startsWith('user-cancel') && localRunning.size > 0 && !opts?.all) {
      // still OK to reap orphans
    }
    console.warn(`[svgWorker] force_idle (${reason}): remote busy=${busy} idle=${idle} all=${!!opts?.all}`);
    const res = await forceSvgRemoteIdle({ all: opts?.all });
    console.warn(
      `[svgWorker] force_idle done ok=${res.ok} restarted=${JSON.stringify(res.restarted || [])} idle=${res.workers_idle}`,
    );
    const jobs = jobsRef;
    if (jobs) {
      for (const q of jobs.listQueued().slice(0, 8)) {
        jobs.patch(q.id, {
          message: res.ok
            ? '已清理僵尸 GPU，等待 worker 就绪…'
            : `等待空闲 GPU（清理失败：${(res.detail || '').slice(0, 80)}）`,
        });
      }
    }
    setTimeout(() => pumpSvgQueue(), 3000);
  } catch (e: any) {
    console.warn('[svgWorker] force_idle error', e?.message || e);
  } finally {
    orphanForceInflight = false;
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
  let healthBusy = 0;
  let healthOk = true;
  let healthDetail = '';
  try {
    const health = await checkSvgRemoteHealth();
    healthOk = !!health.ok;
    healthBusy = Number(health.workers_busy || 0);
    healthDetail = health.detail || '';
    if (!health.ok) {
      idleSlots = 0;
    } else if (typeof health.workers_idle === 'number' && health.gateway) {
      idleSlots = Math.max(0, health.workers_idle);
    } else {
      idleSlots = health.busy ? 0 : 1;
    }
  } catch {
    idleSlots = jobs.countRunning() > 0 ? 0 : 1;
  }

  const queued = jobs.listQueued();
    if (idleSlots <= 0) {
    for (const q of queued.slice(0, 8)) {
      const msg = !healthOk
        ? `排队中：SVG 服务不可用${healthDetail ? `（${healthDetail.slice(0, 60)}）` : ''}`
        : healthBusy > 0
          ? `排队中：GPU 正被其他任务/收尾占用（busy=${healthBusy}），稍后自动继续…`
          : '排队中：等待空闲 GPU worker（模型加载中）…';
      if (q.message !== msg) jobs.patch(q.id, { message: msg });
    }
    return;
  }

  let remaining = idleSlots;
  for (const job of queued) {
    if (remaining <= 0) break;
    if (localRunning.has(job.id)) continue;
    // Complex jobs prefer 2 GPU slots when available (2×2 tiles in parallel waves).
    const need = job.complex ? Math.min(2, Math.max(1, remaining)) : 1;
    if (remaining < need && job.complex && remaining < 1) continue;
    if (!job.complex && remaining < 1) continue;
    remaining -= job.complex ? Math.min(2, remaining) : 1;
    localRunning.add(job.id);
    void runOne(job.id).finally(() => {
      localRunning.delete(job.id);
      jobControls.delete(job.id);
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
      jobs.patch(jobId, {
        progress: 25,
        message: row.complex ? '复杂图：切分四宫格…' : '调用 SVG 推理服务…',
      });
    }

    const previewPath = path.join(dir, 'preview.svg');
    const isComplex = !!(row.complex) && row.mode === 'image';

    let svg: string;
    if (isComplex) {
      svg = await runComplexTiles(jobId, imagePath!, dir, previewPath, attempt, ac.signal);
    } else {
      svg = await runSingleImage(jobId, imagePath!, previewPath, attempt, ac.signal);
    }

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

async function runSingleImage(
  jobId: string,
  imagePath: string,
  previewPath: string,
  attempt: number,
  signal: AbortSignal,
): Promise<string> {
  const jobs = jobsRef!;
  let lastPartialAt = 0;
  return remoteImageToSvgStreaming(
    imagePath,
    ({ svg: partial, chars }) => {
      touchProgress(jobId, chars);
      if (partial) {
        try {
          fs.writeFileSync(previewPath, annotateDefsOnlyPreview(partial, chars), 'utf-8');
        } catch {
          // ignore
        }
      }
      const now = Date.now();
      if (now - lastPartialAt < 1500) return;
      lastPartialAt = now;
      const latest = jobs.get(jobId);
      if (!latest || latest.status !== 'running' || !chars) return;
      const est = Math.min(90, Math.max(30, Math.round(30 + Math.min(chars, 40000) / 40000 * 60)));
      const attemptNote = attempt > 1 ? ` · 第${attempt}次` : '';
      jobs.patch(jobId, {
        progress: est,
        message: `生成中（约 ${chars} 字符${attemptNote}）`,
      });
    },
    signal,
  );
}

async function runComplexTiles(
  jobId: string,
  imagePath: string,
  dir: string,
  previewPath: string,
  attempt: number,
  signal: AbortSignal,
): Promise<string> {
  const jobs = jobsRef!;
  const tilesDir = path.join(dir, 'tiles');
  jobs.patch(jobId, { progress: 20, message: '复杂图：切分四宫格（含重叠）…' });
  const split = await splitImageToQuadrants(imagePath, tilesDir, 0.08);
  fs.writeFileSync(path.join(tilesDir, 'split.json'), JSON.stringify(split, null, 2), 'utf-8');

  let health = await checkSvgRemoteHealth();
  let concurrency = 1;
  if (health.ok && health.gateway) {
    // This job already occupies scheduling; use idle + 1 as practical parallel budget.
    concurrency = Math.max(1, Math.min(2, (health.workers_idle || 0) + 1));
  } else if (health.ok && !health.busy) {
    concurrency = 1;
  }

  const labels = ['左上', '右上', '左下', '右下'];
  const done = new Array(split.tiles.length).fill(false);
  const tileSvgs: Array<{ index: number; svg: string }> = [];

  jobs.patch(jobId, {
    progress: 28,
    message: `复杂图：并行生成分块（并发 ${concurrency}/4）…`,
  });

  try {
    await mapPool(split.tiles, concurrency, async (tile) => {
      if (signal.aborted) throw new Error('生成已中止');
      const label = labels[tile.index] || `块${tile.index}`;
      // Reset stall clock when a new tile starts (avoid false stall between tiles).
      const ctrl = jobControls.get(jobId);
      if (ctrl) ctrl.lastProgressAt = Date.now();
      let lastPartialAt = 0;
      const onPartial = ({ svg: partial, chars }: { svg: string; chars: number }) => {
        touchProgress(jobId, chars);
        if (partial) {
          try {
            // Live preview: show the tile currently streaming
            fs.writeFileSync(previewPath, annotateDefsOnlyPreview(partial, chars), 'utf-8');
          } catch {
            // ignore
          }
        }
        const now = Date.now();
        if (now - lastPartialAt < 2000) return;
        lastPartialAt = now;
        const finished = done.filter(Boolean).length;
        const latest = jobs.get(jobId);
        if (!latest || latest.status !== 'running') return;
        const est = Math.min(88, 30 + finished * 14 + Math.min(10, Math.round((chars || 0) / 8000)));
        jobs.patch(jobId, {
          progress: est,
          message: `复杂图：生成${label}（${finished}/4 完成 · 约 ${chars || 0} 字符）`,
        });
      };
      // Retry transient busy — one tile getting 409 must not fail the whole complex job.
      let svg = '';
      for (let tryNo = 1; tryNo <= 4; tryNo++) {
        if (signal.aborted) throw new Error('生成已中止');
        try {
          svg = await remoteImageToSvgStreaming(tile.path, onPartial, signal);
          break;
        } catch (err: any) {
          const msg = String(err?.message || err);
          if (/正忙|busy|409/i.test(msg) && tryNo < 4) {
            jobs.patch(jobId, {
              message: `复杂图：${label} GPU 忙，等待重试（${tryNo}/4）…`,
            });
            await new Promise((r) => setTimeout(r, 8_000 * tryNo));
            continue;
          }
          throw err;
        }
      }
      if (!svg || !/<\/svg>/i.test(svg)) {
        throw new Error(`Incomplete SVG：分块 ${label} 未闭合`);
      }
      const outTile = path.join(tilesDir, `tile_${tile.index}.svg`);
      fs.writeFileSync(outTile, svg, 'utf-8');
      tileSvgs.push({ index: tile.index, svg });
      done[tile.index] = true;
      const finished = done.filter(Boolean).length;
      jobs.patch(jobId, {
        progress: Math.min(90, 30 + finished * 15),
        message: `复杂图：已完成 ${finished}/4 分块`,
      });
    });
  } catch (e) {
    // Fail-fast: abort sibling tile HTTP streams so GPUs are not left busy.
    const ctrl = jobControls.get(jobId);
    try {
      ctrl?.abort();
    } catch {
      // ignore
    }
    // Let gateway orphan timer reap CUDA leftovers — do not force_idle here
    // (that was rebooting workers while the other tile / next retry needed them).
    throw e;
  }

  jobs.patch(jobId, { progress: 92, message: '复杂图：合并四宫格 SVG…' });
  const merged = mergeTileSvgs(split, tileSvgs);
  try {
    fs.writeFileSync(previewPath, merged, 'utf-8');
  } catch {
    // ignore
  }
  const attemptNote = attempt > 1 ? ` · 第${attempt}次` : '';
  jobs.patch(jobId, {
    progress: 95,
    message: `复杂图：合并完成，准备落盘${attemptNote}`,
  });
  return merged;
}

function touchProgress(jobId: string, chars: number): void {
  const ctrl = jobControls.get(jobId);
  if (!ctrl) return;
  // Any stream callback (including ping / chars=0) proves the GPU link is alive.
  ctrl.lastProgressAt = Date.now();
  if (chars > ctrl.lastChars) {
    ctrl.lastChars = chars;
  }
}
