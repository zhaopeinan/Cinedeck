import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Alert, Button, Card, Col, Form, Input, InputNumber, List, Popconfirm, Progress, Row, Space, Tag,
  Typography, message,
} from 'antd';
import {
  CloudDownloadOutlined, CustomerServiceOutlined, DeleteOutlined, PlusOutlined,
  ReloadOutlined, StopOutlined,
} from '@ant-design/icons';
import { musicApi } from '../../api';

const { Title, Text, Paragraph } = Typography;
const { TextArea } = Input;

type MusicJob = {
  id: string;
  title: string;
  prompt: string;
  lyrics?: string | null;
  durationSec: number;
  bpm?: number | null;
  key?: string | null;
  seed?: number | null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  progress: number;
  message?: string | null;
  error?: string | null;
  hasResult?: boolean;
  canRetry?: boolean;
  attemptCount?: number;
  createdAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
};

const STATUS: Record<string, { text: string; color: string }> = {
  queued: { text: '排队中', color: 'default' },
  running: { text: '生成中', color: 'processing' },
  completed: { text: '已完成', color: 'success' },
  failed: { text: '失败', color: 'error' },
  cancelled: { text: '已取消', color: 'warning' },
};

function formatDuration(ms?: number | null) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${r}s`;
}

const MusicStudioPage: React.FC = () => {
  const [params] = useSearchParams();
  const [jobs, setJobs] = useState<MusicJob[]>([]);
  const [activeId, setActiveId] = useState<string | null>(params.get('job'));
  const [health, setHealth] = useState<any>(null);
  const [submitting, setSubmitting] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [form] = Form.useForm();
  const pollRef = useRef<number | null>(null);

  const active = useMemo(() => jobs.find((j) => j.id === activeId) || null, [jobs, activeId]);

  const loadJobs = useCallback(async () => {
    const res = await musicApi.listJobs();
    const list = (res.data.data?.jobs || []) as MusicJob[];
    setJobs(list);
    setActiveId((cur) => (cur && !list.some((j) => j.id === cur) ? null : cur));
    return list;
  }, []);

  const loadHealth = useCallback(async () => {
    try {
      const res = await musicApi.health();
      setHealth(res.data.data || { ok: false });
    } catch {
      setHealth({ ok: false, detail: '无法探测音乐服务' });
    }
  }, []);

  useEffect(() => {
    document.title = 'Cinedeck · 造乐师';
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
      void loadHealth();
    }, 2500);
    return () => {
      if (pollRef.current) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [jobs, loadJobs, loadHealth]);

  const submit = async (values?: any) => {
    if (!values) {
      try {
        values = await form.validateFields();
      } catch (e: any) {
        if (e?.errorFields?.length) return;
        message.error(e?.message || '表单校验失败');
        return;
      }
    }
    setSubmitting(true);
    try {
      const sampleCount = Math.max(1, Math.min(10, Number(values.sampleCount) || 1));
      const durationSec = Number(values.durationSec);
      if (!Number.isFinite(durationSec) || durationSec < 5 || durationSec > 3000) {
        message.error('时长需在 5–3000 秒');
        return;
      }
      const res = await musicApi.createJob({
        prompt: values.prompt,
        title: values.title || undefined,
        lyrics: values.lyrics || undefined,
        durationSec,
        bpm: values.bpm != null && values.bpm !== '' ? Number(values.bpm) : undefined,
        key: values.key || undefined,
        seed: values.seed != null && values.seed !== '' ? Number(values.seed) : undefined,
        sampleCount,
      });
      const data = res.data.data;
      const jobsCreated: MusicJob[] = Array.isArray(data?.jobs)
        ? data.jobs
        : (data ? [data as MusicJob] : []);
      const first = jobsCreated[0];
      message.success(
        sampleCount > 1
          ? `已加入造乐队列（${jobsCreated.length} 个样本）`
          : '已加入造乐队列',
      );
      if (first?.id) setActiveId(first.id);
      form.resetFields(['prompt', 'lyrics', 'title']);
      await loadJobs();
    } catch (e: any) {
      if (e?.errorFields?.length) return;
      message.error(e?.response?.data?.error?.message || e?.message || '提交失败');
    } finally {
      setSubmitting(false);
    }
  };

  const cancelJob = async (id: string) => {
    await musicApi.cancel(id);
    message.info('已取消');
    await loadJobs();
  };

  const deleteJob = async (id: string) => {
    setDeletingId(id);
    try {
      await musicApi.remove(id);
      message.success('已删除');
      if (activeId === id) setActiveId(null);
      await loadJobs();
    } catch (e: any) {
      message.error(e?.response?.data?.error?.message || e?.message || '删除失败');
    } finally {
      setDeletingId(null);
    }
  };

  const retryJob = async (job: MusicJob) => {
    setRetryingId(job.id);
    try {
      const res = await musicApi.retry(job.id);
      const updated = res.data.data as MusicJob;
      message.success('已重新排队');
      setActiveId(updated.id);
      await loadJobs();
    } catch (e: any) {
      message.error(e?.response?.data?.error?.message || e?.message || '重试失败');
    } finally {
      setRetryingId(null);
    }
  };

  return (
    <div style={{ maxWidth: 1200, margin: '0 auto', padding: '24px 16px 48px' }}>
      <Title level={2} style={{ marginBottom: 4 }}>造乐师</Title>
      <Paragraph type="secondary" style={{ marginBottom: 16 }}>
        用文字描述生成乐曲（Ace-Step · gpu05）。同一提示词可一次生成多个样本排队试听，选中喜欢的再下载 WAV（48 kHz 立体声）。
      </Paragraph>

      {health && (
        <Alert
          style={{ marginBottom: 16 }}
          type={health.ok ? (health.busy ? 'warning' : 'success') : 'error'}
          showIcon
          message={
            health.ok
              ? (health.busy
                ? `音乐服务就绪 · 忙碌中${health.current ? `（当前 ${String(health.current).slice(0, 8)}…）` : ''} · 队列 ${health.queued?.length || 0}`
                : '音乐服务就绪 · 空闲')
              : `音乐服务不可用：${health.detail || 'unknown'}`
          }
        />
      )}

      <Row gutter={[16, 16]}>
        <Col xs={24} md={10}>
          <Card title="新建曲目">
            <Form
              form={form}
              layout="vertical"
              initialValues={{ durationSec: 30, sampleCount: 1 }}
              onFinish={(vals) => void submit(vals)}
            >
              <Form.Item name="title" label="标题（可选）">
                <Input placeholder="不填则用描述前几字" maxLength={80} />
              </Form.Item>
              <Form.Item
                name="prompt"
                label="音乐描述"
                rules={[{ required: true, message: '请填写描述' }]}
              >
                <TextArea
                  rows={4}
                  placeholder="例如：Warm jazz piano trio, late night bar, soft brushes"
                  maxLength={2000}
                  showCount
                />
              </Form.Item>
              <Form.Item name="lyrics" label="歌词（可选）">
                <TextArea rows={3} placeholder="有词歌曲可填；纯音乐可留空" maxLength={4000} />
              </Form.Item>
              {/* 不要用 Space 包 Form.Item：部分 antd 版本会打乱字段注册，导致 UI 有值但提交为空 */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0 16px' }}>
                <Form.Item
                  name="durationSec"
                  label="时长（秒）"
                  tooltip="5–3000 秒；超出范围会被拒绝，不会悄悄改成 30"
                  rules={[
                    { required: true, message: '请填写时长' },
                    {
                      validator: async (_, value) => {
                        const n = Number(value);
                        if (!Number.isFinite(n) || n < 5 || n > 3000) {
                          throw new Error('时长需在 5–3000 秒');
                        }
                      },
                    },
                  ]}
                  style={{ marginBottom: 12 }}
                >
                  <InputNumber min={5} max={3000} step={5} style={{ width: 120 }} />
                </Form.Item>
                <Form.Item
                  name="sampleCount"
                  label="样本数"
                  tooltip="同一提示词生成多个不同 seed 的样本，排队后逐个试听再挑选"
                  style={{ marginBottom: 12 }}
                >
                  <InputNumber min={1} max={10} style={{ width: 100 }} />
                </Form.Item>
                <Form.Item name="bpm" label="BPM" style={{ marginBottom: 12 }}>
                  <InputNumber min={40} max={240} placeholder="可选" style={{ width: 100 }} />
                </Form.Item>
                <Form.Item name="key" label="调式" style={{ marginBottom: 12 }}>
                  <Input placeholder="如 C major" style={{ width: 120 }} />
                </Form.Item>
                <Form.Item
                  name="seed"
                  label="Seed"
                  tooltip="可选；填了则样本用 seed、seed+1…；不填且多样本时自动分配不同 seed"
                  style={{ marginBottom: 12 }}
                >
                  <InputNumber placeholder="可选" style={{ width: 120 }} />
                </Form.Item>
              </div>
              <Form.Item shouldUpdate={(prev, next) => prev.sampleCount !== next.sampleCount} noStyle>
                {() => {
                  const n = Math.max(1, Math.min(10, Number(form.getFieldValue('sampleCount')) || 1));
                  return (
                    <Button
                      type="primary"
                      icon={<PlusOutlined />}
                      htmlType="submit"
                      loading={submitting}
                      disabled={health?.ok === false}
                      block
                    >
                      {n > 1 ? `加入队列（${n} 个样本）` : '加入队列生成'}
                    </Button>
                  );
                }}
              </Form.Item>
            </Form>
          </Card>
        </Col>

        <Col xs={24} md={14}>
          <Card
            title="当前结果"
            extra={(
              <Button
                icon={<ReloadOutlined />}
                onClick={() => { void loadJobs(); void loadHealth(); }}
              >
                刷新
              </Button>
            )}
          >
            {!active && <Text type="secondary">选择右侧任务或新建一个。</Text>}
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
                <div style={{
                  fontSize: 13, lineHeight: 1.7, color: 'rgba(0,0,0,0.65)',
                  background: '#fafafa', border: '1px solid #f0f0f0', borderRadius: 8, padding: '8px 12px',
                }}
                >
                  <div>描述：{active.prompt}</div>
                  <div>时长：{active.durationSec}s
                    {active.bpm != null ? ` · BPM ${active.bpm}` : ''}
                    {active.key ? ` · ${active.key}` : ''}
                    {active.seed != null ? ` · seed ${active.seed}` : ''}
                  </div>
                  <div>耗时：{formatDuration(active.durationMs)}{active.status === 'running' ? '（进行中）' : ''}</div>
                </div>

                {active.hasResult && (
                  <>
                    <audio controls src={musicApi.resultUrl(active.id)} style={{ width: '100%' }} />
                    <Button
                      type="primary"
                      icon={<CloudDownloadOutlined />}
                      href={musicApi.resultUrl(active.id)}
                      target="_blank"
                    >
                      下载 WAV
                    </Button>
                  </>
                )}

                <Space wrap>
                  {(active.status === 'queued' || active.status === 'running') && (
                    <Button danger icon={<StopOutlined />} onClick={() => void cancelJob(active.id)}>
                      取消
                    </Button>
                  )}
                  {active.canRetry && (
                    <Button
                      loading={retryingId === active.id}
                      onClick={() => void retryJob(active)}
                    >
                      {active.status === 'completed' ? '重新生成' : '重试'}
                    </Button>
                  )}
                  <Popconfirm title="删除任务及音频文件？" onConfirm={() => void deleteJob(active.id)}>
                    <Button danger loading={deletingId === active.id} icon={<DeleteOutlined />}>
                      删除
                    </Button>
                  </Popconfirm>
                </Space>
              </Space>
            )}
          </Card>

          <Card title="任务队列" style={{ marginTop: 16 }}>
            <List
              dataSource={jobs}
              locale={{ emptyText: '暂无任务' }}
              renderItem={(item) => (
                <List.Item
                  style={{ cursor: 'pointer', background: item.id === activeId ? '#f5f5f5' : undefined }}
                  onClick={() => setActiveId(item.id)}
                  actions={[
                    item.hasResult ? (
                      <a key="dl" href={musicApi.resultUrl(item.id)} onClick={(e) => e.stopPropagation()}>下载</a>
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
                  ].filter(Boolean)}
                >
                  <List.Item.Meta
                    avatar={<CustomerServiceOutlined style={{ fontSize: 20, color: '#c41d7f' }} />}
                    title={(
                      <Space size={8} wrap>
                        <Tag color={STATUS[item.status]?.color}>{STATUS[item.status]?.text}</Tag>
                        <span>{item.title}</span>
                      </Space>
                    )}
                    description={item.message || item.prompt}
                  />
                </List.Item>
              )}
            />
          </Card>
        </Col>
      </Row>
    </div>
  );
};

export default MusicStudioPage;
