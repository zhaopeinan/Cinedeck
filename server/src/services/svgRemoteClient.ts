/**
 * HTTP client for Unlimited-SVG FastAPI on gpu05 (GPU 6).
 */
import axios from 'axios';
import FormData from 'form-data';
import fs from 'fs';
import path from 'path';

const DEFAULT_BASE = process.env.UNLIMITED_SVG_BASE_URL || 'http://127.0.0.1:18186';
const TIMEOUT_MS = Number(process.env.UNLIMITED_SVG_TIMEOUT_MS || 15 * 60 * 1000);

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
};

export async function checkSvgRemoteHealth(): Promise<SvgRemoteHealth> {
  const base = getUnlimitedSvgBaseUrl();
  try {
    const res = await axios.get(`${base}/health`, { timeout: 8000, proxy: false as any });
    const data = res.data || {};
    return {
      ok: !!data.ok && !!data.cuda,
      cuda: !!data.cuda,
      device: data.device ?? null,
      model_loaded: !!data.model_loaded,
      busy: !!data.busy,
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

export async function remoteImageToSvg(imagePath: string): Promise<string> {
  const base = getUnlimitedSvgBaseUrl();
  if (!fs.existsSync(imagePath)) {
    throw new Error(`源图不存在: ${imagePath}`);
  }
  const form = new FormData();
  form.append('file', fs.createReadStream(imagePath), {
    filename: path.basename(imagePath) || 'input.png',
    contentType: guessContentType(imagePath),
  });

  try {
    const res = await axios.post(`${base}/v1/image2svg`, form, {
      headers: form.getHeaders(),
      timeout: TIMEOUT_MS,
      maxContentLength: 50 * 1024 * 1024,
      maxBodyLength: 80 * 1024 * 1024,
      responseType: 'text',
      proxy: false as any,
      validateStatus: () => true,
    });
    if (res.status === 409) {
      throw new Error('SVG 服务正忙，请稍后重试');
    }
    if (res.status >= 400) {
      const detail = typeof res.data === 'string'
        ? res.data
        : (res.data?.detail || JSON.stringify(res.data));
      throw new Error(`SVG 服务错误 (${res.status}): ${String(detail).slice(0, 400)}`);
    }
    const svg = String(res.data || '');
    if (!/<svg\b/i.test(svg)) {
      throw new Error('SVG 服务返回内容无效');
    }
    return svg;
  } catch (e: any) {
    if (e?.code === 'ECONNREFUSED') {
      throw new Error('SVG 服务不可用：请确认 gpu05 服务已启动，或本机已 ssh -L 18186:127.0.0.1:18186 gpu05');
    }
    if (e?.code === 'ECONNABORTED' || /timeout/i.test(e?.message || '')) {
      throw new Error('SVG 推理超时，请缩小图片复杂度后重试');
    }
    throw e;
  }
}

function guessContentType(p: string): string {
  const ext = path.extname(p).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.bmp') return 'image/bmp';
  return 'image/png';
}
