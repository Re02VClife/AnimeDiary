/**
 * features/frame-stats/frame-stats-service — 「张数检测」的 HTTP 客户端
 *
 * 对端是 server/frame-stats.ts（`/api/frame-stats/*`）：
 *   - 状态、扫描、保存记录、删除记录、启动计数器、选程序对话框
 * 这里只转成 Promise，不在前端复制任何解析逻辑 —— 解析口径在 core/frame-stats.ts。
 */
import type {
  FrameStatAnimeEntry,
  FrameStatConfig,
  FrameStatRecord,
} from '../../../core/frame-stats';

export interface FrameStatsStatePayload {
  config: FrameStatConfig;
  discovered: {
    exePath: string;
    exeSource: 'config' | 'discovered' | 'none';
    recordsPath: string;
    reportsDir: string;
  };
  entries: FrameStatAnimeEntry[];
  updatedAt: string;
}

export interface FrameStatsScanPayload {
  records: FrameStatRecord[];
  live: { path: string; count: number; error?: string };
  reports: { dir: string; count: number; error?: string };
}

async function readJson<T>(resp: Response): Promise<T> {
  const text = await resp.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(text.slice(0, 200) || `HTTP ${resp.status}`);
  }
}

async function post<T>(path: string, body?: unknown): Promise<T> {
  const resp = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const data = await readJson<T & { error?: string }>(resp).catch(() => ({ error: `HTTP ${resp.status}` }));
  if (!resp.ok) throw new Error((data as { error?: string }).error || `请求失败（HTTP ${resp.status}）`);
  return data as T;
}

export async function fetchFrameStatsState(): Promise<FrameStatsStatePayload> {
  const resp = await fetch('/api/frame-stats');
  const data = await readJson<FrameStatsStatePayload & { error?: string }>(resp).catch(() => ({ error: `HTTP ${resp.status}` }));
  if (!resp.ok || !Array.isArray((data as FrameStatsStatePayload).entries)) {
    throw new Error((data as { error?: string }).error || `读取张数配置失败（HTTP ${resp.status}）`);
  }
  return data as FrameStatsStatePayload;
}

export async function scanFrameStats(): Promise<FrameStatsScanPayload> {
  const resp = await fetch('/api/frame-stats/scan');
  const data = await readJson<FrameStatsScanPayload & { error?: string }>(resp).catch(() => ({ error: `HTTP ${resp.status}` }));
  if (!resp.ok) throw new Error((data as { error?: string }).error || `扫描失败（HTTP ${resp.status}）`);
  return data as FrameStatsScanPayload;
}

export function saveFrameStatsConfig(patch: Partial<FrameStatConfig>): Promise<FrameStatsStatePayload> {
  return post<FrameStatsStatePayload>('/api/frame-stats/config', patch);
}

export async function saveFrameStatRecord(
  key: string,
  title: string,
  record: FrameStatRecord,
): Promise<FrameStatAnimeEntry> {
  const data = await post<{ entry: FrameStatAnimeEntry }>('/api/frame-stats/save', { key, title, record });
  return data.entry;
}

export async function removeFrameStatRecord(
  key: string,
  id: string,
): Promise<FrameStatAnimeEntry | undefined> {
  const data = await post<{ entry?: FrameStatAnimeEntry }>('/api/frame-stats/remove', { key, id });
  return data.entry;
}

export async function launchFrameCounter(): Promise<{ ok: boolean; exePath?: string; error?: string }> {
  return post<{ ok: boolean; exePath?: string; error?: string }>('/api/frame-stats/launch');
}

/** 弹系统文件对话框选程序；dev（纯 Node）下返回 null，由用户手填 */
export async function pickCounterExe(): Promise<string | null> {
  const data = await post<{ path?: string | null }>('/api/frame-stats/pick-exe');
  return data.path ?? null;
}
