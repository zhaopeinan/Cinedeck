/**
 * HTTP client for Ace-Step / music generate gateway on T4 (:23766 → gpu05).
 */
import axios from 'axios';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';

const DEFAULT_BASE = process.env.MUSIC_GEN_BASE_URL || 'http://127.0.0.1:23766';
const TIMEOUT_MS = Number(process.env.MUSIC_GEN_TIMEOUT_MS || 30 * 60 * 1000);

export function getMusicGenBaseUrl(): string {
  return (process.env.MUSIC_GEN_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
}

export type MusicRemoteHealth = {
  ok: boolean;
  busy?: boolean;
  readiness?: string;
  queued?: string[];
  current?: string | null;
  running?: string[];
  detail?: string;
};

export type MusicGenerateInput = {
  prompt: string;
  duration?: number;
  lyrics?: string;
  seed?: number;
  bpm?: number;
  key?: string;
  timeout?: number;
};

export type MusicSessionInfo = {
  id: string;
  status: string;
  options?: Record<string, unknown>;
  song?: Record<string, unknown>;
  error?: string;
  detail?: string;
  progress?: number;
  audio_url?: string;
};

export async function checkMusicRemoteHealth(): Promise<MusicRemoteHealth> {
  const base = getMusicGenBaseUrl();
  try {
    const res = await axios.get(`${base}/health`, { timeout: 8000, proxy: false as any });
    const data = res.data || {};
    const info = data.info || {};
    return {
      ok: !!data.ok || data.upstream === 'ready' || info.readiness === 'ready',
      busy: !!(data.busy ?? info.busy),
      readiness: info.readiness || data.upstream || undefined,
      queued: Array.isArray(info.queued) ? info.queued.map(String) : [],
      current: info.current ? String(info.current) : null,
      running: Array.isArray(info.running) ? info.running.map(String) : [],
    };
  } catch (e: any) {
    return {
      ok: false,
      detail: e?.code === 'ECONNREFUSED'
        ? '音乐生成服务未启动或隧道未接通'
        : (e?.message || 'health check failed'),
    };
  }
}

/** Submit async generate (wait:false). Remote may queue when busy. */
export async function remoteMusicGenerate(input: MusicGenerateInput): Promise<{
  id: string;
  status: string;
  statusUrl?: string;
  audioUrl?: string;
}> {
  const base = getMusicGenBaseUrl();
  const body: Record<string, unknown> = {
    prompt: String(input.prompt || '').trim(),
    wait: false,
  };
  if (input.duration != null) body.duration = Number(input.duration);
  if (input.lyrics != null && String(input.lyrics).trim()) body.lyrics = String(input.lyrics);
  if (input.seed != null && Number.isFinite(Number(input.seed))) body.seed = Number(input.seed);
  if (input.bpm != null && Number.isFinite(Number(input.bpm))) body.bpm = Number(input.bpm);
  if (input.key != null && String(input.key).trim()) body.key = String(input.key).trim();
  if (input.timeout != null && Number.isFinite(Number(input.timeout))) body.timeout = Number(input.timeout);

  const res = await axios.post(`${base}/v1/generate`, body, {
    timeout: 60_000,
    proxy: false as any,
    validateStatus: () => true,
  });
  if (res.status >= 400) {
    const detail = typeof res.data === 'object'
      ? JSON.stringify(res.data).slice(0, 400)
      : String(res.data || '').slice(0, 400);
    throw new Error(`音乐服务错误 (${res.status}): ${detail || 'generate failed'}`);
  }
  const data = res.data || {};
  const id = String(data.id || '');
  if (!id) throw new Error('音乐服务未返回 session id');
  return {
    id,
    status: String(data.status || 'queued'),
    statusUrl: data.status_url ? String(data.status_url) : undefined,
    audioUrl: data.audio_url ? String(data.audio_url) : undefined,
  };
}

export async function remoteMusicSession(sessionId: string): Promise<MusicSessionInfo> {
  const base = getMusicGenBaseUrl();
  const res = await axios.get(`${base}/v1/sessions/${encodeURIComponent(sessionId)}`, {
    timeout: 15_000,
    proxy: false as any,
    validateStatus: () => true,
  });
  if (res.status === 404) {
    throw new Error('远程会话不存在或已过期');
  }
  if (res.status >= 400) {
    throw new Error(`查询会话失败 (${res.status})`);
  }
  const data = res.data || {};
  return {
    id: String(data.id || sessionId),
    status: String(data.status || ''),
    options: data.options,
    song: data.song,
    error: data.error ? String(data.error) : undefined,
    detail: data.detail ? String(data.detail) : undefined,
    progress: typeof data.progress === 'number' ? data.progress : undefined,
    audio_url: data.audio_url ? String(data.audio_url) : undefined,
  };
}

/** Download WAV for a completed session into destPath. */
export async function remoteMusicDownloadWav(sessionId: string, destPath: string): Promise<void> {
  const base = getMusicGenBaseUrl();
  const url = new URL(`${base}/v1/sessions/${encodeURIComponent(sessionId)}/audio.wav`);
  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;

  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.part`;

  await new Promise<void>((resolve, reject) => {
    const file = fs.createWriteStream(tmp);
    const req = lib.get(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        timeout: TIMEOUT_MS,
      },
      (res) => {
        if ((res.statusCode || 500) >= 400) {
          file.close();
          try { fs.unlinkSync(tmp); } catch { /* ignore */ }
          reject(new Error(`下载音频失败 (${res.statusCode})`));
          return;
        }
        res.pipe(file);
        file.on('finish', () => {
          file.close(() => {
            try {
              fs.renameSync(tmp, destPath);
              resolve();
            } catch (e) {
              reject(e);
            }
          });
        });
      },
    );
    req.on('timeout', () => {
      req.destroy();
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      reject(new Error('下载音频超时'));
    });
    req.on('error', (e) => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      reject(e);
    });
    file.on('error', (e) => {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      reject(e);
    });
  });

  const st = fs.statSync(destPath);
  if (!st.size) throw new Error('下载的音频文件为空');
}

export function isMusicSessionTerminal(status: string): boolean {
  // Ace-Step gateway uses "complete" (not "completed").
  return /^(complete|completed|done|success|failed|error|cancelled|canceled)$/i.test(status);
}

export function isMusicSessionFailed(status: string): boolean {
  return /^(failed|error|cancelled|canceled)$/i.test(status);
}

export function isMusicSessionSuccess(status: string): boolean {
  return /^(complete|completed|done|success)$/i.test(status);
}
