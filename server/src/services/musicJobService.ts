/**
 * 造乐师 jobs: prompt → WAV (remote Ace-Step / music gateway).
 */
import type Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { AccessOpts, ownerInClause, ownsOrGranted } from './accessControl';

const DATA_DIR = path.resolve(process.cwd(), '..', 'data');
export const MUSIC_JOB_DIR = path.join(DATA_DIR, 'music-jobs');
fs.mkdirSync(MUSIC_JOB_DIR, { recursive: true });

export type MusicStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface MusicJobRow {
  id: string;
  user_id: string;
  title: string;
  prompt: string;
  lyrics: string | null;
  duration_sec: number;
  bpm: number | null;
  music_key: string | null;
  seed: number | null;
  remote_session_id: string | null;
  result_wav_path: string | null;
  status: MusicStatus;
  progress: number;
  message: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
  duration_ms: number | null;
  attempt_count: number;
}

export function jobWorkDir(jobId: string): string {
  const dir = path.join(MUSIC_JOB_DIR, jobId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function resultWavPath(jobId: string): string {
  return path.join(jobWorkDir(jobId), 'result.wav');
}

export function calcDurationMs(startedAt: string | null | undefined, finishedAt: string | null | undefined): number | null {
  if (!startedAt || !finishedAt) return null;
  const a = Date.parse(startedAt);
  const b = Date.parse(finishedAt);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return null;
  return b - a;
}

export function publicMusicJob(row: MusicJobRow) {
  const hasResult = !!(row.result_wav_path && fs.existsSync(row.result_wav_path));
  const durationMs = row.duration_ms ?? (
    row.status === 'running'
      ? (row.started_at ? Math.max(0, Date.now() - Date.parse(row.started_at)) : null)
      : calcDurationMs(row.started_at, row.finished_at)
  );
  return {
    id: row.id,
    title: row.title,
    prompt: row.prompt,
    lyrics: row.lyrics,
    durationSec: row.duration_sec,
    bpm: row.bpm,
    key: row.music_key,
    seed: row.seed,
    remoteSessionId: row.remote_session_id,
    status: row.status,
    progress: row.progress,
    message: row.message,
    error: row.error,
    hasResult,
    canRetry: row.status === 'failed' || row.status === 'cancelled' || row.status === 'completed',
    attemptCount: row.attempt_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    durationMs,
  };
}

export class MusicJobService {
  constructor(private db: Database.Database) {}

  create(input: {
    id: string;
    userId: string;
    prompt: string;
    title?: string;
    lyrics?: string | null;
    durationSec?: number;
    bpm?: number | null;
    key?: string | null;
    seed?: number | null;
  }): MusicJobRow {
    const now = new Date().toISOString();
    const prompt = String(input.prompt || '').trim();
    const title = (input.title || prompt || '未命名曲目').slice(0, 120);
    // Ace-Step gateway accepts at least up to 300s; keep a hard cap to avoid runaway jobs.
    const rawDur = Number(input.durationSec);
    const durationSec = Math.max(5, Math.min(300, Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 30));
    const row: MusicJobRow = {
      id: input.id,
      user_id: input.userId,
      title,
      prompt: prompt.slice(0, 4000),
      lyrics: input.lyrics ? String(input.lyrics).slice(0, 8000) : null,
      duration_sec: durationSec,
      bpm: input.bpm != null && Number.isFinite(Number(input.bpm)) ? Number(input.bpm) : null,
      music_key: input.key ? String(input.key).slice(0, 32) : null,
      seed: input.seed != null && Number.isFinite(Number(input.seed)) ? Number(input.seed) : null,
      remote_session_id: null,
      result_wav_path: null,
      status: 'queued',
      progress: 0,
      message: '排队中',
      error: null,
      created_at: now,
      updated_at: now,
      started_at: null,
      finished_at: null,
      duration_ms: null,
      attempt_count: 0,
    };
    this.db.prepare(`
      INSERT INTO music_jobs (
        id, user_id, title, prompt, lyrics, duration_sec, bpm, music_key, seed,
        remote_session_id, result_wav_path, status, progress, message, error,
        created_at, updated_at, started_at, finished_at, duration_ms, attempt_count
      ) VALUES (
        @id, @user_id, @title, @prompt, @lyrics, @duration_sec, @bpm, @music_key, @seed,
        @remote_session_id, @result_wav_path, @status, @progress, @message, @error,
        @created_at, @updated_at, @started_at, @finished_at, @duration_ms, @attempt_count
      )
    `).run(row);
    return row;
  }

  get(id: string): MusicJobRow | null {
    return (this.db.prepare(`SELECT * FROM music_jobs WHERE id = ?`).get(id) as MusicJobRow | undefined) || null;
  }

  getOwned(id: string, userId: string, opts?: AccessOpts): MusicJobRow | null {
    const row = this.get(id);
    if (!row || !ownsOrGranted(row.user_id, userId, opts)) return null;
    return row;
  }

  listForUser(ownerIds: string | string[], limit = 40): MusicJobRow[] {
    const ids = Array.isArray(ownerIds) ? ownerIds : [ownerIds];
    const { sql, params } = ownerInClause(ids);
    return this.db.prepare(
      `SELECT * FROM music_jobs WHERE user_id IN (${sql}) ORDER BY created_at DESC LIMIT ?`,
    ).all(...params, Math.min(100, Math.max(1, limit))) as MusicJobRow[];
  }

  listQueued(): MusicJobRow[] {
    return this.db.prepare(
      `SELECT * FROM music_jobs WHERE status = 'queued' ORDER BY created_at ASC`,
    ).all() as MusicJobRow[];
  }

  listRunning(): MusicJobRow[] {
    return this.db.prepare(
      `SELECT * FROM music_jobs WHERE status = 'running' ORDER BY started_at ASC`,
    ).all() as MusicJobRow[];
  }

  hasRunning(): boolean {
    return this.countRunning() > 0;
  }

  countRunning(): number {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM music_jobs WHERE status = 'running'`,
    ).get() as { n: number } | undefined;
    return Number(row?.n) || 0;
  }

  /**
   * On process restart: only fail in-flight jobs that never got a remote session.
   * Jobs with remote_session_id are left as running so the worker can resume polling.
   */
  recoverStaleRunning(reason = '任务中断：服务重启，请重试'): number {
    const rows = this.listRunning();
    const now = new Date().toISOString();
    let n = 0;
    for (const row of rows) {
      if (row.remote_session_id) {
        this.patch(row.id, {
          message: '服务已恢复，继续同步远程结果…',
          progress: Math.max(row.progress || 0, 15),
        });
        continue;
      }
      this.patch(row.id, {
        status: 'failed',
        message: '失败',
        error: reason,
        finished_at: now,
      });
      n += 1;
    }
    return n;
  }

  patch(
    id: string,
    patch: Partial<Pick<MusicJobRow,
      | 'status' | 'progress' | 'message' | 'error'
      | 'remote_session_id' | 'result_wav_path' | 'title'
      | 'started_at' | 'finished_at' | 'duration_ms' | 'attempt_count'
    >>,
  ): MusicJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const status = patch.status ?? cur.status;
    let finishedAt = patch.finished_at !== undefined ? patch.finished_at : cur.finished_at;
    let durationMs = patch.duration_ms !== undefined ? patch.duration_ms : cur.duration_ms;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      if (!finishedAt) finishedAt = now;
      if (durationMs == null) {
        durationMs = calcDurationMs(patch.started_at ?? cur.started_at, finishedAt);
      }
    } else if (status === 'queued' || status === 'running') {
      if (patch.finished_at === undefined) finishedAt = null;
      if (patch.duration_ms === undefined && status === 'queued') durationMs = null;
    }
    const next: MusicJobRow = {
      ...cur,
      ...patch,
      status,
      finished_at: finishedAt,
      duration_ms: durationMs,
      updated_at: now,
    };
    this.db.prepare(`
      UPDATE music_jobs SET
        title = @title,
        remote_session_id = @remote_session_id,
        result_wav_path = @result_wav_path,
        status = @status,
        progress = @progress,
        message = @message,
        error = @error,
        updated_at = @updated_at,
        started_at = @started_at,
        finished_at = @finished_at,
        duration_ms = @duration_ms,
        attempt_count = @attempt_count
      WHERE id = @id
    `).run({
      id,
      title: next.title,
      remote_session_id: next.remote_session_id,
      result_wav_path: next.result_wav_path,
      status: next.status,
      progress: next.progress,
      message: next.message,
      error: next.error,
      updated_at: next.updated_at,
      started_at: next.started_at,
      finished_at: next.finished_at,
      duration_ms: next.duration_ms,
      attempt_count: next.attempt_count,
    });
    return this.get(id);
  }

  cancel(id: string): MusicJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    if (cur.status === 'completed' || cur.status === 'failed' || cur.status === 'cancelled') return cur;
    const finishedAt = new Date().toISOString();
    return this.patch(id, {
      status: 'cancelled',
      message: cur.status === 'queued' ? '已取消' : '已取消（远程若已开始可能仍会跑完）',
      progress: cur.progress,
      finished_at: finishedAt,
      duration_ms: calcDurationMs(cur.started_at, finishedAt) ?? 0,
    });
  }

  remove(id: string): boolean {
    const cur = this.get(id);
    if (!cur) return false;
    this.db.prepare(`DELETE FROM music_jobs WHERE id = ?`).run(id);
    const dir = path.join(MUSIC_JOB_DIR, id);
    try {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      console.warn(`[musicJob] failed to remove work dir ${dir}`, e);
    }
    return true;
  }

  retry(id: string): MusicJobRow | null {
    const cur = this.get(id);
    if (!cur) return null;
    if (cur.status === 'queued' || cur.status === 'running') {
      throw new Error('任务进行中，无法重试');
    }
    if (!(cur.prompt || '').trim()) throw new Error('缺少提示词，无法重试');
    return this.patch(id, {
      status: 'queued',
      progress: 0,
      message: cur.status === 'completed' ? '重新生成排队中' : '重试排队中',
      error: null,
      remote_session_id: null,
      started_at: null,
      finished_at: null,
      duration_ms: null,
    });
  }

  markCompleted(id: string, wavPath: string): MusicJobRow | null {
    const finishedAt = new Date().toISOString();
    const cur = this.get(id);
    return this.patch(id, {
      status: 'completed',
      progress: 100,
      message: '完成',
      result_wav_path: wavPath,
      finished_at: finishedAt,
      duration_ms: calcDurationMs(cur?.started_at, finishedAt),
      error: null,
    });
  }
}
