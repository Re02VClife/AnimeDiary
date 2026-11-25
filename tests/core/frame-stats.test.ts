/**
 * core/frame-stats 的单测
 *
 * 样本直接取自本机「张数计数器」真实产出的两条记录：
 *   - 实时记录：亚托莉（3 小时多的整季，净 3.53 张/秒）
 *   - 批量报告：329114_7sefun（kazumi 缓存，20 段，净 5.36 张/秒）
 * 用真实数据做夹具，才能盯住「avg_fps_filtered / avg_cels_per_sec」这类
 * 字段名不同、语义相同的坑。
 */
import { describe, it, expect } from 'vitest';
import {
  bestRecordMatch,
  frameCountFromRecord,
  parseBatchReport,
  parseLiveRecord,
  parseLiveRecordsJson,
  removeAnimeFrameRecord,
  scoreRecordMatch,
  sortFrameRecords,
  subjectIdFromLink,
  summarizeCelsPerSecond,
  summarizeRecords,
  upsertAnimeFrameRecord,
  formatLocalTime,
} from '../../core/frame-stats';
import type { FrameStatRecord } from '../../core/frame-stats';

const liveSample = {
  name: '亚托莉',
  record_time: '2026-06-06 21:44:11',
  start_timestamp: 1780728691.6190054,
  end_timestamp: 1780753451.0917897,
  duration_sec: 19132.74,
  total_raw_cels: 147748,
  total_filtered_cels: 67531,
  filtering: { translation: 24428, optical_flow: 10132, hash: 6713, still: 4411, local_motion: 33151, zoom: 1514, other: 0 },
  oped: { total_deducted_cels: 0, total_deducted_time: 0.0, segments: [] },
  avg_fps_filtered: 3.53,
  avg_fps_raw: 7.72,
};

const batchSample = {
  directory: 'E:/kazhumi Anime/329114_7sefun',
  segments: 20,
  duration_sec: 29061.9,
  total_raw: 386778,
  total_cels: 155858,
  net_cels: 143188,
  oped_deducted_cels: 12670,
  oped_deducted_time: 2365.4,
  net_duration_sec: 26696.5,
  avg_cels_per_sec: 5.36,
  filtering: { translation: 137671, optical_flow: 11628, hash: 17364, still: 3734, local: 56031, zoom: 5225, other: 0 },
};

describe('parseLiveRecord', () => {
  it('把实时记录归一化成「净张/秒 + 净张数」两个口径', () => {
    const rec = parseLiveRecord(liveSample)!;
    expect(rec).toBeTruthy();
    expect(rec.source).toBe('live');
    expect(rec.name).toBe('亚托莉');
    expect(rec.celsPerSecond).toBe(3.53);
    expect(rec.rawCelsPerSecond).toBe(7.72);
    expect(rec.cels).toBe(67531);
    expect(rec.rawCels).toBe(147748);
    expect(rec.durationSec).toBe(19132.74);
    expect(rec.recordedAt).toBe('2026-06-06 21:44:11');
    expect(rec.id).toBe('live:2026-06-06 21:44:11:亚托莉');
    expect(rec.filtering?.local_motion).toBe(33151);
  });

  it('没名字或净张/秒不是正数的记录直接丢掉', () => {
    expect(parseLiveRecord({ avg_fps_filtered: 3 })).toBeNull();
    expect(parseLiveRecord({ name: '空记录', avg_fps_filtered: 0 })).toBeNull();
    expect(parseLiveRecord(null)).toBeNull();
  });

  it('认通用字段名（换检测器时用得上）', () => {
    const rec = parseLiveRecord({ name: 'Other', cels_per_second: 4.2, duration: 60, cels: 252 })!;
    expect(rec.celsPerSecond).toBe(4.2);
    expect(rec.cels).toBe(252);
    expect(rec.durationSec).toBe(60);
  });

  it('没有 record_time 时用 start_timestamp 换算本地时间', () => {
    const rec = parseLiveRecord({ name: 'X', avg_fps_filtered: 1.5, start_timestamp: 1780728691 })!;
    expect(rec.recordedAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });
});

describe('parseLiveRecordsJson', () => {
  it('顶层数组和 { records: [] } 都认', () => {
    expect(parseLiveRecordsJson([liveSample])).toHaveLength(1);
    expect(parseLiveRecordsJson({ records: [liveSample] })).toHaveLength(1);
    expect(parseLiveRecordsJson({ nope: 1 })).toHaveLength(0);
    expect(parseLiveRecordsJson('不是 JSON')).toHaveLength(0);
  });

  it('按记录时间倒序', () => {
    const older = { ...liveSample, name: '旧', record_time: '2026-06-01 10:00:00', avg_fps_filtered: 2 };
    const newer = { ...liveSample, name: '新', record_time: '2026-06-09 10:00:00', avg_fps_filtered: 2 };
    expect(parseLiveRecordsJson([older, newer]).map((r) => r.name)).toEqual(['新', '旧']);
  });
});

describe('parseBatchReport', () => {
  it('从目录名解析 Bangumi subject id、从文件名解析时间戳', () => {
    const rec = parseBatchReport(batchSample, '329114_7sefun_20261125_205129.json')!;
    expect(rec.source).toBe('batch');
    expect(rec.subjectId).toBe(329114);
    expect(rec.name).toBe('329114_7sefun');
    expect(rec.recordedAt).toBe('2026-11-25 20:51:29');
    expect(rec.celsPerSecond).toBe(5.36);
    expect(rec.cels).toBe(143188);
    expect(rec.rawCels).toBe(386778);
    expect(rec.durationSec).toBe(29061.9);
    expect(rec.effectiveSec).toBe(26696.5);
    expect(rec.opedDeductedCels).toBe(12670);
    expect(rec.id).toBe('batch:329114_7sefun_20261125_205129.json');
    expect(rec.dirPath).toBe('E:/kazhumi Anime/329114_7sefun');
  });

  it('没有 avg_cels_per_sec 的坏报告丢掉', () => {
    expect(parseBatchReport({ directory: 'E:/x/1_site' }, 'a.json')).toBeNull();
  });
});

describe('保存 / 删除记录', () => {
  const a = parseLiveRecord(liveSample)!;
  const b: FrameStatRecord = { ...a, id: 'live:2', name: '另一条', recordedAt: '2026-06-07 00:00:00' };

  it('同 id 覆盖而不是追加', () => {
    const entry = upsertAnimeFrameRecord(undefined, { key: 'default::亚托莉', record: a, now: 'now' });
    const again = upsertAnimeFrameRecord(entry, { key: 'default::亚托莉', record: { ...a, celsPerSecond: 3.55 }, now: 'now2' });
    expect(again.records).toHaveLength(1);
    expect(again.records[0].celsPerSecond).toBe(3.55);
    expect(again.title).toBeUndefined();
  });

  it('最新在前', () => {
    let entry = upsertAnimeFrameRecord(undefined, { key: 'k', record: a, now: 'n' });
    entry = upsertAnimeFrameRecord(entry, { key: 'k', record: b, now: 'n' });
    expect(entry.records.map((r) => r.name)).toEqual(['另一条', '亚托莉']);
  });

  it('删掉最后一条时整条摘掉', () => {
    const entry = upsertAnimeFrameRecord(undefined, { key: 'k', record: a, now: 'n' });
    expect(removeAnimeFrameRecord(entry, a.id)).toBeUndefined();
  });
});

describe('汇总', () => {
  it('空数组不出 NaN', () => {
    expect(summarizeCelsPerSecond([])).toEqual({
      count: 0, mean: 0, median: 0, max: 0, min: 0, totalCels: 0, totalDurationSec: 0,
    });
  });

  it('均值 / 中位数 / 极值按两位取整', () => {
    const s = summarizeCelsPerSecond([3, 5, 9]);
    expect(s.count).toBe(3);
    expect(s.mean).toBe(5.67);
    expect(s.median).toBe(5);
    expect(s.max).toBe(9);
    expect(s.min).toBe(3);
  });

  it('偶数个取中间两个的均值', () => {
    expect(summarizeCelsPerSecond([2, 4]).median).toBe(3);
  });

  it('记录汇总把净张数与时长加起来', () => {
    const a = parseLiveRecord(liveSample)!;
    const b = parseBatchReport(batchSample, '329114_7sefun_20261125_205129.json')!;
    const s = summarizeRecords([a, b]);
    expect(s.count).toBe(2);
    expect(s.totalCels).toBe(67531 + 143188);
    expect(s.totalDurationSec).toBe(Math.round(19132.74 + 29061.9));
  });
});

describe('与本番的匹配', () => {
  const anime = { title: '放学后失眠的你', titleJa: '君は放課後インソムニア', searchAlias: '放课后失眠的你', bangumiId: 365437 };

  it('Bangumi ID 相等最可信', () => {
    const rec = parseBatchReport({ ...batchSample, directory: 'E:/l/365437_aafun' }, '365437_aafun_20261123_171052.json')!;
    expect(scoreRecordMatch(rec, anime)).toBe(1);
  });

  it('Excel 没存 ID 时，从「绑定链接」里抠出的 subject id 同样算数', () => {
    const noId = { title: '放学后失眠的你', link: 'https://bgm.tv/subject/365437' };
    const rec = parseBatchReport({ ...batchSample, directory: 'E:/l/365437_aafun' }, '365437_aafun_20261123_171052.json')!;
    expect(scoreRecordMatch(rec, noId)).toBe(1);
    expect(subjectIdFromLink('https://bgm.tv/subject/365437?from=search')).toBe(365437);
    expect(subjectIdFromLink('https://www.bilibili.com/bangumi/play/ss123')).toBeUndefined();
  });

  it('服务端已用本地库目录绑定对上的 key 直接算满匹配', () => {
    const rec = { name: '随便什么名字', matchedKey: 'default::放学后失眠的你' };
    expect(scoreRecordMatch(rec, anime)).toBe(1);
    expect(scoreRecordMatch({ name: '随便什么名字', matchedKey: 'default::别的番' }, anime)).toBe(0);
  });

  it('名字完全等于番名 / 别名 → 0.9', () => {
    expect(scoreRecordMatch({ name: '放学后失眠的你' }, anime)).toBe(0.9);
    expect(scoreRecordMatch({ name: '放课后失眠的你' }, anime)).toBe(0.9);
  });

  it('名字包含番名 → 0.6，完全无关 → 0', () => {
    expect(scoreRecordMatch({ name: '放学后失眠的你 第2季' }, anime)).toBe(0.6);
    expect(scoreRecordMatch({ name: '无职转生' }, anime)).toBe(0);
  });

  it('多个候选里挑分最高的；同分取最新', () => {
    const older = parseLiveRecord({ ...liveSample, name: '放学后失眠的你', record_time: '2026-06-01 10:00:00' })!;
    const newer = parseLiveRecord({ ...liveSample, name: '放学后失眠的你', record_time: '2026-06-09 10:00:00' })!;
    const other = parseLiveRecord({ ...liveSample, name: '别的番' })!;
    expect(bestRecordMatch([older, other, newer], anime)?.recordedAt).toBe('2026-06-09 10:00:00');
    expect(bestRecordMatch([other], anime)).toBeUndefined();
  });
});

describe('杂项', () => {
  it('写进 Excel 的张数取两位', () => {
    expect(frameCountFromRecord({ celsPerSecond: 3.534 } as FrameStatRecord)).toBe(3.53);
  });

  it('本地时间格式化不补错位', () => {
    expect(formatLocalTime(new Date(2026, 0, 5, 3, 4, 9))).toBe('2026-01-05 03:04:09');
  });

  it('排序稳定：同一时间按名字', () => {
    const list: FrameStatRecord[] = [
      { ...parseLiveRecord(liveSample)!, id: 'b', name: 'B' },
      { ...parseLiveRecord(liveSample)!, id: 'a', name: 'A' },
    ];
    expect(sortFrameRecords(list).map((r) => r.id)).toEqual(['a', 'b']);
  });
});
