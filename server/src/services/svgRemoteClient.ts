/**
 * HTTP client for Unlimited-SVG FastAPI on gpu05 (GPU 6).
 */
import axios from 'axios';
import FormData from 'form-data';
import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';

const DEFAULT_BASE = process.env.UNLIMITED_SVG_BASE_URL || 'http://127.0.0.1:18186';
/** Complex longshots can run a long time; default 5h, overridable via env. */
const TIMEOUT_MS = Number(process.env.UNLIMITED_SVG_TIMEOUT_MS || 5 * 60 * 60 * 1000);

export function getUnlimitedSvgBaseUrl(): string {
  return (process.env.UNLIMITED_SVG_BASE_URL || DEFAULT_BASE).replace(/\/$/, '');
}

export type SvgRemoteHealth = {
  ok: boolean;
  cuda?: boolean;
  device?: string | null;
  model_loaded?: boolean;
  busy?: boolean;
  detail?: string;
  gateway?: boolean;
  workers_total?: number;
  workers_idle?: number;
  workers_busy?: number;
  gpus?: Array<{
    index: number;
    memory_free_mb?: number;
    memory_used_mb?: number;
    utilization?: number;
  }>;
};

export type SvgPartialHandler = (info: { svg: string; chars: number }) => void;

export async function checkSvgRemoteHealth(): Promise<SvgRemoteHealth> {
  const base = getUnlimitedSvgBaseUrl();
  try {
    const res = await axios.get(`${base}/health`, { timeout: 8000, proxy: false as any });
    const data = res.data || {};
    return {
      ok: !!data.ok && (data.cuda !== false),
      cuda: data.cuda !== false,
      device: data.device ?? null,
      model_loaded: !!data.model_loaded,
      busy: !!data.busy,
      gateway: !!data.gateway,
      workers_total: Number(data.workers_total) || 0,
      workers_idle: Number(data.workers_idle) || 0,
      workers_busy: Number(data.workers_busy) || 0,
      gpus: Array.isArray(data.gpus) ? data.gpus : undefined,
    };
  } catch (e: any) {
    return {
      ok: false,
      detail: e?.code === 'ECONNREFUSED'
        ? 'SVG 服务未启动或隧道未接通'
        : (e?.message || 'health check failed'),
    };
  }
}

/**
 * Ask gateway to cancel/restart orphan busy workers (client aborted but CUDA still running).
 * Returns restarted GPU indexes when available.
 */
export async function forceSvgRemoteIdle(opts?: { all?: boolean }): Promise<{
  ok: boolean;
  restarted?: number[];
  workers_idle?: number;
  detail?: string;
}> {
  const base = getUnlimitedSvgBaseUrl();
  const qs = opts?.all ? '?all=1' : '';
  try {
    const res = await axios.post(`${base}/v1/force_idle${qs}`, null, {
      timeout: 120_000,
      proxy: false as any,
    });
    const data = res.data || {};
    return {
      ok: true,
      restarted: Array.isArray(data.restarted_gpus) ? data.restarted_gpus : [],
      workers_idle: Number(data.workers_idle) || 0,
    };
  } catch (e: any) {
    return {
      ok: false,
      detail: e?.message || 'force_idle failed',
    };
  }
}

/** Legacy non-streaming call. */
export async function remoteImageToSvg(imagePath: string): Promise<string> {
  return remoteImageToSvgStreaming(imagePath);
}

/**
 * Stream NDJSON partials from GPU service; returns final SVG.
 * onPartial is called whenever a repaired mid-generation preview is available.
 */
export async function remoteImageToSvgStreaming(
  imagePath: string,
  onPartial?: SvgPartialHandler,
  signal?: AbortSignal,
): Promise<string> {
  const base = getUnlimitedSvgBaseUrl();
  if (!fs.existsSync(imagePath)) {
    throw new Error(`源图不存在: ${imagePath}`);
  }
  if (signal?.aborted) {
    throw new Error('生成已中止');
  }

  const form = new FormData();
  form.append('file', fs.createReadStream(imagePath), {
    filename: path.basename(imagePath) || 'input.png',
    contentType: guessContentType(imagePath),
  });

  const url = new URL(`${base}/v1/image2svg`);
  url.searchParams.set('stream', '1');

  const isHttps = url.protocol === 'https:';
  const lib = isHttps ? https : http;

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      fn();
    };

    const req = lib.request(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: form.getHeaders(),
        timeout: TIMEOUT_MS,
      },
      (res) => {
        if (res.statusCode === 409) {
          settle(() => reject(new Error('SVG 服务正忙，请稍后重试')));
          res.resume();
          return;
        }
        if (!res.statusCode || res.statusCode >= 400) {
          const chunks: Buffer[] = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            settle(() => reject(new Error(`SVG 服务错误 (${res.statusCode}): ${body.slice(0, 400)}`)));
          });
          return;
        }

        let buf = '';
        let finalSvg: string | null = null;
        let streamError: string | null = null;

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          buf += chunk;
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              const ev = JSON.parse(line);
              if (ev.event === 'partial' && typeof ev.svg === 'string') {
                onPartial?.({ svg: ev.svg, chars: Number(ev.chars) || ev.svg.length });
              } else if (ev.event === 'ping') {
                // keepalive — still counts as liveness via partial watcher on client
                onPartial?.({ svg: '', chars: Number(ev.chars) || 0 });
              } else if (ev.event === 'done' && typeof ev.svg === 'string') {
                finalSvg = ev.svg;
              } else if (ev.event === 'error') {
                streamError = String(ev.detail || 'unknown error');
              }
            } catch {
              // ignore malformed line
            }
          }
        });
        res.on('end', () => {
          if (streamError) {
            const errText = streamError;
            settle(() => reject(new Error(`SVG 服务错误: ${errText.slice(0, 400)}`)));
            return;
          }
          if (finalSvg && /<svg\b/i.test(finalSvg) && /<\/svg>/i.test(finalSvg)) {
            settle(() => resolve(finalSvg!));
            return;
          }
          if (buf && /<svg\b/i.test(buf) && /<\/svg>/i.test(buf)) {
            settle(() => resolve(buf));
            return;
          }
          settle(() => reject(new Error(
            finalSvg || buf
              ? 'Incomplete SVG：模型输出未闭合，将自动重试'
              : 'SVG 服务返回内容无效',
          )));
        });
        res.on('error', (e) => settle(() => reject(e)));
      },
    );

    const onAbort = () => {
      req.destroy();
      settle(() => reject(new Error('生成停滞：长时间无有效进度，已中止以便重试')));
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy();
      settle(() => reject(new Error('SVG 推理超时，请缩小图片复杂度后重试')));
    });
    req.on('error', (e: any) => {
      if (e?.code === 'ECONNREFUSED') {
        settle(() => reject(new Error('SVG 服务不可用：请确认 gpu05 服务已启动，或隧道已接通')));
        return;
      }
      if (e?.code === 'ECONNRESET' && signal?.aborted) {
        settle(() => reject(new Error('生成停滞：长时间无有效进度，已中止以便重试')));
        return;
      }
      settle(() => reject(e));
    });

    form.pipe(req);
  });
}

function guessContentType(p: string): string {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/png';
}
