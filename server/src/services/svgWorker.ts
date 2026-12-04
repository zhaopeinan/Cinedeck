/**
 * Single-flight queue worker for svg_jobs → Unlimited-SVG remote.
 */
import fs from 'fs';
import path from 'path';
import { SvgJobService, jobWorkDir } from './svgJobService';
import { remoteImageToSvg } from './svgRemoteClient';
import { rasterizeTextPrompt } from './svgTextRaster';
import type { LlmService } from './llmService';

let pumping = false;
let llmRef: LlmService | null = null;
let jobsRef: SvgJobService | null = null;

export function initSvgWorker(jobs: SvgJobService, llm?: LlmService | null) {
  jobsRef = jobs;
  llmRef = llm || null;
}

export function pumpSvgQueue(): void {
  if (pumping || !jobsRef) return;
  if (jobsRef.hasRunning()) return;
  const next = jobsRef.listQueued()[0];
  if (!next) return;
  pumping = true;
  void runOne(next.id).finally(() => {
    pumping = false;
    setImmediate(() => pumpSvgQueue());
  });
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

    const svg = await remoteImageToSvg(imagePath!);
    // re-check cancel
    const latest = jobs.get(jobId);
    if (latest?.status === 'cancelled') {
      jobs.patch(jobId, { message: '已取消', progress: latest.progress });
      return;
    }

    const outSvg = path.join(dir, 'output.svg');
    fs.writeFileSync(outSvg, svg, 'utf-8');
    fs.writeFileSync(path.join(dir, 'output.txt'), svg, 'utf-8');
    jobs.patch(jobId, {
      status: 'completed',
      progress: 100,
      message: '完成',
      result_svg_path: outSvg,
      finished_at: new Date().toISOString(),
      error: null,
    });
  } catch (e: any) {
    const latest = jobs.get(jobId);
    if (latest?.status === 'cancelled') return;
    jobs.patch(jobId, {
      status: 'failed',
      progress: latest?.progress ?? 0,
      message: '失败',
      error: String(e?.message || e).slice(0, 800),
      finished_at: new Date().toISOString(),
    });
  }
}
