/**
 * 排名计算服务
 *   计算各维度在全体数据中的百分位排名
 */
import type { AnimeEntry, Dimension, DimensionScore } from '../../src/types';
import { DEFAULT_DIMENSIONS } from '../../src/types';

/** 某维度在所有番剧中的分数分布 */
interface DimensionStats {
  /** 所有非零分数（升序排列） */
  allScores: number[];
  /** 分数→排名百分位映射 */
  percentileMap: Map<number, number>;
}

/** 每个维度的统计信息 */
type AllStats = Record<string, DimensionStats>;

/**
 * 构建所有维度的百分位映射
 * @param allAnime 全体番剧列表
 * @returns 维度 → 分数统计
 */
export function buildPercentileMap(allAnime: AnimeEntry[]): AllStats {
  const stats: AllStats = {};

  // 从数据中动态收集所有维度的分数（不再硬编码 DEFAULT_DIMENSIONS）
  const dimScores: Record<string, number[]> = {};

  for (const anime of allAnime) {
    for (const score of anime.scores) {
      if (!dimScores[score.dimensionKey]) dimScores[score.dimensionKey] = [];
      if (score.score > 0) {
        dimScores[score.dimensionKey].push(score.score);
      }
    }
  }

  // 排序并计算百分位
  for (const [dimKey, scores] of Object.entries(dimScores)) {
    scores.sort((a, b) => a - b);
    const n = scores.length;
    const percentileMap = new Map<number, number>();

    for (let i = 0; i < n; i++) {
      const percentile = n > 1 ? Math.round((i / (n - 1)) * 100) : 50;
      // 相同分数取最高百分位
      const existing = percentileMap.get(scores[i]);
      if (existing === undefined || percentile > existing) {
        percentileMap.set(scores[i], percentile);
      }
    }

    stats[dimKey] = { allScores: scores, percentileMap };
  }

  return stats;
}

/**
 * 单个分数在样本里的百分位（0-100，向上取整到整数）。
 *
 * 优先用 `buildPercentileMap` 预先算好的映射；命中不了时按插入位置插值。
 * 为什么需要兜底：详情面板编辑时分数还没写回列表，滑条拖出来的值往往不在
 * 已有样本里 —— 以前这里 `?? 0`，于是雷达图那根轴直接缩到中心（看起来像
 * 「改了分数雷达图不更新」），其实是被当成了 0 分。
 * 插值口径与建表口径一致：升序数组里第 i 个 → `round(i / (n-1) * 100)`。
 */
export function percentileForScore(dimStats: DimensionStats | undefined, score: number): number {
  if (!dimStats || !(score > 0)) return 0;
  const exact = dimStats.percentileMap.get(score);
  if (exact !== undefined) return exact;

  const scores = dimStats.allScores;
  const n = scores.length;
  if (n === 0) return 0;
  if (n === 1) return 50;

  // 二分找第一个 >= score 的下标（scores 已升序）
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (scores[mid] < score) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(100, Math.max(0, Math.round((lo / (n - 1)) * 100)));
}

/**
 * 计算某部番各维度的百分位排名
 * @param anime 目标番剧
 * @param stats 全体统计（由 buildPercentileMap 生成）
 * @returns 维度 → 百分位 (0-100)
 */
export function getPercentileScores(
  anime: AnimeEntry,
  stats: AllStats,
  dimensions?: Dimension[],
): { dimensionKey: string; label: string; percentile: number; rawScore: number }[] {
  const result: { dimensionKey: string; label: string; percentile: number; rawScore: number }[] = [];
  // 优先使用传入的模板维度，回退到 DEFAULT_DIMENSIONS（向后兼容）
  const dims = dimensions || DEFAULT_DIMENSIONS;

  for (const dim of dims) {
    const score = anime.scores.find((s) => s.dimensionKey === dim.key);
    const rawScore = score?.score ?? 0;

    // 百分位查表 + 插值兜底：编辑中的分数不在样本里时也要给出接近的位次，
    // 不能回 0（否则雷达图会缩到圆心）
    const percentile = percentileForScore(stats[dim.key], rawScore);

    result.push({
      dimensionKey: dim.key,
      label: dim.label,
      percentile,
      rawScore,
    });
  }

  return result;
}

/**
 * 按指定维度降序排列番剧
 * @param allAnime 全体番剧列表
 * @param dimKey 维度 key
 * @returns 排序后的列表（仅包含有该维度分数的条目）
 */
export function rankByDimension(allAnime: AnimeEntry[], dimKey: string): AnimeEntry[] {
  return [...allAnime]
    .filter((a) => a.scores.some((s) => s.dimensionKey === dimKey && s.score > 0))
    .sort((a, b) => {
      const sa = a.scores.find((s) => s.dimensionKey === dimKey)?.score ?? 0;
      const sb = b.scores.find((s) => s.dimensionKey === dimKey)?.score ?? 0;
      return sb - sa; // 降序
    });
}

/**
 * 获取指定维度的前N名
 */
export function getTopN(allAnime: AnimeEntry[], dimKey: string, n: number = 10): AnimeEntry[] {
  return rankByDimension(allAnime, dimKey).slice(0, n);
}
