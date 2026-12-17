import axios from 'axios';
import type { ApiResponse } from '../types';
import { toCamelCase, toSnakeCase } from '../utils/transform';
import { message } from 'antd';

const TOKEN_KEY = 'ppt_audio_token';

/** 给媒体 URL 附加 token（用于 img/audio/video 标签，这些标签无法设置 Authorization header） */
export function withToken(url: string): string {
  const token = localStorage.getItem(TOKEN_KEY);
  if (!token) return url;
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}`;
}

const apiClient = axios.create({
  baseURL: '/api/v1',
  timeout: 30000,
});

// 请求拦截器 - 注入 Authorization 头 + POST/PUT 数据自动转 snake_case
apiClient.interceptors.request.use((config) => {
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  if (config.data && !(config.data instanceof FormData) && (config.method === 'post' || config.method === 'put')) {
    config.data = toSnakeCase(config.data);
  }
  return config;
});

// 响应拦截器 - 响应数据自动转 camelCase + 401 跳转登录
apiClient.interceptors.response.use(
  (response) => {
    if (response.data && response.data.data) {
      response.data.data = toCamelCase(response.data.data);
    }
    return response;
  },
  (error) => {
    console.error('API Error:', error);
    if (!error.response) {
      message.error('网络异常，请检查网络连接');
    } else if (error.response.status === 401) {
      // 登录过期，清除 token 并跳转登录页
      localStorage.removeItem(TOKEN_KEY);
      if (!window.location.pathname.startsWith('/login')) {
        message.warning('登录已过期，请重新登录');
        window.location.href = '/login';
      }
    } else if (error.response.status === 403) {
      message.error('没有权限执行此操作');
    } else if (error.response.status >= 500) {
      const serverMsg = error.response?.data?.error?.message;
      message.error(serverMsg || '服务器错误，请稍后重试');
    } else if (error.response.status === 422 || error.response.status === 400) {
      const serverMsg = error.response?.data?.error?.message;
      if (serverMsg) message.error(serverMsg);
    }
    return Promise.reject(error);
  }
);

// 项目API
export const projectApi = {
  create: (file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return apiClient.post<ApiResponse<any>>('/projects', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000,
    });
  },
  get: (id: string) => apiClient.get<ApiResponse<any>>(`/projects/${id}`),
  list: () => apiClient.get<ApiResponse<any[]>>('/projects'),
  listAll: () => apiClient.get<ApiResponse<any[]>>('/projects', { params: { all: 1 } }),
  update: (id: string, data: Record<string, any>) => apiClient.put<ApiResponse<any>>(`/projects/${id}`, data),
  delete: (id: string) => apiClient.delete<ApiResponse<any>>(`/projects/${id}`),
  parse: (id: string) => apiClient.post<ApiResponse<any>>(`/projects/${id}/parse`, {}, { timeout: 120000 }),
  getSlides: (id: string) => apiClient.get<ApiResponse<any[]>>(`/projects/${id}/slides`),
  reparseSlide: (id: string, pageIndex: number) => apiClient.post<ApiResponse<any>>(`/projects/${id}/slides/${pageIndex}/reparse`),
  updateNote: (id: string, pageIndex: number, noteContent: string) =>
    apiClient.patch<ApiResponse<any>>(`/projects/${id}/slides/${pageIndex}/note`, { note_content: noteContent }),
  getSlideImageUrl: (id: string, pageIndex: number) => withToken(`/api/v1/projects/${id}/slides/${pageIndex}/image`),
  getSlideThumbnailUrl: (id: string, pageIndex: number) => withToken(`/api/v1/projects/${id}/slides/${pageIndex}/thumbnail`),
  getSlideAudioUrl: (id: string, pageIndex: number, opts?: { download?: boolean }) => {
    const q = opts?.download ? '?download=1' : '';
    return withToken(`/api/v1/projects/${id}/slides/${pageIndex}/audio${q}`);
  },
  /** 拉取单页配音并触发浏览器本地下载 */
  // PPT 流程内数字人
  getAvatarSettings: (id: string) => apiClient.get<ApiResponse<any>>(`/projects/${id}/avatar/settings`),
  updateAvatarSettings: (id: string, data: Record<string, any>) =>
    apiClient.put<ApiResponse<any>>(`/projects/${id}/avatar/settings`, data),
  uploadAvatarPhoto: (id: string, photo: File) => {
    const formData = new FormData();
    formData.append('photo', photo);
    return apiClient.post<ApiResponse<any>>(`/projects/${id}/avatar/photo`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000,
    });
  },
  updateAvatarPages: (id: string, pages: any[]) =>
    apiClient.put<ApiResponse<any>>(`/projects/${id}/avatar/pages`, { pages }),
  generateAvatar: (id: string, data?: { pageIndexes?: number[]; markSkipped?: boolean }) =>
    apiClient.post<ApiResponse<any>>(`/projects/${id}/avatar/generate`, data || {}, { timeout: 60000 }),
  cancelAvatar: (id: string) =>
    apiClient.post<ApiResponse<any>>(`/projects/${id}/avatar/cancel`),
  getAvatarProgress: (id: string) => apiClient.get<ApiResponse<any>>(`/projects/${id}/avatar/progress`),
  getAvatarPageVideoUrl: (id: string, pageIndex: number) =>
    withToken(`/api/v1/projects/${id}/avatar/pages/${pageIndex}/video`),
  composeAvatarPagePreview: (id: string, pageIndex: number, chromaSimilarity?: number) =>
    apiClient.post<ApiResponse<{
      pageIndex: number;
      chromaKey: boolean;
      chromaSimilarity: number;
      duration: number;
      cached: boolean;
      videoUrl: string;
    }>>(`/projects/${id}/avatar/pages/${pageIndex}/compose-preview`, {
      chromaSimilarity,
    }, { timeout: 300000 }),
  getAvatarComposePreviewUrl: (id: string, pageIndex: number, chromaSimilarity: number) =>
    withToken(`/api/v1/projects/${id}/avatar/pages/${pageIndex}/compose-preview?sim=${encodeURIComponent(String(chromaSimilarity))}`),

  downloadSlideAudio: async (id: string, pageIndex: number) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const url = `/api/v1/projects/${id}/slides/${pageIndex}/audio?download=1`;
    const res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      throw new Error(`下载失败（HTTP ${res.status}）`);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const matched = /filename="?([^";]+)"?/i.exec(cd);
    const filename = matched?.[1] || `slide_${pageIndex}.wav`;
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  },
  autosave: (id: string, data: Record<string, any>) => apiClient.post<ApiResponse<any>>(`/projects/${id}/autosave`, data),
  markDubbingRegenerate: (id: string) => apiClient.put<ApiResponse<any>>(`/projects/${id}/dubbing/mark-regenerate`),
  reimport: (id: string, file: File) => {
    const formData = new FormData();
    formData.append('file', file);
    return apiClient.post<ApiResponse<any>>(`/projects/${id}/reimport`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 60000,
    });
  },
};

// Voicebox API
export const voiceboxApi = {
  healthCheck: () => apiClient.get<ApiResponse<any>>('/voicebox/health'),
  listVoices: (filter?: { language?: string }) => apiClient.get<ApiResponse<any[]>>('/voicebox/voices', { params: filter }),
  createVoice: (data: FormData) =>
    apiClient.post<ApiResponse<any>>('/voicebox/voices', data, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000,
    }),
  deleteVoice: (id: string) => apiClient.delete<ApiResponse<any>>(`/voicebox/voices/${id}`),
  getVoiceSampleUrl: (id: string) => withToken(`/api/v1/voicebox/voices/${id}/sample`),
  listModels: (filter?: { language?: string }) => apiClient.get<ApiResponse<any[]>>('/voicebox/models', { params: filter }),
  downloadModel: (id: string) => apiClient.post<ApiResponse<any>>(`/voicebox/models/${id}/download`),
  pauseModelDownload: (id: string) => apiClient.post<ApiResponse<any>>(`/voicebox/models/${id}/download/pause`),
  resumeModelDownload: (id: string) => apiClient.post<ApiResponse<any>>(`/voicebox/models/${id}/download/resume`),
  cancelModelDownload: (id: string) => apiClient.post<ApiResponse<any>>(`/voicebox/models/${id}/download/cancel`),
  deleteModel: (id: string) => apiClient.delete<ApiResponse<any>>(`/voicebox/models/${id}`),
  getModelStatus: (id: string) => apiClient.get<ApiResponse<any>>(`/voicebox/models/${id}/status`),
  generateDubbing: (data: {
    text: string;
    voiceId: string;
    modelId: string;
    language: string;
    instruct?: string;
    maxChunkChars?: number;
    voiceName?: string;
    modelName?: string;
  }) => apiClient.post<ApiResponse<any>>('/voicebox/generate', data, { timeout: 300000 }),
  listTtsJobs: (limit = 40) =>
    apiClient.get<ApiResponse<{ jobs: any[] }>>('/voicebox/tts-jobs', { params: { limit } }),
  getTaskStatus: (id: string) => apiClient.get<ApiResponse<any>>(`/voicebox/tasks/${id}`),
  getTaskResult: (id: string) => apiClient.get<ApiResponse<any>>(`/voicebox/tasks/${id}/result`),
  getTaskAudioUrl: (id: string) => withToken(`/api/v1/voicebox/tasks/${id}/audio`),
  getTaskDownloadUrl: (id: string) => withToken(`/api/v1/voicebox/tasks/${id}/audio?download=1&format=mp3`),
  getTaskLrcUrl: (id: string) => withToken(`/api/v1/voicebox/tasks/${id}/lrc?download=1`),
  /** 下载 MP3，并同步下载与之对齐的 .lrc */
  downloadTaskAudio: async (id: string, filenameHint?: string) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const headers: HeadersInit = token ? { Authorization: `Bearer ${token}` } : {};
    const saveBlob = async (url: string, fallbackName: string) => {
      const res = await fetch(url, { headers });
      if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const matched = /filename="?([^";]+)"?/i.exec(cd);
      const filename = matched?.[1] || fallbackName;
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
      return filename;
    };
    const mp3Name = await saveBlob(
      `/api/v1/voicebox/tasks/${id}/audio?download=1&format=mp3`,
      `${filenameHint || 'voice-factory'}.mp3`,
    );
    const base = mp3Name.replace(/\.mp3$/i, '') || filenameHint || 'voice-factory';
    try {
      await saveBlob(`/api/v1/voicebox/tasks/${id}/lrc?download=1`, `${base}.lrc`);
    } catch {
      // LRC 失败不阻断音频下载
    }
  },
  cancelTask: (id: string) => apiClient.post<ApiResponse<any>>(`/voicebox/tasks/${id}/cancel`),

  // 多人对话（造声工厂）
  previewDialogue: (script: string) =>
    apiClient.post<ApiResponse<any>>('/voicebox/dialogue/preview', { script }),
  listDialogueJobs: () =>
    apiClient.get<ApiResponse<{ jobs: any[]; queue: { hasRunning: boolean } }>>('/voicebox/dialogue'),
  createDialogueJob: (data: {
    name?: string;
    script: string;
    cast: Record<string, string>;
    modelId: string;
    language?: string;
    instruct?: string;
    gapMs?: number;
    maxChunkChars?: number;
  }) => apiClient.post<ApiResponse<any>>('/voicebox/dialogue', data, { timeout: 60000 }),
  getDialogueJob: (id: string) =>
    apiClient.get<ApiResponse<any>>(`/voicebox/dialogue/${id}`),
  cancelDialogueJob: (id: string) =>
    apiClient.post<ApiResponse<any>>(`/voicebox/dialogue/${id}/cancel`),
  deleteDialogueJob: (id: string) =>
    apiClient.delete<ApiResponse<any>>(`/voicebox/dialogue/${id}`),
  getDialogueAudioUrl: (id: string) => withToken(`/api/v1/voicebox/dialogue/${id}/audio`),
  getDialogueDownloadUrl: (id: string) => withToken(`/api/v1/voicebox/dialogue/${id}/audio?download=1`),
  /** 长音频用原生下载，避免整文件进内存 */
  downloadDialogueAudio: (id: string) => {
    const url = voiceboxApi.getDialogueDownloadUrl(id);
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  },
};

// 配音API
export const dubbingApi = {
  generate: (projectId: string) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/dubbing/generate`, {}, { timeout: 600000 }),
  generateSingle: (projectId: string, pageIndex: number) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/dubbing/generate/${pageIndex}`, {}, { timeout: 300000 }),
  getStatus: (projectId: string) => apiClient.get<ApiResponse<any>>(`/projects/${projectId}/dubbing/status`),
  cancel: (projectId: string) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/dubbing/cancel`),
};

// 视频API
export const videoApi = {
  compose: (projectId: string, data?: Record<string, any>) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/video/compose`, data || {}, { timeout: 300000 }),
  getStatus: (projectId: string) => apiClient.get<ApiResponse<any>>(`/projects/${projectId}/video/status`),
  getProgress: (projectId: string) => apiClient.get<ApiResponse<any>>(`/projects/${projectId}/video/progress`),
  getPlayUrl: (projectId: string) => withToken(`/api/v1/projects/${projectId}/video/play`),
  getDownloadUrl: (projectId: string) => withToken(`/api/v1/projects/${projectId}/video/download`),
  /**
   * 触发浏览器原生下载（流式，不等整文件进内存）。
   * 大体积 MOOC 视频若用 fetch+blob，会长时间停在「正在准备下载…」。
   */
  download: (projectId: string, _filenameHint?: string) => {
    const url = videoApi.getDownloadUrl(projectId);
    const a = document.createElement('a');
    a.href = url;
    a.rel = 'noopener';
    // 不设 download 属性：由服务端 Content-Disposition 决定文件名，并允许边下边写磁盘
    document.body.appendChild(a);
    a.click();
    a.remove();
  },
  retry: (projectId: string, data?: Record<string, any>) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/video/retry`, data || {}, { timeout: 300000 }),
  cancel: (projectId: string) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/video/cancel`),
};

// 任务队列API
export const taskApi = {
  getStatus: (taskId: string) => apiClient.get<ApiResponse<any>>(`/workers/tasks/${taskId}`),
  getProjectTasks: (projectId: string) => apiClient.get<ApiResponse<any[]>>(`/workers/projects/${projectId}/tasks`),
  retryTask: (taskId: string) => apiClient.post<ApiResponse<any>>(`/workers/tasks/${taskId}/retry`),
  getStats: () => apiClient.get<ApiResponse<any>>('/workers/stats'),
};

// OpenCut 编辑器API
export const opencutApi = {
  init: (projectId: string) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/opencut/init`, {}, { timeout: 60000 }),
  getProject: (projectId: string) => apiClient.get<ApiResponse<any>>(`/projects/${projectId}/opencut/project`),
  updateTimeline: (projectId: string, timeline: any) => apiClient.put<ApiResponse<any>>(`/projects/${projectId}/opencut/timeline`, { timeline }),
  export: (projectId: string, params?: { format?: string; speed?: number; pauseDuration?: number; aspectRatio?: string; crop?: { xPct: number; yPct: number; widthPct: number; heightPct: number } }) =>
    apiClient.post<ApiResponse<any>>(`/projects/${projectId}/opencut/export`, params || {}, { timeout: 300000 }),
  getExportStatus: (projectId: string) => apiClient.get<ApiResponse<any>>(`/projects/${projectId}/opencut/export/status`),
  cancelExport: (projectId: string) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/opencut/export/cancel`),
  retryExport: (projectId: string) => apiClient.post<ApiResponse<any>>(`/projects/${projectId}/opencut/export/retry`, {}, { timeout: 300000 }),
  getDownloadUrl: (projectId: string) => withToken(`/api/v1/projects/${projectId}/opencut/download`),
};

// LLM 大模型配置 & 解说词生成 API
export const llmApi = {
  // 配置 CRUD
  listConfigs: () => apiClient.get<ApiResponse<any>>('/llm/configs'),
  getActiveConfig: () => apiClient.get<ApiResponse<any>>('/llm/configs/active'),
  createConfig: (data: { name: string; baseUrl: string; modelName: string; apiKey?: string; temperature?: number }) =>
    apiClient.post<ApiResponse<any>>('/llm/configs', data),
  updateConfig: (id: string, data: { name?: string; baseUrl?: string; modelName?: string; apiKey?: string; temperature?: number }) =>
    apiClient.put<ApiResponse<any>>(`/llm/configs/${id}`, data),
  deleteConfig: (id: string) => apiClient.delete<ApiResponse<any>>(`/llm/configs/${id}`),
  activateConfig: (id: string) => apiClient.post<ApiResponse<any>>(`/llm/configs/${id}/activate`),
  testConfig: (id: string, testImageId?: string) => apiClient.post<ApiResponse<any>>(`/llm/configs/${id}/test`, { test_image_id: testImageId }, { timeout: 60000 }),
  getTestImages: () => apiClient.get<ApiResponse<any>>('/llm/test-images'),
  getModuleBindings: () =>
    apiClient.get<ApiResponse<{
      modules: Array<{ id: string; label: string; description: string }>;
      bindings: Record<string, string | null>;
      defaultConfigId: string | null;
    }>>('/llm/module-bindings'),
  setModuleBindings: (bindings: Record<string, string | null>) =>
    apiClient.put<ApiResponse<{ bindings: Record<string, string | null> }>>('/llm/module-bindings', bindings),
  // 解说词生成
  generateScripts: (projectId: string, params: { targetDuration?: number; useExistingNote?: boolean }) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/generate`, params),
  getScriptProgress: (projectId: string) => apiClient.get<ApiResponse<any>>(`/llm/projects/${projectId}/script/progress`),
  cancelScriptGeneration: (projectId: string) => apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/cancel`),
  generateSingleScript: (projectId: string, pageIndex: number, targetDuration: number) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/generate-page/${pageIndex}`, { target_duration: targetDuration }, { timeout: 120000 }),
  optimizeSingleScript: (projectId: string, pageIndex: number) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/optimize-page/${pageIndex}`, {}, { timeout: 120000 }),
  adjustSingleScriptLength: (projectId: string, pageIndex: number, targetDuration: number) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/adjust-page/${pageIndex}`, { target_duration: targetDuration }, { timeout: 120000 }),
  optimizeScripts: (projectId: string) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/optimize`),
  optimizeNotes: (projectId: string) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/notes/optimize`),
  adjustScriptsLength: (projectId: string, targetDurationMin: number) =>
    apiClient.post<ApiResponse<any>>(`/llm/projects/${projectId}/script/adjust-length`, { target_duration: targetDurationMin }),
};

// 认证 API（不走 snake_case 转换，手动管理 key 格式）
export const authApi = {
  getCaptcha: () => apiClient.get<ApiResponse<any>>('/auth/captcha'),
  verifyCaptcha: (captchaId: string, sliderX: number) =>
    apiClient.post<ApiResponse<any>>('/auth/captcha/verify', { captcha_id: captchaId, slider_x: sliderX }),
  login: (username: string, password: string, captchaToken: string) =>
    apiClient.post<ApiResponse<any>>('/auth/login', { username, password, captcha_token: captchaToken }),
  getMe: () => apiClient.get<ApiResponse<any>>('/auth/me'),
  changePassword: (oldPassword: string, newPassword: string) =>
    apiClient.post<ApiResponse<any>>('/auth/change-password', { old_password: oldPassword, new_password: newPassword }),
  // 用户管理（管理员）
  getUsers: () => apiClient.get<ApiResponse<any[]>>('/auth/users'),
  createUser: (data: { username: string; password: string; role?: string }) =>
    apiClient.post<ApiResponse<any>>('/auth/users', data),
  updateUser: (id: string, data: { password?: string; role?: string; status?: string }) =>
    apiClient.put<ApiResponse<any>>(`/auth/users/${id}`, data),
  deleteUser: (id: string) => apiClient.delete<ApiResponse<any>>(`/auth/users/${id}`),
  resetPassword: (id: string, newPassword: string) =>
    apiClient.post<ApiResponse<any>>(`/auth/users/${id}/reset-password`, { new_password: newPassword }),
  // 操作日志（管理员）
  getLogs: (params: { page?: number; pageSize?: number; action?: string; status?: string }) =>
    apiClient.get<ApiResponse<any>>('/auth/logs', { params: { page: params.page, page_size: params.pageSize, action: params.action, status: params.status } }),
  // 系统统计
  getStats: () => apiClient.get<ApiResponse<any>>('/auth/stats'),
};

export interface AccessGrant {
  id: string;
  grantorUserId: string;
  granteeUserId: string;
  status: 'active' | 'revoked';
  createdBy: string;
  note: string | null;
  createdAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  grantorUsername?: string;
  granteeUsername?: string;
  createdByUsername?: string;
}

/** 数据授权：可查看并操作对方已有任务/项目（不可代建） */
export const accessGrantApi = {
  list: () =>
    apiClient.get<ApiResponse<{ granted: AccessGrant[]; received: AccessGrant[] }>>('/auth/access-grants'),
  create: (granteeUsername: string, note?: string) =>
    apiClient.post<ApiResponse<AccessGrant>>('/auth/access-grants', {
      granteeUsername,
      note: note || undefined,
    }),
  revoke: (id: string) =>
    apiClient.delete<ApiResponse<AccessGrant>>(`/auth/access-grants/${id}`),
  adminList: (params?: { grantorUserId?: string; granteeUserId?: string; status?: string }) =>
    apiClient.get<ApiResponse<AccessGrant[]>>('/auth/access-grants/admin', {
      params: {
        grantor_user_id: params?.grantorUserId,
        grantee_user_id: params?.granteeUserId,
        status: params?.status,
      },
    }),
  adminCreate: (grantorUserId: string, granteeUsername: string, note?: string) =>
    apiClient.post<ApiResponse<AccessGrant>>('/auth/access-grants/admin', {
      grantorUserId,
      granteeUsername,
      note: note || undefined,
    }),
};

export const systemSettingsApi = {
  list: () => apiClient.get<ApiResponse<any[]>>('/system-settings'),
  update: (key: string, value: string) =>
    apiClient.put<ApiResponse<any>>(`/system-settings/${key}`, { value }),
};

/** 开放平台 API Key 管理（管理员） */
export const openPlatformApi = {
  listKeys: () => apiClient.get<ApiResponse<any[]>>('/open-platform/keys'),
  createKey: (data: { name: string; scopes: string[] }) =>
    apiClient.post<ApiResponse<any>>('/open-platform/keys', data),
  updateKey: (id: string, data: { name?: string; scopes?: string[]; status?: 'active' | 'disabled' }) =>
    apiClient.patch<ApiResponse<any>>(`/open-platform/keys/${id}`, data),
  deleteKey: (id: string) => apiClient.delete<ApiResponse<any>>(`/open-platform/keys/${id}`),
};

export interface GpuDeviceStatus {
  index: number;
  name: string;
  utilizationGpu: number | null;
  memoryUsedMb: number | null;
  memoryTotalMb: number | null;
  temperatureC: number | null;
  powerDrawW: number | null;
  powerLimitW: number | null;
}

export interface GpuStatusSnapshot {
  available: boolean;
  gpus: GpuDeviceStatus[];
  error: string | null;
  queriedAt: string;
}

export type ServiceRunState = 'running' | 'stopped' | 'missing' | 'unknown';

export interface ServiceStatusItem {
  id: string;
  label: string;
  target: string;
  kind: 'container' | 'image';
  state: ServiceRunState;
  detail: string | null;
  healthy: boolean | null;
  note: string | null;
}

export interface ServiceStatusSnapshot {
  services: ServiceStatusItem[];
  queriedAt: string;
}

export const systemApi = {
  getGpu: () => apiClient.get<ApiResponse<GpuStatusSnapshot>>('/system/gpu', { timeout: 5000 }),
  getServices: () => apiClient.get<ApiResponse<ServiceStatusSnapshot>>('/system/services', { timeout: 10000 }),
};

export type AvatarDriveMode = 'photo' | 'video';

export interface AvatarRefVideo {
  id: string;
  name: string;
  fileName: string;
  fileSize: number;
  durationSec?: number | null;
  /** 用户勾选：绿幕模板，合成时抠绿成透明 */
  isGreenscreen?: boolean;
  createdAt: string;
  updatedAt: string;
}

// 数字人解说 API（仅 Duix）
export const avatarApi = {
  listRefs: () => apiClient.get<ApiResponse<AvatarRefVideo[]>>('/avatar/refs'),
  uploadRef: (video: File, name?: string, opts?: { isGreenscreen?: boolean }) => {
    const formData = new FormData();
    formData.append('video', video);
    if (name) formData.append('name', name);
    if (opts?.isGreenscreen) formData.append('isGreenscreen', '1');
    return apiClient.post<ApiResponse<AvatarRefVideo>>('/avatar/refs', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    });
  },
  renameRef: (id: string, name: string) =>
    apiClient.patch<ApiResponse<AvatarRefVideo>>(`/avatar/refs/${id}`, { name }),
  updateRef: (id: string, patch: { name?: string; isGreenscreen?: boolean }) =>
    apiClient.patch<ApiResponse<AvatarRefVideo>>(`/avatar/refs/${id}`, patch),
  deleteRef: (id: string) => apiClient.delete<ApiResponse<any>>(`/avatar/refs/${id}`),
  getRefPreviewUrl: (id: string) => withToken(`/api/v1/avatar/refs/${id}/preview`),
  getRefDownloadUrl: (id: string) => withToken(`/api/v1/avatar/refs/${id}/download`),
  /** 下载素材库中的原始参考视频 */
  downloadRef: async (id: string, filenameHint?: string) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const res = await fetch(`/api/v1/avatar/refs/${id}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      let msg = '下载失败';
      try {
        const body = await res.json();
        msg = body?.error?.message || msg;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const matched = /filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i.exec(cd);
    const fromHeader = matched?.[1] ? decodeURIComponent(matched[1]) : matched?.[2];
    const filename = fromHeader || `${filenameHint || `ref-${id.slice(0, 8)}`}.mp4`;
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  },

  createJob: (opts: {
    driveMode: AvatarDriveMode;
    audio: File;
    photo?: File | null;
    template?: File | null;
    refVideoId?: string | null;
    saveToLibrary?: boolean;
    refName?: string;
    isGreenscreen?: boolean;
  }) => {
    const formData = new FormData();
    formData.append('driveMode', opts.driveMode);
    formData.append('audio', opts.audio);
    if (opts.driveMode === 'photo' && opts.photo) {
      formData.append('photo', opts.photo);
    }
    if (opts.driveMode === 'video') {
      if (opts.refVideoId) formData.append('refVideoId', opts.refVideoId);
      if (opts.template) formData.append('template', opts.template);
      if (opts.saveToLibrary) formData.append('saveToLibrary', '1');
      if (opts.refName) formData.append('refName', opts.refName);
      if (opts.isGreenscreen) formData.append('isGreenscreen', '1');
    }
    return apiClient.post<ApiResponse<any>>('/avatar/jobs', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    });
  },
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/avatar/jobs/${id}`),
  getVideoUrl: (id: string) => withToken(`/api/v1/avatar/jobs/${id}/video`),
  /** Fetch Duix/job video into a Blob for local playback (avoids streaming 4K into canvas). */
  fetchJobVideoBlob: async (
    id: string,
    onProgress?: (loaded: number, total: number | null) => void,
  ): Promise<Blob> => {
    const token = localStorage.getItem(TOKEN_KEY);
    const res = await fetch(`/api/v1/avatar/jobs/${id}/video`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      let msg = '下载绿幕视频失败';
      try {
        const body = await res.json();
        msg = body?.error?.message || msg;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const totalHeader = res.headers.get('Content-Length');
    const total = totalHeader ? parseInt(totalHeader, 10) : null;
    if (!res.body || !onProgress) {
      const blob = await res.blob();
      onProgress?.(blob.size, total ?? blob.size);
      return blob;
    }
    const reader = res.body.getReader();
    const chunks: BlobPart[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress(loaded, Number.isFinite(total as number) ? total : null);
    }
    return new Blob(chunks, { type: res.headers.get('Content-Type') || 'video/mp4' });
  },

  /** 绿幕叠底视频：预览 / 导出 */
  createCompose: (opts: {
    mode: 'preview' | 'export';
    background: File;
    greenscreen?: File | null;
    greenscreenJobId?: string | null;
    greenscreenRefId?: string | null;
    layout: { x: number; y: number; w: number; h: number };
    chromaSimilarity: number;
    chromaBlend?: number;
  }) => {
    const formData = new FormData();
    formData.append('mode', opts.mode);
    formData.append('background', opts.background);
    if (opts.greenscreen) formData.append('greenscreen', opts.greenscreen);
    if (opts.greenscreenJobId) formData.append('greenscreenJobId', opts.greenscreenJobId);
    if (opts.greenscreenRefId) formData.append('greenscreenRefId', opts.greenscreenRefId);
    formData.append('layout', JSON.stringify(opts.layout));
    formData.append('chromaSimilarity', String(opts.chromaSimilarity));
    if (opts.chromaBlend != null) formData.append('chromaBlend', String(opts.chromaBlend));
    return apiClient.post<ApiResponse<any>>('/avatar/compose', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    });
  },
  getCompose: (id: string) => apiClient.get<ApiResponse<any>>(`/avatar/compose/${id}`),
  getComposeVideoUrl: (id: string) => withToken(`/api/v1/avatar/compose/${id}/video`),
};

/** 一键 MOOC 异步任务 */
export const moocApi = {
  listJobs: () => apiClient.get<ApiResponse<any>>('/mooc/jobs'),
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/mooc/jobs/${id}`),
  createJob: (formData: FormData) =>
    apiClient.post<ApiResponse<any>>('/mooc/jobs', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    }),
  /** 渲染真实幻灯片图，供数字人布局编辑 */
  previewSlides: (file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return apiClient.post<ApiResponse<{ previewId: string; pageCount: number; pages: number[]; fileName: string }>>(
      '/mooc/preview-slides',
      fd,
      { headers: { 'Content-Type': 'multipart/form-data' }, timeout: 300000 },
    );
  },
  getPreviewPageUrl: (previewId: string, pageIndex: number) =>
    withToken(`/api/v1/mooc/preview/${previewId}/pages/${pageIndex}`),
  cancelJob: (id: string) => apiClient.post<ApiResponse<any>>(`/mooc/jobs/${id}/cancel`),
  /** resume=true 断点续跑；false 全部重跑 */
  retryJob: (id: string, opts?: { resume?: boolean }) =>
    apiClient.post<ApiResponse<any>>(
      `/mooc/jobs/${id}/retry`,
      { resume: opts?.resume !== false },
      { params: opts?.resume === false ? { mode: 'restart' } : undefined },
    ),
  deleteJob: (id: string) => apiClient.delete<ApiResponse<any>>(`/mooc/jobs/${id}`),
  updateJobConfig: (id: string, patch: { chromaSimilarity?: number }) =>
    apiClient.patch<ApiResponse<any>>(`/mooc/jobs/${id}/config`, patch),
  /** Keep existing artifacts; generate knowledge-point inserts and re-compose */
  optimizeExplain: (id: string, opts?: { explainExportQuality?: '720p' | '1080p' | '1440p' }) =>
    apiClient.post<ApiResponse<any>>(`/mooc/jobs/${id}/optimize-explain`, opts || {}),
  optimizeExplainBatch: (ids: string[], opts?: { explainExportQuality?: '720p' | '1080p' | '1440p' }) =>
    apiClient.post<ApiResponse<{ ok: number; total: number; results: any[] }>>(
      '/mooc/jobs/optimize-explain',
      { ids, ...opts },
    ),
  /** Keep dubbing (+ explain HTML if any); regenerate avatar and re-compose */
  optimizeAvatar: (id: string, formData: FormData) =>
    apiClient.post<ApiResponse<any>>(`/mooc/jobs/${id}/optimize-avatar`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    }),
  /** Unified finished-job optimize: change avatar and/or add/redo explain */
  optimize: (id: string, formData: FormData) =>
    apiClient.post<ApiResponse<any>>(`/mooc/jobs/${id}/optimize`, formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    }),
  /** Manual recompose final video from current explain inserts */
  recompose: (id: string) =>
    apiClient.post<ApiResponse<any>>(`/mooc/jobs/${id}/recompose`, {}, { timeout: 60000 }),
  /** Repair one explain child then auto recompose */
  repairExplainChild: (moocId: string, childId: string, mode: 'reexport' | 'regenerate' = 'reexport') =>
    apiClient.post<ApiResponse<{ started: boolean; mode: string; message: string }>>(
      `/mooc/jobs/${moocId}/explain/${childId}/repair`,
      { mode },
      { timeout: 60000 },
    ),
  /** User approve selected explain children → export → insert → single recompose */
  approveExplainChildren: (moocId: string, childIds: string[]) =>
    apiClient.post<ApiResponse<{ started: boolean; count: number; message: string }>>(
      `/mooc/jobs/${moocId}/explain/approve`,
      { childIds },
      { timeout: 60000 },
    ),
  /** User skip one explain child (do not insert) */
  skipExplainChild: (moocId: string, childId: string) =>
    apiClient.post<ApiResponse<{ ok: boolean; message: string }>>(
      `/mooc/jobs/${moocId}/explain/${childId}/skip`,
      {},
      { timeout: 30000 },
    ),
  /** Cancel a queued explain work item */
  cancelExplainWork: (moocId: string, workId: string) =>
    apiClient.post<ApiResponse<{ ok: boolean; message: string }>>(
      `/mooc/jobs/${moocId}/explain/work/${workId}/cancel`,
      {},
      { timeout: 30000 },
    ),
  /** Remove an already-inserted explain clip from final video */
  removeExplainInsert: (moocId: string, childId: string) =>
    apiClient.post<ApiResponse<{ ok: boolean; message: string; recomposing?: boolean }>>(
      `/mooc/jobs/${moocId}/explain/${childId}/remove-insert`,
      {},
      { timeout: 60000 },
    ),
  /** List explain work queue */
  listExplainWorkQueue: (moocId: string) =>
    apiClient.get<ApiResponse<{ items: any[]; active: any[] }>>(
      `/mooc/jobs/${moocId}/explain/work-queue`,
    ),
  getPptDownloadUrl: (id: string) => withToken(`/api/v1/mooc/jobs/${id}/ppt`),
  /** 下载用户提交的原始 PPTX */
  downloadPpt: async (id: string, filenameHint?: string) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const url = `/api/v1/mooc/jobs/${id}/ppt`;
    const res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) {
      let msg = `下载失败（HTTP ${res.status}）`;
      try {
        const j = await res.json();
        if (j?.error?.message) msg = j.error.message;
      } catch { /* ignore */ }
      throw new Error(msg);
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const utf8Match = /filename\*=UTF-8''([^;]+)/i.exec(cd);
    const asciiMatch = /filename="?([^";]+)"?/i.exec(cd);
    const filename = utf8Match
      ? decodeURIComponent(utf8Match[1])
      : (asciiMatch?.[1] || `${filenameHint || 'presentation'}.pptx`);
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  },
  getProjectVideoUrl: (projectId: string) => withToken(`/api/v1/projects/${projectId}/video/play`),
};

export const transcribeApi = {
  listJobs: () => apiClient.get<ApiResponse<any[]>>('/transcribe/jobs'),
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/transcribe/jobs/${id}`),
  createJob: (formData: FormData) =>
    apiClient.post<ApiResponse<any>>('/transcribe/jobs', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 600000,
    }),
  deleteJob: (id: string) => apiClient.delete<ApiResponse<any>>(`/transcribe/jobs/${id}`),
  retryJob: (id: string) => apiClient.post<ApiResponse<any>>(`/transcribe/jobs/${id}/retry`),
  resetJob: (id: string) => apiClient.post<ApiResponse<any>>(`/transcribe/jobs/${id}/reset`),
  downloadUrl: (id: string) => withToken(`/api/v1/transcribe/jobs/${id}/download`),
  downloadText: async (id: string, filenameHint?: string) => {
    const token = localStorage.getItem(TOKEN_KEY);
    const res = await fetch(`/api/v1/transcribe/jobs/${id}/download`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    if (!res.ok) throw new Error(`下载失败（HTTP ${res.status}）`);
    const blob = await res.blob();
    const objectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objectUrl;
    a.download = `${filenameHint || 'transcript'}.txt`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(objectUrl);
  },
};

export const hyperframeApi = {
  listJobs: () => apiClient.get<ApiResponse<any>>('/hyperframe/jobs'),
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/hyperframe/jobs/${id}`),
  createJob: (formData: FormData) =>
    apiClient.post<ApiResponse<any>>('/hyperframe/jobs', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 600000,
    }),
  saveScripts: (id: string, scripts: any[]) =>
    apiClient.put<ApiResponse<any>>(`/hyperframe/jobs/${id}/scripts`, { scripts }),
  confirm: (id: string, body: {
    selectedVoiceId: string;
    selectedModelId: string;
    scripts?: any[];
    selectedPageIndexes?: number[];
  }) =>
    apiClient.post<ApiResponse<any>>(`/hyperframe/jobs/${id}/confirm`, body),
  deleteJob: (id: string) => apiClient.delete<ApiResponse<any>>(`/hyperframe/jobs/${id}`),
  downloadUrl: (id: string) => withToken(`/api/v1/hyperframe/jobs/${id}/download`),
  compositionUrl: (id: string) => withToken(`/api/v1/hyperframe/jobs/${id}/composition`),
};

export type UnifiedJobKind =
  | 'tts_dubbing'
  | 'transcribe'
  | 'dialogue'
  | 'voice_tts'
  | 'avatar'
  | 'compose'
  | 'project_avatar'
  | 'video_compose'
  | 'mooc'
  | 'hyperframe'
  | 'explain'
  | 'explain_export'
  | 'explain_batch'
  | 'svg'
  | 'music';

/** 讲解动画（风格技能产品化） */
export type ExplainGenSettings = {
  maxTokensRecommend: number;
  maxTokensScript: number;
  maxTokensSample: number;
  maxTokensFinal: number;
  reasoningEffort: 'none' | 'low' | 'medium' | 'high';
};

export const explainApi = {
  llmStatus: () => apiClient.get<ApiResponse<{
    configured: boolean;
    name: string | null;
    modelName: string | null;
    baseUrl: string | null;
    genSettings?: ExplainGenSettings;
  }>>('/explain/llm-status'),
  getGenSettings: () => apiClient.get<ApiResponse<{
    settings: ExplainGenSettings;
    defaults: ExplainGenSettings;
    fields: Array<{
      key: keyof ExplainGenSettings;
      label: string;
      description: string;
      min?: number;
      max?: number;
      type: 'int' | 'enum';
      options?: Array<{ value: string; label: string }>;
    }>;
  }>>('/explain/gen-settings'),
  setGenSettings: (settings: Partial<ExplainGenSettings>) =>
    apiClient.put<ApiResponse<{
      settings: ExplainGenSettings;
      defaults: ExplainGenSettings;
      fields: any[];
    }>>('/explain/gen-settings', settings),
  listStyles: () => apiClient.get<ApiResponse<{ styles: any[] }>>('/explain/styles'),
  posterUrl: (id: number, variant?: string) =>
    withToken(`/api/v1/explain/styles/${id}/poster${variant ? `?variant=${encodeURIComponent(variant)}` : ''}`),
  listJobs: () => apiClient.get<ApiResponse<{ jobs: any[] }>>('/explain/jobs'),
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/explain/jobs/${id}`),
  createJob: (opts: { topic?: string; name?: string; file?: File | null }) => {
    const fd = new FormData();
    if (opts.topic) fd.append('topic', opts.topic);
    if (opts.name) fd.append('name', opts.name);
    if (opts.file) fd.append('file', opts.file);
    return apiClient.post<ApiResponse<any>>('/explain/jobs', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    });
  },
  selectStyle: (id: string, body: {
    styleId: number;
    voiceover?: 'none' | 'zh' | 'en';
    voiceId?: string | null;
    modelId?: string | null;
    subtitles?: boolean;
    variant?: string | null;
  }) =>
    apiClient.post<ApiResponse<any>>(`/explain/jobs/${id}/select-style`, body),
  approveSample: (id: string, body?: {
    voiceover?: 'none' | 'zh' | 'en';
    voiceId?: string | null;
    modelId?: string | null;
    subtitles?: boolean;
  }) => apiClient.post<ApiResponse<any>>(`/explain/jobs/${id}/approve-sample`, body || {}),
  rejectSample: (id: string, body?: {
    voiceover?: 'none' | 'zh' | 'en';
    voiceId?: string | null;
    modelId?: string | null;
    subtitles?: boolean;
  }) => apiClient.post<ApiResponse<any>>(`/explain/jobs/${id}/reject-sample`, body || {}),
  cancelJob: (id: string) => apiClient.post<ApiResponse<any>>(`/explain/jobs/${id}/cancel`),
  retryJob: (id: string) => apiClient.post<ApiResponse<any>>(`/explain/jobs/${id}/retry`),
  deleteJob: (id: string) => apiClient.delete<ApiResponse<any>>(`/explain/jobs/${id}`),
  sampleUrl: (id: string) => withToken(`/api/v1/explain/jobs/${id}/sample`),
  finalUrl: (id: string) => withToken(`/api/v1/explain/jobs/${id}/final`),
  videoUrl: (id: string) => withToken(`/api/v1/explain/jobs/${id}/video`),
  listExportQualities: () =>
    apiClient.get<ApiResponse<{ qualities: Array<{ id: string; label: string; width: number; height: number }> }>>(
      '/explain/export-qualities',
    ),
  exportVideo: (id: string, quality: '720p' | '1080p' | '1440p' = '1080p') =>
    apiClient.post<ApiResponse<any>>(`/explain/jobs/${id}/export`, { quality }, { timeout: 30000 }),

  // 讲解专题：PPT → 多知识点批量动画
  listBatches: () => apiClient.get<ApiResponse<{ batches: any[] }>>('/explain/batches'),
  getBatch: (id: string) => apiClient.get<ApiResponse<any>>(`/explain/batches/${id}`),
  createBatch: (opts: {
    file: File;
    name?: string;
    voiceover: 'none' | 'zh' | 'en';
    voiceId?: string | null;
    modelId?: string | null;
    subtitles?: boolean;
  }) => {
    const fd = new FormData();
    fd.append('file', opts.file);
    if (opts.name) fd.append('name', opts.name);
    fd.append('voiceover', opts.voiceover);
    if (opts.voiceId) fd.append('voiceId', opts.voiceId);
    if (opts.modelId) fd.append('modelId', opts.modelId);
    if (typeof opts.subtitles === 'boolean') fd.append('subtitles', String(opts.subtitles));
    return apiClient.post<ApiResponse<any>>('/explain/batches', fd, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 180000,
    });
  },
  startBatch: (id: string, pointIds?: string[]) =>
    apiClient.post<ApiResponse<any>>(`/explain/batches/${id}/start`, { pointIds }),
  cancelBatch: (id: string) => apiClient.post<ApiResponse<any>>(`/explain/batches/${id}/cancel`),
};

export type UnifiedJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface UnifiedJob {
  id: string;
  kind: UnifiedJobKind;
  title: string;
  status: UnifiedJobStatus;
  progress: number;
  message: string | null;
  queuePosition: number | null;
  createdAt: string;
  updatedAt: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  durationMs?: number | null;
  href?: string;
  cancellable: boolean;
  ownerUserId?: string | null;
  ownerUsername?: string | null;
}

export interface JobsSummary {
  activeCount: number;
  queuedCount: number;
  byKind: Partial<Record<UnifiedJobKind, number>>;
  gpu: {
    voicebox: {
      active: string | null;
      waitingCount: number;
      waiting: Array<{ label: string; waitedMs: number }>;
    };
    duixBusy: boolean;
    avatarPending: number;
    composePending: number;
  };
}

/** 全局任务中心 */
export const jobsApi = {
  list: (params?: { status?: string; limit?: number }) =>
    apiClient.get<ApiResponse<{ jobs: UnifiedJob[] }>>('/jobs', { params }),
  summary: () => apiClient.get<ApiResponse<JobsSummary>>('/jobs/summary'),
  cancel: (id: string, kind?: UnifiedJobKind) =>
    apiClient.post<ApiResponse<any>>(`/jobs/${encodeURIComponent(id)}/cancel`, kind ? { kind } : {}, {
      params: kind ? { kind } : undefined,
    }),
};

/** Unlimited-SVG 矢量工坊 */
export const svgApi = {
  health: () => apiClient.get<ApiResponse<{
    ok: boolean;
    cuda?: boolean;
    device?: string | null;
    modelLoaded?: boolean;
    busy?: boolean;
    detail?: string;
  }>>('/svg/health'),
  listJobs: () => apiClient.get<ApiResponse<{ jobs: any[]; hasRunning: boolean }>>('/svg/jobs'),
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/svg/jobs/${id}`),
  createImageJob: (file: File, opts?: { complex?: boolean }) => {
    const form = new FormData();
    form.append('file', file);
    if (opts?.complex) form.append('complex', '1');
    return apiClient.post<ApiResponse<any>>('/svg/jobs', form, {
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 120000,
    });
  },
  createTextJob: (prompt: string) =>
    apiClient.post<ApiResponse<any>>('/svg/jobs', { mode: 'text', prompt }, { timeout: 60000 }),
  cancel: (id: string) => apiClient.post<ApiResponse<any>>(`/svg/jobs/${id}/cancel`),
  retry: (id: string) => apiClient.post<ApiResponse<any>>(`/svg/jobs/${id}/retry`),
  remove: (id: string) => apiClient.delete<ApiResponse<{ id: string; deleted: boolean }>>(`/svg/jobs/${id}`),
  resultUrl: (id: string) => withToken(`/api/v1/svg/jobs/${id}/result.svg`),
  previewUrl: (id: string, bust?: string | number) =>
    withToken(`/api/v1/svg/jobs/${id}/preview.svg${bust != null ? `?t=${encodeURIComponent(String(bust))}` : ''}`),
  versionUrl: (id: string, version: number) =>
    withToken(`/api/v1/svg/jobs/${id}/versions/${version}.svg`),
};

/** 造乐师 · Ace-Step music generate */
export const musicApi = {
  health: () => apiClient.get<ApiResponse<{
    ok: boolean;
    busy?: boolean;
    readiness?: string;
    queued?: string[];
    current?: string | null;
    running?: string[];
    detail?: string;
  }>>('/music/health'),
  listJobs: () => apiClient.get<ApiResponse<{ jobs: any[]; hasRunning: boolean }>>('/music/jobs'),
  getJob: (id: string) => apiClient.get<ApiResponse<any>>(`/music/jobs/${id}`),
  createJob: (body: {
    prompt: string;
    title?: string;
    lyrics?: string;
    durationSec?: number;
    bpm?: number;
    key?: string;
    seed?: number;
    /** 同提示词生成几个样本（1–10），各自独立排队 */
    sampleCount?: number;
  }) => apiClient.post<ApiResponse<any>>('/music/jobs', body, { timeout: 60000 }),
  cancel: (id: string) => apiClient.post<ApiResponse<any>>(`/music/jobs/${id}/cancel`),
  retry: (id: string) => apiClient.post<ApiResponse<any>>(`/music/jobs/${id}/retry`),
  remove: (id: string) => apiClient.delete<ApiResponse<{ id: string; deleted: boolean }>>(`/music/jobs/${id}`),
  resultUrl: (id: string) => withToken(`/api/v1/music/jobs/${id}/result.wav`),
};
