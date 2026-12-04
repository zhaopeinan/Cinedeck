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
}

export function jobWorkDir(jobId: string): string {
  const dir = path.join(SVG_JOB_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function publicSvgJob(row: SvgJobRow) {
  return {
    id: row.id,
    mode: row.mode,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    progress: row.progress,
    message: row.message,
    error: row.error,
    hasResult: row.status === 'completed' && !!row.result_svg_path && fs.existsSync(row.result_svg_path),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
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
      message: '排队中',
      error: null,
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
    };
    this.db.prepare(`
      INSERT INTO svg_jobs (
        id, user_id, mode, title, prompt, source_path, result_svg_path,
        status, progress, message, error, created_at, updated_at, started_at, finished_at
      ) VALUES (
        @id, @user_id, @mode, @title, @prompt, @source_path, @result_svg_path,
        @status, @progress, @message, @error, @created_at, @updated_at, @started_at, @finished_at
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
    const row = this.db.prepare(
      `SELECT 1 AS ok FROM svg_jobs WHERE status = 'running' LIMIT 1`,
    ).get() as { ok: number } | undefined;
    return !!row;
  }

  patch(
    id: string,
    patch: Partial<Pick<SvgJobRow,
      'status' | 'progress' | 'message' | 'error' | 'source_path' | 'result_svg_path' | 'title' | 'started_at' | 'finished_at'
    >>,
  ): SvgJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const status = patch.status ?? cur.status;
    let finished = cur.finished_at;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      finished = patch.finished_at ?? cur.finished_at ?? now;
    }
    let started = cur.started_at;
    if (status === 'running' && !started) {
      started = patch.started_at ?? now;
    }
    this.db.prepare(`
      UPDATE svg_jobs SET
        status = ?, progress = ?, message = ?, error = ?,
        source_path = ?, result_svg_path = ?, title = ?,
        updated_at = ?, started_at = ?, finished_at = ?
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
    // running 任务无法中断远端推理，仅标记；queued 可直接取消
    if (cur.status === 'queued') {
      return this.patch(id, { status: 'cancelled', message: '已取消', progress: cur.progress });
    }
    return this.patch(id, { status: 'cancelled', message: '已请求取消（若推理已开始可能仍会跑完）', progress: cur.progress });
  }
}
