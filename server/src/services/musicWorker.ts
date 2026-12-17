/**
 * Queue worker for music_jobs → remote music generate gateway.
 * Supports multiple queued jobs: submit wait:false (remote may queue), then poll sessions.
 */
import { MusicJobService, resultWavPath, type MusicJobRow } from './musicJobService';
import {
  checkMusicRemoteHealth,
  isMusicSessionFailed,
  isMusicSessionSuccess,
  isMusicSessionTerminal,
  remoteMusicDownloadWav,
  remoteMusicGenerate,
  remoteMusicSession,
} from './musicRemoteClient';

let pumping = false;
let jobsRef: MusicJobService | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;

/** How many local jobs may be submitted to remote in parallel (remote queues the rest). */
const MAX_INFLIGHT = Math.max(1, Number(process.env.MUSIC_GEN_MAX_INFLIGHT || 8));
const POLL_MS = Math.max(2000, Number(process.env.MUSIC_GEN_POLL_MS || 4000));

export function initMusicWorker(jobs: MusicJobService) {
  jobsRef = jobs;
  try {
    const n = jobs.recoverStaleRunning('任务中断：服务重启，请重试');
    if (n > 0) console.warn(`[musicWorker] recovered ${n} stale running job(s)`);
  } catch (e) {
    console.warn('[musicWorker] stale recovery failed', e);
  }
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      try {
        void tickMusicQueue();
      } catch (e) {
        console.warn('[musicWorker] poll error', e);
      }
    }, POLL_MS);
    if (typeof pollTimer === 'object' && 'unref' in pollTimer) {
      (pollTimer as NodeJS.Timeout).unref?.();
    }
  }
}

export function pumpMusicQueue(): void {
  if (pumping || !jobsRef) return;
  pumping = true;
  void tickMusicQueue().finally(() => {
    pumping = false;
  });
}

async function tickMusicQueue(): Promise<void> {
  const jobs = jobsRef;
  if (!jobs) return;

  // 1) Poll in-flight remote sessions
  const running = jobs.listRunning();
  for (const row of running) {
    if (!row.remote_session_id) continue;
    try {
      await pollOne(row);
    } catch (e: any) {
      const msg = String(e?.message || e);
      console.warn(`[musicWorker] poll ${row.id} failed:`, msg.slice(0, 160));
      jobs.patch(row.id, {
        status: 'failed',
        message: '失败',
        error: msg.slice(0, 800),
        finished_at: new Date().toISOString(),
      });
    }
  }

  // 2) Submit more queued jobs to remote (multi-queue)
  const inflight = jobs.countRunning();
  if (inflight >= MAX_INFLIGHT) return;

  let healthOk = true;
  try {
    const health = await checkMusicRemoteHealth();
    healthOk = !!health.ok;
    if (!health.ok) {
      for (const q of jobs.listQueued().slice(0, 8)) {
        const msg = `排队中：音乐服务不可用${health.detail ? `（${String(health.detail).slice(0, 60)}）` : ''}`;
        if (q.message !== msg) jobs.patch(q.id, { message: msg });
      }
      return;
    }
  } catch {
    healthOk = false;
  }
  if (!healthOk) return;

  const slots = Math.max(0, MAX_INFLIGHT - jobs.countRunning());
  const queued = jobs.listQueued().slice(0, slots);
  for (const job of queued) {
    await submitOne(job);
  }
}

async function submitOne(row: MusicJobRow): Promise<void> {
  const jobs = jobsRef!;
  const latest = jobs.get(row.id);
  if (!latest || latest.status !== 'queued') return;

  const attempt = (latest.attempt_count ?? 0) + 1;
  jobs.patch(row.id, {
    status: 'running',
    progress: 5,
    message: attempt > 1 ? `提交远程生成（第 ${attempt} 次）…` : '提交远程生成…',
    error: null,
    started_at: new Date().toISOString(),
    finished_at: null,
    duration_ms: null,
    attempt_count: attempt,
    remote_session_id: null,
  });

  try {
    const remote = await remoteMusicGenerate({
      prompt: latest.prompt,
      duration: latest.duration_sec,
      lyrics: latest.lyrics || undefined,
      seed: latest.seed ?? undefined,
      bpm: latest.bpm ?? undefined,
      key: latest.music_key || undefined,
      // Give remote wall-clock room for long tracks (seconds).
      timeout: Math.max(600, Math.ceil(Number(latest.duration_sec) || 30) * 4),
    });
    const after = jobs.get(row.id);
    if (!after || after.status === 'cancelled') return;
    jobs.patch(row.id, {
      remote_session_id: remote.id,
      progress: remote.status === 'queued' ? 10 : 20,
      message: remote.status === 'queued' ? '已提交，远程排队中…' : '远程生成中…',
    });
  } catch (e: any) {
    const after = jobs.get(row.id);
    if (!after || after.status === 'cancelled') return;
    jobs.patch(row.id, {
      status: 'failed',
      message: '失败',
      error: String(e?.message || e).slice(0, 800),
      finished_at: new Date().toISOString(),
    });
  }
}

async function pollOne(row: MusicJobRow): Promise<void> {
  const jobs = jobsRef!;
  const sessionId = row.remote_session_id!;
  const session = await remoteMusicSession(sessionId);
  const latest = jobs.get(row.id);
  if (!latest || latest.status !== 'running') return;

  if (isMusicSessionSuccess(session.status)) {
    jobs.patch(row.id, { progress: 92, message: '下载音频…' });
    const wav = resultWavPath(row.id);
    await remoteMusicDownloadWav(sessionId, wav);
    const again = jobs.get(row.id);
    if (!again || again.status === 'cancelled') return;
    jobs.markCompleted(row.id, wav);
    return;
  }

  if (isMusicSessionFailed(session.status) || (isMusicSessionTerminal(session.status) && !isMusicSessionSuccess(session.status))) {
    jobs.patch(row.id, {
      status: 'failed',
      message: '失败',
      error: (session.error || session.detail || `远程状态：${session.status}`).slice(0, 800),
      finished_at: new Date().toISOString(),
    });
    return;
  }

  // Still queued / running
  let progress = latest.progress || 15;
  let message = latest.message || '生成中…';
  if (/queued/i.test(session.status)) {
    progress = Math.max(progress, 12);
    message = '远程排队中…';
  } else if (/running|generating|processing/i.test(session.status)) {
    if (typeof session.progress === 'number' && Number.isFinite(session.progress)) {
      progress = Math.min(90, Math.max(25, Math.round(session.progress)));
    } else {
      progress = Math.min(88, Math.max(25, progress + 2));
    }
    message = '远程生成中…';
  }
  if (progress !== latest.progress || message !== latest.message) {
    jobs.patch(row.id, { progress, message });
  }
}
