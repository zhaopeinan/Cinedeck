import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Checkbox, Col, Input, List, Popconfirm, Progress, Row, Space, Tabs, Tag,
  Typography, Upload, message,
} from 'antd';
import {
  ArrowLeftOutlined, CloudUploadOutlined, DeleteOutlined, DownloadOutlined, FileImageOutlined,
  RedoOutlined, ReloadOutlined, StopOutlined,
} from '@ant-design/icons';
import { svgApi } from '../../api';

const { Title, Text, Paragraph } = Typography;
const { Dragger } = Upload;
const { TextArea } = Input;

type SvgVersion = {
  version: number;
  createdAt?: string | null;
  isLatest?: boolean;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
};

type SvgJob = {
  id: string;
  mode: 'image' | 'text';
  title: string;
  prompt?: string | null;
  status: string;
  progress: number;
  message?: string | null;
  error?: string | null;
  hasResult?: boolean;
  hasPreview?: boolean;
  previewUpdatedAt?: string | null;
  previewStage?: 'none' | 'defs_only' | 'drawing';
  versionCount?: number;
  versions?: SvgVersion[];
  canRetry?: boolean;
  attemptCount?: number;
  complex?: boolean;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
};

function formatDateTime(iso?: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}小时${m}分${s}秒`;
  if (m > 0) return `${m}分${s}秒`;
  return `${s}秒`;
}

const STATUS: Record<string, { text: string; color: string }> = {
  queued: { text: '排队中', color: 'default' },
  running: { text: '生成中', color: 'processing' },
  completed: { text: '已完成', color: 'success' },
  failed: { text: '失败', color: 'error' },
  cancelled: { text: '已取消', color: 'warning' },
};

const SvgStudioPage: React.FC = () => {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [tab, setTab] = useState<'image' | 'text'>('image');
  const [file, setFile] = useState<File | null>(null);
  const [prompt, setPrompt] = useState('');
  const [jobs, setJobs] = useState<SvgJob[]>([]);
  const [activeId, setActiveId] = useState<string | null>(params.get('job'));
  const [submitting, setSubmitting] = useState(false);
  const [complexMode, setComplexMode] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [previewVersion, setPreviewVersion] = useState<number | null>(null);
  const [health, setHealth] = useState<{ ok: boolean; detail?: string; device?: string | null } | null>(null);
  const pollRef = useRef<number | null>(null);

  const active = useMemo(() => jobs.find((j) => j.id === activeId) || null, [jobs, activeId]);

  const activeVersions = active?.versions || [];
  const latestVersion = activeVersions.length
    ? activeVersions[activeVersions.length - 1].version
    : null;
  const shownVersion = previewVersion
    ?? latestVersion
    ?? null;

  const loadJobs = useCallback(async () => {
    const res = await svgApi.listJobs();
    const list = (res.data.data?.jobs || []) as SvgJob[];
    setJobs(list);
    setActiveId((cur) => (cur && !list.some((j) => j.id === cur) ? null : cur));
    return list;
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      const res = await svgApi.health();
      setHealth(res.data.data || { ok: false });
    } catch {
      setHealth({ ok: false, detail: '无法探测 SVG 服务' });
    }
  }, []);

  useEffect(() => {
    document.title = 'Cinedeck · 矢量工坊';
    void loadJobs();
    void loadHealth();
  }, [loadJobs, loadHealth]);

  useEffect(() => {
    setPreviewVersion(null);
  }, [activeId]);

  useEffect(() => {
    const needPoll = jobs.some((j) => j.status === 'queued' || j.status === 'running');
    if (!needPoll) {
      if (pollRef.current) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
      return;
    }
    if (pollRef.current) return;
    pollRef.current = window.setInterval(() => {
      void loadJobs();
    }, 2500);
    return () => {
      if (pollRef.current) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [jobs, loadJobs]);

  const submitImage = async () => {
    if (!file) {
      message.warning('请先选择图片');
      return;
    }
    setSubmitting(true);
    try {
      const res = await svgApi.createImageJob(file, { complex: complexMode });
      const job = res.data.data as SvgJob;
      message.success(complexMode ? '已提交复杂图转换（四宫格）' : '已提交图片转 SVG');
      setActiveId(job.id);
      setFile(null);
      await loadJobs();
    } finally {
      setSubmitting(false);
    }
  };

  const submitText = async () => {
    if (!prompt.trim()) {
      message.warning('请填写文字描述');
      return;
    }
    setSubmitting(true);
    try {
      const res = await svgApi.createTextJob(prompt.trim());
      const job = res.data.data as SvgJob;
      message.success('已提交文字转 SVG');
      setActiveId(job.id);
      await loadJobs();
    } finally {
      setSubmitting(false);
    }
  };

  const cancelJob = async (id: string) => {
    await svgApi.cancel(id);
    message.info('已取消，正在释放 GPU…');
    await loadJobs();
    void loadHealth();
  };

  const deleteJob = async (id: string) => {
    setDeletingId(id);
    try {
      await svgApi.remove(id);
      message.success('已删除任务及文件');
      if (activeId === id) setActiveId(null);
      setJobs((prev) => prev.filter((j) => j.id !== id));
      await loadJobs();
    } catch (e: any) {
      message.error(e?.response?.data?.error?.message || e?.message || '删除失败');
    } finally {
      setDeletingId(null);
    }
  };

  const retryJob = async (job: SvgJob) => {
    setRetryingId(job.id);
    try {
      const res = await svgApi.retry(job.id);
      const updated = res.data.data as SvgJob | undefined;
      message.success(
        job.status === 'completed'
          ? '已重新排队生成，完成后会新增一个版本'
          : '已重新排队',
      );
      setActiveId(job.id);
      setPreviewVersion(null);
      if (updated) {
        setJobs((prev) => {
          const rest = prev.filter((j) => j.id !== job.id);
          return [updated, ...rest];
        });
      }
      await loadJobs();
    } catch (e: any) {
      message.error(e?.response?.data?.error?.message || e?.message || '重试失败');
    } finally {
      setRetryingId(null);
    }
  };

  const retryLabel = (job: SvgJob) => {
    if (job.status === 'completed') return '重新生成';
    if (job.status === 'cancelled') return '重新排队';
    return '重试';
  };

  return (
    <div style={{ maxWidth: 1100, margin: '0 auto', padding: '32px 20px 64px' }}>
      <Space style={{ marginBottom: 16 }}>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/')}>工作台</Button>
        <Button icon={<ReloadOutlined />} onClick={() => { void loadJobs(); void loadHealth(); }}>刷新</Button>
      </Space>

      <Title level={2} style={{ marginBottom: 4 }}>矢量工坊</Title>
      <Paragraph type="secondary" style={{ marginBottom: 20 }}>
        图片或文字转可编辑 SVG（gpu05 多卡 · Unlimited-SVG）。可勾选「复杂图」做四宫格分块生成再合成；失败可重试，成功也可重新生成并保留多版本。
      </Paragraph>

      {health && !health.ok && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="SVG 推理服务暂不可用"
          description={health.detail || '请确认 gpu05 服务已启动，或本机已建立端口转发'}
        />
      )}
      {health?.ok && (
        <Alert
          type="success"
          showIcon
          style={{ marginBottom: 16 }}
          message={`服务可用${health.device ? ` · ${health.device}` : ''}`}
        />
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} md={12}>
          <Card title="新建任务">
            <Tabs
              activeKey={tab}
              onChange={(k) => setTab(k as 'image' | 'text')}
              items={[
                {
                  key: 'image',
                  label: '图片转 SVG',
                  children: (
                    <Space direction="vertical" style={{ width: '100%' }} size="middle">
                      <Dragger
                        accept=".png,.jpg,.jpeg,.webp,.bmp,.gif"
                        maxCount={1}
                        beforeUpload={(f) => {
                          setFile(f);
                          return false;
                        }}
                        onRemove={() => setFile(null)}
                        fileList={file ? [{ uid: '-1', name: file.name, status: 'done' } as any] : []}
                      >
                        <p className="ant-upload-drag-icon"><FileImageOutlined /></p>
                        <p className="ant-upload-text">拖拽或点击上传示意图 / 架构图</p>
                      </Dragger>
                      <Checkbox
                        checked={complexMode}
                        onChange={(e) => setComplexMode(e.target.checked)}
                      >
                        复杂图模式（切成 4 块分别生成再合成，更慢但更稳）
                      </Checkbox>
                      {complexMode && (
                        <Alert
                          type="info"
                          showIcon
                          message="复杂图会做 2×2 重叠切分，接缝处可能略有不齐；适合大图 / 长图。"
                        />
                      )}
                      <Button
                        type="primary"
                        icon={<CloudUploadOutlined />}
                        loading={submitting}
                        disabled={!file || health?.ok === false}
                        onClick={() => void submitImage()}
                        block
                      >
                        {complexMode ? '开始复杂图转换' : '开始转换'}
                      </Button>
                    </Space>
                  ),
                },
                {
                  key: 'text',
                  label: '文字转 SVG',
                  children: (
                    <Space direction="vertical" style={{ width: '100%' }} size="middle">
                      <TextArea
                        rows={8}
                        value={prompt}
                        onChange={(e) => setPrompt(e.target.value)}
                        placeholder={'例如：\n标题：多视图三维重建流程\n- 输入多相机图像\n- DINO 特征与相机 token\n- Global / Frame Attention\n- 输出相机、深度、点图、轨迹'}
                      />
                      <Button
                        type="primary"
                        loading={submitting}
                        disabled={!prompt.trim() || health?.ok === false}
                        onClick={() => void submitText()}
                        block
                      >
                        排版并转 SVG
                      </Button>
                      <Text type="secondary">文字会先排成信息图，再交给同一模型矢量化。</Text>
                    </Space>
                  ),
                },
              ]}
            />
          </Card>
        </Col>

        <Col xs={24} md={12}>
          <Card title="当前结果">
            {!active && <Text type="secondary">选择左侧任务或新建一个。</Text>}
            {active && (
              <Space direction="vertical" style={{ width: '100%' }} size="middle">
                <div>
                  <Tag color={STATUS[active.status]?.color}>{STATUS[active.status]?.text || active.status}</Tag>
                  <Text strong style={{ marginLeft: 8 }}>{active.title}</Text>
                  {active.complex ? <Tag color="purple" style={{ marginLeft: 8 }}>复杂图</Tag> : null}
                  {!!active.versionCount && (
                    <Tag style={{ marginLeft: 8 }}>{active.versionCount} 个版本</Tag>
                  )}
                </div>
                {(active.status === 'queued' || active.status === 'running') && (
                  <Progress percent={Math.round(active.progress || 0)} status="active" />
                )}
                {active.message && <Text type="secondary">{active.message}</Text>}
                <div style={{
                  fontSize: 13,
                  lineHeight: 1.7,
                  color: 'rgba(0,0,0,0.65)',
                  background: '#fafafa',
                  border: '1px solid #f0f0f0',
                  borderRadius: 8,
                  padding: '8px 12px',
                }}
                >
                  <div>开始：{formatDateTime(active.startedAt)}</div>
                  <div>结束：{formatDateTime(active.finishedAt)}</div>
                  <div>
                    耗时：{formatDuration(active.durationMs)}
                    {active.status === 'running' ? '（进行中）' : ''}
                  </div>
                </div>
                {active.error && <Alert type="error" message={active.error} />}

                {active.status === 'running' && active.hasPreview && (
                  <>
                    <Alert
                      type="info"
                      showIcon
                      message={
                        active.previewStage === 'defs_only'
                          ? '中间预览：还在生成图形定义（defs），主画面尚未画出，所以看起来像空白'
                          : '中间预览（生成中，结构可能不完整）'
                      }
                      description={active.previewUpdatedAt ? `更新于 ${formatDateTime(active.previewUpdatedAt)}` : undefined}
                    />
                    <div style={{
                      border: '1px dashed #91caff',
                      borderRadius: 8,
                      padding: 12,
                      background: '#f0f7ff',
                      height: 360,
                      overflow: 'hidden',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                    >
                      <img
                        key={`preview-${active.id}-${active.previewUpdatedAt || ''}`}
                        src={svgApi.previewUrl(active.id, active.previewUpdatedAt || Date.now())}
                        alt="svg preview in progress"
                        style={{
                          maxWidth: '100%',
                          maxHeight: '100%',
                          width: 'auto',
                          height: 'auto',
                          objectFit: 'contain',
                          display: 'block',
                          background: '#fff',
                        }}
                      />
                    </div>
                  </>
                )}

                {active.hasResult && shownVersion != null && (
                  <>
                    <div style={{
                      border: '1px solid #e5e5e5',
                      borderRadius: 8,
                      padding: 12,
                      background: '#fafafa',
                      height: 360,
                      overflow: 'hidden',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                    >
                      <img
                        key={`${active.id}-v${shownVersion}`}
                        src={svgApi.versionUrl(active.id, shownVersion)}
                        alt={`svg v${shownVersion}`}
                        style={{
                          maxWidth: '100%',
                          maxHeight: '100%',
                          width: 'auto',
                          height: 'auto',
                          objectFit: 'contain',
                          display: 'block',
                        }}
                      />
                    </div>
                    <Space wrap>
                      <Button
                        icon={<DownloadOutlined />}
                        href={svgApi.versionUrl(active.id, shownVersion)}
                        target="_blank"
                      >
                        下载 v{shownVersion}
                      </Button>
                      {latestVersion != null && shownVersion !== latestVersion && (
                        <Button
                          href={svgApi.resultUrl(active.id)}
                          target="_blank"
                          icon={<DownloadOutlined />}
                        >
                          下载最新
                        </Button>
                      )}
                    </Space>
                  </>
                )}

                {activeVersions.length > 0 && (
                  <div>
                    <Text type="secondary" style={{ display: 'block', marginBottom: 8 }}>
                      {activeVersions.length > 1 ? '历史版本' : '版本记录'}
                    </Text>
                    <Space direction="vertical" style={{ width: '100%' }} size="small">
                      {[...activeVersions].reverse().map((v) => (
                        <div
                          key={v.version}
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 8,
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '6px 0',
                            borderBottom: '1px solid #f0f0f0',
                          }}
                        >
                          <Space wrap>
                            <Button
                              size="small"
                              type={shownVersion === v.version ? 'primary' : 'default'}
                              onClick={() => setPreviewVersion(v.version)}
                            >
                              v{v.version}{v.isLatest ? ' · 最新' : ''}
                            </Button>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {formatDateTime(v.startedAt)} → {formatDateTime(v.finishedAt)}
                              {' · '}
                              {formatDuration(v.durationMs)}
                            </Text>
                          </Space>
                          <a
                            href={svgApi.versionUrl(active.id, v.version)}
                            target="_blank"
                            rel="noreferrer"
                          >
                            下载
                          </a>
                        </div>
                      ))}
                    </Space>
                  </div>
                )}

                {(active.status === 'queued' || active.status === 'running') && (
                  <Button danger icon={<StopOutlined />} onClick={() => void cancelJob(active.id)}>
                    取消任务
                  </Button>
                )}

                {active.canRetry && (
                  <Button
                    type={active.status === 'failed' ? 'primary' : 'default'}
                    danger={active.status === 'failed'}
                    icon={<RedoOutlined />}
                    loading={retryingId === active.id}
                    disabled={health?.ok === false}
                    onClick={() => void retryJob(active)}
                    block
                  >
                    {retryLabel(active)}
                    {active.status === 'completed' ? '（保留旧版本）' : ''}
                  </Button>
                )}

                <Popconfirm
                  title="删除此任务？"
                  description="将同时删除源文件、中间预览与全部版本结果，且不可恢复。"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void deleteJob(active.id)}
                >
                  <Button
                    danger
                    icon={<DeleteOutlined />}
                    loading={deletingId === active.id}
                    block
                  >
                    删除任务
                  </Button>
                </Popconfirm>
              </Space>
            )}
          </Card>
        </Col>
      </Row>

      <Card title="历史任务" style={{ marginTop: 16 }}>
        <List
          dataSource={jobs}
          locale={{ emptyText: '暂无任务' }}
          renderItem={(item) => (
            <List.Item
              style={{ cursor: 'pointer', background: item.id === activeId ? '#f5f5f5' : undefined }}
              onClick={() => setActiveId(item.id)}
              actions={[
                item.hasResult ? (
                  <a
                    key="dl"
                    href={svgApi.resultUrl(item.id)}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                  >
                    下载{item.versionCount && item.versionCount > 1 ? `最新(v${item.versionCount})` : ''}
                  </a>
                ) : null,
                item.canRetry ? (
                  <Button
                    key="retry"
                    type="link"
                    size="small"
                    icon={<RedoOutlined />}
                    loading={retryingId === item.id}
                    disabled={health?.ok === false}
                    onClick={(e) => { e.stopPropagation(); void retryJob(item); }}
                  >
                    {retryLabel(item)}
                  </Button>
                ) : null,
                (item.status === 'queued' || item.status === 'running') ? (
                  <Button
                    key="cancel"
                    type="link"
                    danger
                    size="small"
                    onClick={(e) => { e.stopPropagation(); void cancelJob(item.id); }}
                  >
                    取消
                  </Button>
                ) : null,
                <Popconfirm
                  key="delete"
                  title="删除此任务及全部文件？"
                  okText="删除"
                  cancelText="取消"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void deleteJob(item.id)}
                >
                  <Button
                    type="link"
                    danger
                    size="small"
                    icon={<DeleteOutlined />}
                    loading={deletingId === item.id}
                    onClick={(e) => e.stopPropagation()}
                  >
                    删除
                  </Button>
                </Popconfirm>,
              ].filter(Boolean) as any}
            >
              <List.Item.Meta
                title={(
                  <Space>
                    <Tag color={STATUS[item.status]?.color}>{STATUS[item.status]?.text || item.status}</Tag>
                    <span>{item.mode === 'text' ? '文字' : '图片'} · {item.title}</span>
                    {item.complex ? <Tag color="purple">复杂图</Tag> : null}
                    {!!item.versionCount && <Tag>{item.versionCount} 版</Tag>}
                  </Space>
                )}
                description={(
                  <span>
                    {item.message || item.error || ''}
                    {(item.startedAt || item.durationMs != null) && (
                      <span style={{ display: 'block', marginTop: 2, color: 'rgba(0,0,0,0.45)' }}>
                        {item.startedAt ? `开始 ${formatDateTime(item.startedAt)}` : ''}
                        {item.finishedAt ? ` · 结束 ${formatDateTime(item.finishedAt)}` : ''}
                        {item.durationMs != null ? ` · 耗时 ${formatDuration(item.durationMs)}` : ''}
                        {item.status === 'running' ? '（进行中）' : ''}
                      </span>
                    )}
                    {!item.startedAt && !item.message && !item.error ? item.createdAt : null}
                  </span>
                )}
              />
            </List.Item>
          )}
        />
      </Card>
    </div>
  );
};

export default SvgStudioPage;
