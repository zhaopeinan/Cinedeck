import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Col, Input, List, Progress, Row, Space, Tabs, Tag,
  Typography, Upload, message,
} from 'antd';
import {
  ArrowLeftOutlined, CloudUploadOutlined, DownloadOutlined, FileImageOutlined,
  ReloadOutlined, StopOutlined,
} from '@ant-design/icons';
import { svgApi } from '../../api';

const { Title, Text, Paragraph } = Typography;
const { Dragger } = Upload;
const { TextArea } = Input;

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
  createdAt: string;
};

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
  const [health, setHealth] = useState<{ ok: boolean; detail?: string; device?: string | null } | null>(null);
  const pollRef = useRef<number | null>(null);

  const active = useMemo(() => jobs.find((j) => j.id === activeId) || null, [jobs, activeId]);

  const loadJobs = useCallback(async () => {
    const res = await svgApi.listJobs();
    const list = (res.data.data?.jobs || []) as SvgJob[];
    setJobs(list);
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
      const res = await svgApi.createImageJob(file);
      const job = res.data.data as SvgJob;
      message.success('已提交图片转 SVG');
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
    message.info('已取消');
    await loadJobs();
  };

  return (
    <div style={{ maxWidth: 1100, margin: '0 auto', padding: '32px 20px 64px' }}>
      <Space style={{ marginBottom: 16 }}>
        <Button icon={<ArrowLeftOutlined />} onClick={() => navigate('/')}>工作台</Button>
        <Button icon={<ReloadOutlined />} onClick={() => { void loadJobs(); void loadHealth(); }}>刷新</Button>
      </Space>

      <Title level={2} style={{ marginBottom: 4 }}>矢量工坊</Title>
      <Paragraph type="secondary" style={{ marginBottom: 20 }}>
        图片或文字转可编辑 SVG（gpu05 GPU6 · Unlimited-SVG）。复杂图通常需要 1–5 分钟。
      </Paragraph>

      {health && !health.ok && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="SVG 推理服务暂不可用"
          description={health.detail || '请确认 gpu05 服务已启动，或本机已建立端口转发：ssh -L 18186:127.0.0.1:18186 gpu05'}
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
                      <Button
                        type="primary"
                        icon={<CloudUploadOutlined />}
                        loading={submitting}
                        disabled={!file || health?.ok === false}
                        onClick={() => void submitImage()}
                        block
                      >
                        开始转换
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
                </div>
                {(active.status === 'queued' || active.status === 'running') && (
                  <Progress percent={Math.round(active.progress || 0)} status="active" />
                )}
                {active.message && <Text type="secondary">{active.message}</Text>}
                {active.error && <Alert type="error" message={active.error} />}
                {active.hasResult && (
                  <>
                    <div style={{
                      border: '1px solid #e5e5e5',
                      borderRadius: 8,
                      padding: 12,
                      background: '#fafafa',
                      maxHeight: 420,
                      overflow: 'auto',
                    }}
                    >
                      <img
                        src={svgApi.resultUrl(active.id)}
                        alt="svg preview"
                        style={{ width: '100%', height: 'auto', display: 'block' }}
                      />
                    </div>
                    <Button
                      icon={<DownloadOutlined />}
                      href={svgApi.resultUrl(active.id)}
                      target="_blank"
                      block
                    >
                      下载 SVG
                    </Button>
                  </>
                )}
                {(active.status === 'queued' || active.status === 'running') && (
                  <Button danger icon={<StopOutlined />} onClick={() => void cancelJob(active.id)}>
                    取消任务
                  </Button>
                )}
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
                  <a key="dl" href={svgApi.resultUrl(item.id)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>下载</a>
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
              ].filter(Boolean) as any}
            >
              <List.Item.Meta
                title={(
                  <Space>
                    <Tag color={STATUS[item.status]?.color}>{STATUS[item.status]?.text || item.status}</Tag>
                    <span>{item.mode === 'text' ? '文字' : '图片'} · {item.title}</span>
                  </Space>
                )}
                description={item.message || item.error || item.createdAt}
              />
            </List.Item>
          )}
        />
      </Card>
    </div>
  );
};

export default SvgStudioPage;
