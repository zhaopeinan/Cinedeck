import { Router, Request, Response } from 'express';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { MusicJobService, publicMusicJob, resultWavPath } from '../services/musicJobService';
import { pumpMusicQueue } from '../services/musicWorker';
import { checkMusicRemoteHealth } from '../services/musicRemoteClient';
import { AccessControl } from '../services/accessControl';

function getUser(req: Request) {
  return (req as any).user as { id: string; username: string; role: string } | undefined;
}

export function createMusicRouter(jobs: MusicJobService, accessControl?: AccessControl): Router {
  const router = Router();

  router.get('/health', async (_req: Request, res: Response) => {
    const health = await checkMusicRemoteHealth();
    res.json({ success: true, data: health, error: null });
  });

  router.get('/jobs', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const actor = AccessControl.actorFromRequest(req);
    const ownerIds = accessControl && actor ? accessControl.listAccessibleOwnerIds(actor) : [user.id];
    const rows = jobs.listForUser(ownerIds, 50);
    res.json({
      success: true,
      data: { jobs: rows.map(publicMusicJob), hasRunning: jobs.hasRunning() },
      error: null,
    });
  });

  router.get('/jobs/:id', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const row = jobs.get(String(req.params.id));
    if (!row) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '任务不存在' } });
    }
    if (!(accessControl
      ? accessControl.canAccessOwner(AccessControl.actorFromRequest(req), row.user_id)
      : (user.role === 'admin' || row.user_id === user.id))) {
      return res.status(403).json({ success: false, data: null, error: { code: 'AUTH003', message: '没有权限' } });
    }
    res.json({ success: true, data: publicMusicJob(row), error: null });
  });

  router.post('/jobs', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const body = req.body || {};
    const prompt = String(body.prompt || '').trim();
    if (!prompt) {
      return res.status(400).json({
        success: false,
        data: null,
        error: { code: '4000', message: '请填写音乐描述 prompt' },
      });
    }
    const durationSec = body.durationSec != null ? Number(body.durationSec) : Number(body.duration);
    if (!Number.isFinite(durationSec) || durationSec < 5 || durationSec > 3000) {
      return res.status(400).json({
        success: false,
        data: null,
        error: { code: '4000', message: '时长需在 5–3000 秒' },
      });
    }
    const rawCount = body.sampleCount != null ? Number(body.sampleCount)
      : (body.count != null ? Number(body.count) : 1);
    const sampleCount = Math.max(1, Math.min(10, Number.isFinite(rawCount) ? Math.floor(rawCount) : 1));

    const baseTitle = body.title ? String(body.title).trim() : undefined;
    const hasUserSeed = body.seed != null && Number.isFinite(Number(body.seed));
    const baseSeed = hasUserSeed
      ? Math.trunc(Number(body.seed))
      : (sampleCount > 1 ? (Math.floor(Math.random() * 2_147_483_647) + 1) : null);

    const created = [];
    for (let i = 0; i < sampleCount; i += 1) {
      const sampleSeed = baseSeed == null ? null : (baseSeed + i);
      const title = sampleCount > 1
        ? `${(baseTitle || prompt).slice(0, 100)} · 样本 ${i + 1}/${sampleCount}`
        : baseTitle;
      created.push(jobs.create({
        id: randomUUID(),
        userId: user.id,
        prompt,
        title,
        lyrics: body.lyrics != null ? String(body.lyrics) : null,
        durationSec,
        bpm: body.bpm != null ? Number(body.bpm) : null,
        key: body.key != null ? String(body.key) : null,
        seed: sampleSeed,
      }));
    }
    pumpMusicQueue();
    const rows = created.map(publicMusicJob);
    return res.json({
      success: true,
      data: sampleCount === 1
        ? rows[0]
        : { job: rows[0], jobs: rows, sampleCount },
      error: null,
    });
  });

  router.get('/jobs/:id/result.wav', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const row = jobs.get(String(req.params.id));
    if (!row) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '任务不存在' } });
    }
    if (!(accessControl
      ? accessControl.canAccessOwner(AccessControl.actorFromRequest(req), row.user_id)
      : (user.role === 'admin' || row.user_id === user.id))) {
      return res.status(403).json({ success: false, data: null, error: { code: 'AUTH003', message: '没有权限' } });
    }
    const wav = row.result_wav_path || resultWavPath(row.id);
    if (!fs.existsSync(wav)) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '音频尚未就绪' } });
    }
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent((row.title || 'music').slice(0, 40))}.wav"`);
    fs.createReadStream(wav).pipe(res);
  });

  router.post('/jobs/:id/cancel', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const opts = accessControl
      ? { access: accessControl, actor: AccessControl.actorFromRequest(req)! }
      : undefined;
    const row = jobs.getOwned(String(req.params.id), user.id, opts)
      || (user.role === 'admin' ? jobs.get(String(req.params.id)) : null);
    if (!row) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '任务不存在' } });
    }
    const updated = jobs.cancel(row.id);
    pumpMusicQueue();
    res.json({ success: true, data: updated ? publicMusicJob(updated) : null, error: null });
  });

  router.delete('/jobs/:id', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const opts = accessControl
      ? { access: accessControl, actor: AccessControl.actorFromRequest(req)! }
      : undefined;
    const row = jobs.getOwned(String(req.params.id), user.id, opts)
      || (user.role === 'admin' ? jobs.get(String(req.params.id)) : null);
    if (!row) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '任务不存在' } });
    }
    if (row.status === 'queued' || row.status === 'running') {
      jobs.cancel(row.id);
    }
    const ok = jobs.remove(row.id);
    pumpMusicQueue();
    res.json({ success: true, data: { id: row.id, deleted: ok }, error: null });
  });

  router.post('/jobs/:id/retry', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const opts = accessControl
      ? { access: accessControl, actor: AccessControl.actorFromRequest(req)! }
      : undefined;
    const row = jobs.getOwned(String(req.params.id), user.id, opts)
      || (user.role === 'admin' ? jobs.get(String(req.params.id)) : null);
    if (!row) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '任务不存在' } });
    }
    try {
      const updated = jobs.retry(row.id);
      pumpMusicQueue();
      res.json({ success: true, data: updated ? publicMusicJob(updated) : null, error: null });
    } catch (e: any) {
      res.status(400).json({
        success: false,
        data: null,
        error: { code: '4000', message: String(e?.message || e) },
      });
    }
  });

  return router;
}
