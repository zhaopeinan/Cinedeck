import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { SvgJobService, jobWorkDir, publicSvgJob } from '../services/svgJobService';
import { pumpSvgQueue } from '../services/svgWorker';
import { checkSvgRemoteHealth } from '../services/svgRemoteClient';
import { decodeUploadFilename } from '../utils/uploadFilename';
import { AccessControl } from '../services/accessControl';

const MAX_BYTES = 40 * 1024 * 1024;

function getUser(req: Request) {
  return (req as any).user as { id: string; username: string; role: string } | undefined;
}

export function createSvgRouter(jobs: SvgJobService, accessControl?: AccessControl): Router {
  const router = Router();

  const storage = multer.diskStorage({
    destination: (req, _file, cb) => {
      const jobId = randomUUID();
      (req as any)._svgJobId = jobId;
      cb(null, jobWorkDir(jobId));
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(decodeUploadFilename(file.originalname)).toLowerCase() || '.png';
      cb(null, `source${ext}`);
    },
  });

  const upload = multer({
    storage,
    limits: { fileSize: MAX_BYTES },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(decodeUploadFilename(file.originalname)).toLowerCase();
      if (!['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif'].includes(ext)) {
        cb(new Error('请上传 PNG/JPEG/WebP 等图片'));
        return;
      }
      cb(null, true);
    },
  });

  router.get('/health', async (_req: Request, res: Response) => {
    const health = await checkSvgRemoteHealth();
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
      data: { jobs: rows.map(publicSvgJob), hasRunning: jobs.hasRunning() },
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
    res.json({ success: true, data: publicSvgJob(row), error: null });
  });

  router.get('/jobs/:id/result.svg', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }
    const row = jobs.get(String(req.params.id));
    if (!row?.result_svg_path || !fs.existsSync(row.result_svg_path)) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '结果不存在' } });
    }
    if (!(accessControl
      ? accessControl.canAccessOwner(AccessControl.actorFromRequest(req), row.user_id)
      : (user.role === 'admin' || row.user_id === user.id))) {
      return res.status(403).json({ success: false, data: null, error: { code: 'AUTH003', message: '没有权限' } });
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="svg-${row.id.slice(0, 8)}.svg"`);
    fs.createReadStream(row.result_svg_path).pipe(res);
  });

  router.post('/jobs', (req: Request, res: Response) => {
    const user = getUser(req);
    if (!user?.id) {
      return res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
    }

    const mode = String(req.body?.mode || '').toLowerCase();
    if (mode === 'text') {
      const prompt = String(req.body?.prompt || '').trim();
      if (!prompt) {
        return res.status(400).json({ success: false, data: null, error: { code: '4000', message: '请填写文字描述' } });
      }
      const id = randomUUID();
      const row = jobs.create({
        id,
        userId: user.id,
        mode: 'text',
        title: prompt.slice(0, 40),
        prompt,
      });
      pumpSvgQueue();
      return res.json({ success: true, data: publicSvgJob(row), error: null });
    }

    // image via multipart
    upload.single('file')(req, res, (err: any) => {
      if (err) {
        return res.status(400).json({
          success: false,
          data: null,
          error: { code: '4000', message: err.message || '上传失败' },
        });
      }
      const file = (req as any).file as Express.Multer.File | undefined;
      const jobId = String((req as any)._svgJobId || '');
      if (!file || !jobId) {
        return res.status(400).json({
          success: false,
          data: null,
          error: { code: '4000', message: '请上传图片文件' },
        });
      }
      const title = decodeUploadFilename(file.originalname || 'image').slice(0, 80);
      const row = jobs.create({
        id: jobId,
        userId: user.id,
        mode: 'image',
        title,
        sourcePath: file.path,
      });
      pumpSvgQueue();
      return res.json({ success: true, data: publicSvgJob(row), error: null });
    });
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
    pumpSvgQueue();
    res.json({ success: true, data: updated ? publicSvgJob(updated) : null, error: null });
  });

  return router;
}
