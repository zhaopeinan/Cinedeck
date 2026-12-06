/**
 * Unlimited-SVG jobs: image/text → SVG (remote GPU worker).
 */
import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { AccessOpts, ownerInClause, ownsOrGranted } from './accessControl';

const DATA_DIR = path.resolve(process.cwd(), '..', 'data');
export const SVG_JOB_DIR = path.join(DATA_DIR, 'svg-jobs');
fs.mkdirSync(SVG_JOB_DIR, { recursive: true });

export type SvgMode = 'image' | 'text';
export type SvgStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface SvgJobRow {
  id: string;
  user_id: string;
  mode: SvgMode;
  title: string;
  prompt: string | null;
  source_path: string | null;
  result_svg_path: string | null;
  status: SvgStatus;
  progress: number;
  message: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  version_count: number;
  duration_ms: number | null;
  /** How many inference attempts have been started for this job. */
  attempt_count: number;
  /** 1 = complex mode: 2×2 tile generate then merge. */
  complex: number;
}

export interface SvgVersionInfo {
  version: number;
  path: string;
  createdAt: string | null;
  isLatest: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
}

export function jobWorkDir(jobId: string): string {
  const dir = path.join(SVG_JOB_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function versionsDir(jobId: string): string {
  const dir = path.join(jobWorkDir(jobId), 'versions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function versionFilePath(jobId: string, version: number): string {
  return path.join(versionsDir(jobId), `v${String(version).padStart(3, '0')}.svg`);
}

export function versionMetaPath(jobId: string, version: number): string {
  return path.join(versionsDir(jobId), `v${String(version).padStart(3, '0')}.meta.json`);
}

export function calcDurationMs(startedAt: string | null | undefined, finishedAt: string | null | undefined): number | null {
  if (!startedAt || !finishedAt) return null;
  const a = Date.parse(startedAt);
  const b = Date.parse(finishedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return b - a;
}

function readVersionMeta(jobId: string, version: number): {
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
} {
  const metaFile = versionMetaPath(jobId, version);
  if (!fs.existsSync(metaFile)) {
    return { startedAt: null, finishedAt: null, durationMs: null };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf-8'));
    return {
      startedAt: raw.startedAt || null,
      finishedAt: raw.finishedAt || null,
      durationMs: typeof raw.durationMs === 'number' ? raw.durationMs : calcDurationMs(raw.startedAt, raw.finishedAt),
    };
  } catch {
    return { startedAt: null, finishedAt: null, durationMs: null };
  }
}

function writeVersionMeta(
  jobId: string,
  version: number,
  meta: { startedAt: string | null; finishedAt: string; durationMs: number | null },
): void {
  fs.writeFileSync(versionMetaPath(jobId, version), JSON.stringify(meta, null, 2), 'utf-8');
}

/** List saved SVG versions for a job (filesystem + version_count). */
export function listSvgVersions(row: SvgJobRow): SvgVersionInfo[] {
  const count = Math.max(0, Number(row.version_count) || 0);
  const out: SvgVersionInfo[] = [];
  for (let v = 1; v <= count; v++) {
    const p = versionFilePath(row.id, v);
    if (!fs.existsSync(p)) continue;
    let createdAt: string | null = null;
    try {
      createdAt = fs.statSync(p).mtime.toISOString();
    } catch {
      createdAt = null;
    }
    const meta = readVersionMeta(row.id, v);
    out.push({
      version: v,
      path: p,
      createdAt: meta.finishedAt || createdAt,
      isLatest: v === count,
      startedAt: meta.startedAt,
      finishedAt: meta.finishedAt || createdAt,
      durationMs: meta.durationMs,
    });
  }
  // Legacy: completed job with output.svg but no version_count yet
  if (
    out.length === 0
    && row.result_svg_path
    && fs.existsSync(row.result_svg_path)
  ) {
    let createdAt: string | null = null;
    try {
      createdAt = fs.statSync(row.result_svg_path).mtime.toISOString();
    } catch {
      createdAt = null;
    }
    out.push({
      version: 1,
      path: row.result_svg_path,
      createdAt: row.finished_at || createdAt,
      isLatest: true,
      startedAt: row.started_at,
      finishedAt: row.finished_at || createdAt,
      durationMs: row.duration_ms ?? calcDurationMs(row.started_at, row.finished_at || createdAt),
    });
  }
  return out;
}

export function previewPath(jobId: string): string {
  return path.join(jobWorkDir(jobId), 'preview.svg');
}

export function publicSvgJob(row: SvgJobRow) {
  const versions = listSvgVersions(row).map((v) => ({
    version: v.version,
    createdAt: v.createdAt,
    isLatest: v.isLatest,
    startedAt: v.startedAt,
    finishedAt: v.finishedAt,
    durationMs: v.durationMs,
  }));
  const hasResult = versions.length > 0
    || (row.status === 'completed' && !!row.result_svg_path && fs.existsSync(row.result_svg_path));

  let durationMs = row.duration_ms ?? calcDurationMs(row.started_at, row.finished_at);
  // live elapsed while generating
  if ((row.status === 'running' || row.status === 'queued') && row.started_at && row.status === 'running') {
    durationMs = calcDurationMs(row.started_at, new Date().toISOString());
  }

  const previewFile = previewPath(row.id);
  let hasPreview = false;
  let previewUpdatedAt: string | null = null;
  let previewStage: 'none' | 'defs_only' | 'drawing' = 'none';
  if (fs.existsSync(previewFile)) {
    hasPreview = true;
    try {
      previewUpdatedAt = fs.statSync(previewFile).mtime.toISOString();
    } catch {
      previewUpdatedAt = null;
    }
    try {
      const txt = fs.readFileSync(previewFile, 'utf-8');
      // Rough: if closing </defs> exists and little/no scene after it (before placeholder text)
      const defsEnd = txt.toLowerCase().lastIndexOf('</defs>');
      const after = defsEnd >= 0 ? txt.slice(defsEnd + 7) : txt;
      const hasScene = /<(path|rect|g|text|circle|use|image|polygon|polyline)\b/i.test(after)
        && !/正在构建图形定义/.test(txt);
      previewStage = hasScene ? 'drawing' : 'defs_only';
    } catch {
      previewStage = 'defs_only';
    }
  }

  return {
    id: row.id,
    mode: row.mode,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    progress: row.progress,
    message: row.message,
    error: row.error,
    hasResult,
    hasPreview,
    previewUpdatedAt,
    previewStage,
    versionCount: versions.length,
    versions,
    canRetry: row.status === 'failed' || row.status === 'cancelled' || row.status === 'completed',
    attemptCount: row.attempt_count ?? 0,
    complex: !!(row.complex ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs,
  };
}

export class SvgJobService {
  constructor(private db: Database.Database) {}

  create(input: {
    id: string;
    userId: string;
    mode: SvgMode;
    title?: string;
    prompt?: string | null;
    sourcePath?: string | null;
    complex?: boolean;
  }): SvgJobRow {
    const now = new Date().toISOString();
    const row: SvgJobRow = {
      id: input.id,
      user_id: input.userId,
      mode: input.mode,
      title: (input.title || (input.mode === 'text' ? '文字转 SVG' : '图片转 SVG')).slice(0, 200),
      prompt: input.prompt ? String(input.prompt).slice(0, 8000) : null,
      source_path: input.sourcePath || null,
      result_svg_path: null,
      status: 'queued',
      progress: 0,
      message: input.complex ? '排队中（复杂图 · 四宫格）' : '排队中',
      error: null,
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
      version_count: 0,
      duration_ms: null,
      attempt_count: 0,
      complex: input.complex ? 1 : 0,
    };
    this.db.prepare(`
      INSERT INTO svg_jobs (
        id, user_id, mode, title, prompt, source_path, result_svg_path,
        status, progress, message, error, created_at, updated_at, started_at, finished_at, version_count, duration_ms, attempt_count, complex
      ) VALUES (
        @id, @user_id, @mode, @title, @prompt, @source_path, @result_svg_path,
        @status, @progress, @message, @error, @created_at, @updated_at, @started_at, @finished_at, @version_count, @duration_ms, @attempt_count, @complex
      )
    `).run(row);
    return row;
  }

  get(id: string): SvgJobRow | null {
    return (this.db.prepare(`SELECT * FROM svg_jobs WHERE id = ?`).get(id) as SvgJobRow | undefined) || null;
  }

  getOwned(id: string, userId: string, opts?: AccessOpts): SvgJobRow | null {
    const row = this.get(id);
    if (!row || !ownsOrGranted(row.user_id, userId, opts)) return null;
    return row;
  }

  listForUser(ownerIds: string | string[], limit = 40): SvgJobRow[] {
    const ids = Array.isArray(ownerIds) ? ownerIds : [ownerIds];
    const { sql, params } = ownerInClause(ids);
    return this.db.prepare(
      `SELECT * FROM svg_jobs WHERE user_id IN (${sql}) ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, Math.min(100, Math.max(1, limit))) as SvgJobRow[];
  }

  listQueued(): SvgJobRow[] {
    return this.db.prepare(
      `SELECT * FROM svg_jobs WHERE status = 'queued' ORDER BY created_at ASC`,
    ).all() as SvgJobRow[];
  }

  hasRunning(): boolean {
    return this.countRunning() > 0;
  }

  countRunning(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM svg_jobs WHERE status = 'running'`,
    ).get() as { n: number } | undefined;
    return Number(row?.n) || 0;
  }

  listRunning(): SvgJobRow[] {
    return this.db.prepare(
      `SELECT * FROM svg_jobs WHERE status = 'running' ORDER BY started_at ASC`,
    ).all() as SvgJobRow[];
  }

  /** After process restart, in-memory workers are gone — fail leftover running rows. */
  recoverStaleRunning(reason = '任务中断：服务重启或推理连接丢失，请重试'): number {
    const rows = this.listRunning();
    const now = new Date().toISOString();
    for (const row of rows) {
      this.patch(row.id, {
        status: 'failed',
        message: '失败',
        error: reason,
        finished_at: now,
      });
    }
    return rows.length;
  }

  patch(
    id: string,
    patch: Partial<Pick<SvgJobRow,
      'status' | 'progress' | 'message' | 'error' | 'source_path' | 'result_svg_path' | 'title' | 'started_at' | 'finished_at' | 'version_count' | 'duration_ms' | 'attempt_count'
    >>,
  ): SvgJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const status = patch.status ?? cur.status;
    let finished = cur.finished_at;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      finished = patch.finished_at ?? cur.finished_at ?? now;
    } else if (status === 'queued' || status === 'running') {
      finished = patch.finished_at !== undefined ? patch.finished_at : (status === 'queued' ? null : cur.finished_at);
    }
    let started = cur.started_at;
    if (status === 'running') {
      if (patch.started_at !== undefined) {
        started = patch.started_at;
      } else if (!started) {
        started = now;
      }
    }
    if (status === 'queued' && patch.started_at === null) {
      started = null;
    }

    let durationMs: number | null = patch.duration_ms !== undefined
      ? patch.duration_ms
      : (cur.duration_ms ?? null);
    if (status === 'queued' && patch.duration_ms === null) {
      durationMs = null;
    } else if (
      (status === 'completed' || status === 'failed' || status === 'cancelled')
      && patch.duration_ms === undefined
    ) {
      durationMs = calcDurationMs(started, finished) ?? durationMs;
    }

    this.db.prepare(`
      UPDATE svg_jobs SET
        status = ?, progress = ?, message = ?, error = ?,
        source_path = ?, result_svg_path = ?, title = ?,
        updated_at = ?, started_at = ?, finished_at = ?, version_count = ?, duration_ms = ?, attempt_count = ?
      WHERE id = ?
    `).run(
      status,
      patch.progress !== undefined ? patch.progress : cur.progress,
      patch.message !== undefined ? patch.message : cur.message,
      patch.error !== undefined ? patch.error : cur.error,
      patch.source_path !== undefined ? patch.source_path : cur.source_path,
      patch.result_svg_path !== undefined ? patch.result_svg_path : cur.result_svg_path,
      patch.title !== undefined ? patch.title : cur.title,
      now,
      started,
      finished,
      patch.version_count !== undefined ? patch.version_count : (cur.version_count ?? 0),
      durationMs,
      patch.attempt_count !== undefined ? patch.attempt_count : (cur.attempt_count ?? 0),
      id,
    );
    return this.get(id);
  }

  cancel(id: string): SvgJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    if (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled') {
      return cur;
    }
    if (cur.status === 'queued') {
      return this.patch(id, {
        status: 'cancelled',
        message: '已取消',
        progress: cur.progress,
        finished_at: new Date().toISOString(),
        duration_ms: 0,
      });
    }
    const finishedAt = new Date().toISOString();
    return this.patch(id, {
      status: 'cancelled',
      message: '已请求取消（若推理已开始可能仍会跑完）',
      progress: cur.progress,
      finished_at: finishedAt,
      duration_ms: calcDurationMs(cur.started_at, finishedAt),
    });
  }

  /** Delete DB row and remove the job work directory (source / preview / versions). */
  remove(id: string): boolean {
    const cur = this.get(id);
    if (!cur) return false;
    this.db.prepare(`DELETE FROM svg_jobs WHERE id = ?`).run(id);
    const dir = path.join(SVG_JOB_DIR, id);
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    } catch (e) {
      console.warn(`[svgJob] failed to remove work dir ${dir}`, e);
    }
    // Also remove source_path if it somehow lived outside the work dir
    if (cur.source_path && !cur.source_path.startsWith(dir) && fs.existsSync(cur.source_path)) {
      try {
        fs.unlinkSync(cur.source_path);
      } catch {
        // ignore
      }
    }
    return true;
  }

  /**
   * Retry failed/cancelled, or regenerate completed.
   * Keeps existing version files; next success appends a new version.
   */
  retry(id: string): SvgJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    if (cur.status === 'queued' || cur.status === 'running') {
      throw new Error('任务进行中，无法重试');
    }
    if (cur.mode === 'image' && (!cur.source_path || !fs.existsSync(cur.source_path))) {
      throw new Error('缺少源图片，无法重试');
    }
    if (cur.mode === 'text' && !(cur.prompt || '').trim() && (!cur.source_path || !fs.existsSync(cur.source_path))) {
      throw new Error('缺少文字描述，无法重试');
    }

    // Backfill legacy single output into versions/ so regenerate does not lose it
    const existing = listSvgVersions(cur);
    if (
      cur.result_svg_path
      && fs.existsSync(cur.result_svg_path)
      && (cur.version_count || 0) === 0
      && existing.length === 1
      && existing[0].path === cur.result_svg_path
    ) {
      const dest = versionFilePath(cur.id, 1);
      if (!fs.existsSync(dest)) {
        fs.copyFileSync(cur.result_svg_path, dest);
      }
      const finishedAt = cur.finished_at || new Date().toISOString();
      writeVersionMeta(cur.id, 1, {
        startedAt: cur.started_at,
        finishedAt,
        durationMs: cur.duration_ms ?? calcDurationMs(cur.started_at, finishedAt),
      });
      this.patch(cur.id, { version_count: 1 });
    }

    const label = cur.status === 'completed' ? '重新生成排队中' : '重试排队中';
    return this.patch(id, {
      status: 'queued',
      progress: 0,
      message: label,
      error: null,
      started_at: null,
      finished_at: null,
      duration_ms: null,
    });
  }

  /** Persist a successful SVG as a new version; returns updated row. */
  saveNewVersion(id: string, svg: string): SvgJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    const next = Math.max(0, Number(cur.version_count) || 0) + 1;
    const finishedAt = new Date().toISOString();
    const startedAt = cur.started_at || finishedAt;
    const durationMs = calcDurationMs(startedAt, finishedAt);
    const verPath = versionFilePath(id, next);
    fs.writeFileSync(verPath, svg, 'utf-8');
    writeVersionMeta(id, next, { startedAt, finishedAt, durationMs });
    const outSvg = path.join(jobWorkDir(id), 'output.svg');
    fs.writeFileSync(outSvg, svg, 'utf-8');
    fs.writeFileSync(path.join(jobWorkDir(id), 'output.txt'), svg, 'utf-8');
    return this.patch(id, {
      status: 'completed',
      progress: 100,
      message: `完成（版本 v${next}）`,
      result_svg_path: outSvg,
      version_count: next,
      finished_at: finishedAt,
      duration_ms: durationMs,
      error: null,
    });
  }
}
