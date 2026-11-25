/**
 * features/frame-stats/format — 张数面板共用的小格式化
 *
 * 「张数」不是一个普通的评分：它带单位（张/秒）、量级能从 0.5 到 9，
 * 总张数能到几十万。统一在这里格式化，免得两个面板各写一套四舍五入。
 */

/** 张数（张/秒）：固定两位，缺省用破折号 */
export function fmtCels(v?: number | null): string {
  if (v === undefined || v === null || !Number.isFinite(v) || v <= 0) return '—';
  return v.toFixed(2);
}

/** 整数计数：67,531 */
export function fmtCount(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return '—';
  return Math.round(n).toLocaleString('zh-CN');
}

/** 时长：190 分钟 / 3.2 小时 */
export function fmtDuration(sec?: number | null): string {
  if (sec === undefined || sec === null || !Number.isFinite(sec) || sec <= 0) return '—';
  if (sec >= 3600) return `${(sec / 3600).toFixed(1)} 小时`;
  return `${Math.round(sec / 60)} 分钟`;
}

/** 记录时间：只显示到分钟，列表里省一点宽度 */
export function fmtTime(text?: string | null): string {
  const s = String(text || '');
  if (!s) return '—';
  return s.length >= 16 ? s.slice(0, 16) : s;
}

/** 来源标签文案 */
export function sourceLabel(source: 'live' | 'batch'): string {
  return source === 'batch' ? '整季报告' : '实时记录';
}
