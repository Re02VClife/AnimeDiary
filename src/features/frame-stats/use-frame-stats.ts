/**
 * features/frame-stats/use-frame-stats — 张数面板的数据加载
 *
 * 一次拿两份数据：
 *   - state：本机保存的配置 + 每部番已保存的记录（frame-stats.json）
 *   - scan：现场扫一遍外部计数器文件（实时记录 + 批量报告）
 * 两者分开刷新：点「重新扫描」不该把配置也重拉，反之亦然。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchFrameStatsState, scanFrameStats } from './frame-stats-service';
import type { FrameStatsScanPayload, FrameStatsStatePayload } from './frame-stats-service';

export interface FrameStatsData {
  state: FrameStatsStatePayload | null;
  scan: FrameStatsScanPayload | null;
  loading: boolean;
  scanLoading: boolean;
  error: string | null;
  /** 状态 + 扫描一起刷新 */
  reload: () => Promise<void>;
  /** 只刷新状态（保存/删除记录之后用） */
  refreshState: () => Promise<void>;
  /** 只重扫外部记录 */
  refreshScan: () => Promise<void>;
  /** 把服务端刚返回的状态直接灌进来，省一次往返 */
  applyState: (next: FrameStatsStatePayload) => void;
}

export function useFrameStats(enabled = true): FrameStatsData {
  const [state, setState] = useState<FrameStatsStatePayload | null>(null);
  const [scan, setScan] = useState<FrameStatsScanPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [scanLoading, setScanLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 面板关掉得比请求快时，别再把结果写回已经卸载的状态 */
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const refreshState = useCallback(async () => {
    const next = await fetchFrameStatsState();
    if (aliveRef.current) setState(next);
  }, []);

  const refreshScan = useCallback(async () => {
    setScanLoading(true);
    try {
      const next = await scanFrameStats();
      if (aliveRef.current) {
        setScan(next);
        setError(null);
      }
    } catch (e) {
      if (aliveRef.current) setError(e instanceof Error ? e.message : '扫描检测记录失败');
      throw e;
    } finally {
      if (aliveRef.current) setScanLoading(false);
    }
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [nextState, nextScan] = await Promise.all([fetchFrameStatsState(), scanFrameStats()]);
      if (!aliveRef.current) return;
      setState(nextState);
      setScan(nextScan);
    } catch (e) {
      if (aliveRef.current) setError(e instanceof Error ? e.message : '读取张数数据失败');
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, []);

  const applyState = useCallback((next: FrameStatsStatePayload) => {
    if (aliveRef.current) setState(next);
  }, []);

  useEffect(() => {
    if (enabled) void reload();
  }, [enabled, reload]);

  return { state, scan, loading, scanLoading, error, reload, refreshState, refreshScan, applyState };
}
