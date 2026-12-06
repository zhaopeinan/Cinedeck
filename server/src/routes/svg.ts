import { Router, Request, Response } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { SvgJobService, jobWorkDir, publicSvgJob, listSvgVersions, previewPath } from '../services/svgJobService';
import { abortAndReleaseSvgJob, pumpSvgQueue } from '../services/svgWorker';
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

  function assertJobAccess(req: Request, res: Response, row: ReturnType<SvgJobService['get']>) {
    const user = getUser(req);
    if (!user?.id) {
      res.status(401).json({ success: false, data: null, error: { code: 'AUTH001', message: '未登录' } });
      return false;
    }
    if (!row) {
      res.status(404).json({ success: false, data: null, error: { code: '4040', message: '任务不存在' } });
      return false;
    }
    if (!(accessControl
      ? accessControl.canAccessOwner(AccessControl.actorFromRequest(req), row.user_id)
      : (user.role === 'admin' || row.user_id === user.id))) {
      res.status(403).json({ success: false, data: null, error: { code: 'AUTH003', message: '没有权限' } });
      return false;
    }
    return true;
  }

  router.get('/jobs/:id/result.svg', (req: Request, res: Response) => {
    const row = jobs.get(String(req.params.id));
    if (!assertJobAccess(req, res, row)) return;
    const versions = listSvgVersions(row!);
    const file = versions.length
      ? versions[versions.length - 1].path
      : row!.result_svg_path;
    if (!file || !fs.existsSync(file)) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '结果不存在' } });
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Content-Disposition', `inline; filename="svg-${row!.id.slice(0, 8)}.svg"`);
    fs.createReadStream(file).pipe(res);
  });

  router.get('/jobs/:id/preview.svg', (req: Request, res: Response) => {
    const row = jobs.get(String(req.params.id));
    if (!assertJobAccess(req, res, row)) return;
    const file = previewPath(row!.id);
    if (!fs.existsSync(file)) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '尚无中间预览' } });
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', `inline; filename="svg-${row!.id.slice(0, 8)}-preview.svg"`);
    fs.createReadStream(file).pipe(res);
  });

  router.get('/jobs/:id/versions/:ver.svg', (req: Request, res: Response) => {
    const row = jobs.get(String(req.params.id));
    if (!assertJobAccess(req, res, row)) return;
    const ver = Number(req.params.ver);
    if (!Number.isFinite(ver) || ver < 1) {
      return res.status(400).json({ success: false, data: null, error: { code: '4000', message: '版本号无效' } });
    }
    const hit = listSvgVersions(row!).find((v) => v.version === ver);
    if (!hit || !fs.existsSync(hit.path)) {
      return res.status(404).json({ success: false, data: null, error: { code: '4040', message: '该版本不存在' } });
    }
    res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="svg-${row!.id.slice(0, 8)}-v${String(ver).padStart(3, '0')}.svg"`,
    );
    fs.createReadStream(hit.path).pipe(res);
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
      const complexRaw = String((req.body as any)?.complex ?? '').toLowerCase();
      const complex = complexRaw === '1' || complexRaw === 'true' || complexRaw === 'yes';
      const row = jobs.create({
        id: jobId,
        userId: user.id,
        mode: 'image',
        title,
        sourcePath: file.path,
        complex,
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
    abortAndReleaseSvgJob(row.id);
    const updated = jobs.cancel(row.id);
    pumpSvgQueue();
    res.json({ success: true, data: updated ? publicSvgJob(updated) : null, error: null });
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
    abortAndReleaseSvgJob(row.id);
    // Mark cancelled first so in-flight worker won't write a new version after delete
    if (row.status === 'queued' || row.status === 'running') {
      jobs.cancel(row.id);
    }
    const ok = jobs.remove(row.id);
    pumpSvgQueue();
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
      pumpSvgQueue();
      res.json({ success: true, data: updated ? publicSvgJob(updated) : null, error: null });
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
