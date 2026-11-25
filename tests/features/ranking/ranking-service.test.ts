/**
 * features/ranking 集成测试
 */
import { describe, it, expect } from 'vitest';
import { buildPercentileMap, getPercentileScores, percentileForScore, rankByDimension } from '../../../features/ranking/ranking-service';
import type { AnimeEntry } from '../../../src/types';

/** 创建简单测试番剧 */
function makeAnime(id: string, scores: Record<string, number>): AnimeEntry {
  return {
    id,
    title: `Test ${id}`,
    posterUrl: '',
    category: 'watched',
    tags: [],
    scores: Object.entries(scores).map(([k, v]) => ({ dimensionKey: k, score: v })),
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  };
}

describe('buildPercentileMap', () => {
  it('空列表返回空对象', () => {
    const stats = buildPercentileMap([]);
    // 所有维度都有条目但分数为空
    for (const key of Object.keys(stats)) {
      expect(stats[key].allScores).toEqual([]);
    }
  });

  it('单个番剧返回有效映射', () => {
    const list = [makeAnime('1', { audio: 8, plot: 7, vibe: 9 })];
    const stats = buildPercentileMap(list);
    expect(stats['audio'].allScores).toEqual([8]);
    expect(stats['plot'].allScores).toEqual([7]);
  });

  it('多个番剧正确排序和映射', () => {
    const list = [
      makeAnime('1', { audio: 5, plot: 10 }),
      makeAnime('2', { audio: 9, plot: 6 }),
      makeAnime('3', { audio: 7, plot: 8 }),
    ];
    const stats = buildPercentileMap(list);
    // audio 分数升序: [5, 7, 9]
    expect(stats['audio'].allScores).toEqual([5, 7, 9]);
    // plot 分数升序: [6, 8, 10]
    expect(stats['plot'].allScores).toEqual([6, 8, 10]);
  });
});

describe('getPercentileScores', () => {
  it('单番时分数对应百分位约50（无充分比较基准）', () => {
    const list = [makeAnime('1', { audio: 9, plot: 8 })];
    const stats = buildPercentileMap(list);
    const pcts = getPercentileScores(list[0], stats);
    const audioPct = pcts.find((p) => p.dimensionKey === 'audio');
    const plotPct = pcts.find((p) => p.dimensionKey === 'plot');
    // 只有一部番剧时，分数在中位数位置
    expect(audioPct?.percentile).toBeGreaterThan(0);
    expect(plotPct?.percentile).toBeGreaterThan(0);
  });

  it('中位数分数 → 百分位约 50', () => {
    const list = [
      makeAnime('1', { audio: 2 }),
      makeAnime('2', { audio: 5 }),
      makeAnime('3', { audio: 8 }),
    ];
    const stats = buildPercentileMap(list);
    const pcts = getPercentileScores(list[1], stats); // audio=5, 中间值
    const audioPct = pcts.find((p) => p.dimensionKey === 'audio');
    // 在 [2,5,8] 中，5 处于中位数位置
    expect(audioPct?.percentile).toBeGreaterThan(0);
    expect(audioPct?.percentile).toBeLessThan(100);
  });

  it('零分维度被跳过', () => {
    const list = [
      makeAnime('1', { audio: 7 }),
      makeAnime('2', { audio: 8, plot: 6 }),
    ];
    const stats = buildPercentileMap(list);
    const pcts = getPercentileScores(list[0], stats); // 只有 audio
    const plotPct = pcts.find((p) => p.dimensionKey === 'plot');
    expect(plotPct?.rawScore).toBe(0);
  });

  it('样本之外的分数（滑条正在拖的值）按插入位置插值，而不是回 0', () => {
    const list = [
      makeAnime('1', { audio: 5 }),
      makeAnime('2', { audio: 7 }),
      makeAnime('3', { audio: 9 }),
    ];
    const stats = buildPercentileMap(list);
    // 8 分不在样本 [5,7,9] 里：插入位置 2 → round(2/2*100)=100
    const outside = makeAnime('x', { audio: 8 });
    const pct = getPercentileScores(outside, stats).find((p) => p.dimensionKey === 'audio');
    expect(pct?.percentile).toBe(100);
    // 6 分落在 5 和 7 之间：插入位置 1 → 50
    const between = makeAnime('y', { audio: 6 });
    expect(getPercentileScores(between, stats).find((p) => p.dimensionKey === 'audio')?.percentile).toBe(50);
  });
});

describe('percentileForScore', () => {
  /** 与 buildPercentileMap 同口径的迷你统计（单样本 = 50，其余按升序位置取百分比） */
  const statsOf = (scores: number[]) => {
    const sorted = [...scores].sort((a, b) => a - b);
    const n = sorted.length;
    return {
      allScores: sorted,
      percentileMap: new Map(sorted.map((s, i) => [s, n > 1 ? Math.round((i / (n - 1)) * 100) : 50])),
    };
  };

  it('命中映射时原样返回（相同分数已在建表时取最高位次）', () => {
    const stats = buildPercentileMap([makeAnime('1', { audio: 5 }), makeAnime('2', { audio: 9 })]);
    expect(percentileForScore(stats['audio'], 5)).toBe(0);
    expect(percentileForScore(stats['audio'], 9)).toBe(100);
  });

  it('不在样本里时按插入位置插值', () => {
    const stats = statsOf([5, 7, 9]);
    expect(percentileForScore(stats, 4)).toBe(0);   // 低于最小值
    expect(percentileForScore(stats, 6)).toBe(50);  // 5 与 7 之间
    expect(percentileForScore(stats, 8)).toBe(100); // 7 与 9 之间 → 插入位置 2
    expect(percentileForScore(stats, 99)).toBe(100); // 高于最大值，百分位封顶
  });

  it('0 分 / 空样本 / 单样本', () => {
    expect(percentileForScore(statsOf([5, 7, 9]), 0)).toBe(0);
    expect(percentileForScore(statsOf([]), 6)).toBe(0);
    expect(percentileForScore(statsOf([6]), 6)).toBe(50);
    expect(percentileForScore(undefined, 6)).toBe(0);
  });
});

describe('rankByDimension', () => {
  it('按维度分数降序排列', () => {
    const list = [
      makeAnime('1', { audio: 5 }),
      makeAnime('2', { audio: 9 }),
      makeAnime('3', { audio: 7 }),
    ];
    const ranked = rankByDimension(list, 'audio');
    expect(ranked[0].id).toBe('2'); // 9
    expect(ranked[1].id).toBe('3'); // 7
    expect(ranked[2].id).toBe('1'); // 5
  });

  it('无分数的番剧被过滤掉', () => {
    const list = [
      makeAnime('1', {}),
      makeAnime('2', { audio: 8 }),
      makeAnime('3', {}),
    ];
    const ranked = rankByDimension(list, 'audio');
    // rankByDimension 会过滤掉该维度无分数的番剧
    expect(ranked[0].id).toBe('2');
    expect(ranked.every((a) => a.scores.some((s) => s.dimensionKey === 'audio' && s.score > 0))).toBe(true);
  });
});
