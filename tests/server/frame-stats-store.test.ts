/**
 * server/frame-stats 的落盘与扫描单测
 *
 * 用临时 DATA_DIR，不碰真实数据；重点盯三件事：
 *   1. frame-stats.json 是唯一写入目标（不碰 Excel、不写别处）
 *   2. 记录按「模板::标题」的 key 归到番剧上，同 id 覆盖
 *   3. 扫描能把两种外部文件都读出来（实时记录 + 批量报告），坏文件不拖垮整批
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createFrameStats } from '../../server/frame-stats';
import type { FrameStatRecord } from '../../core/frame-stats';

const liveSample = {
  name: '亚托莉',
  record_time: '2026-06-06 21:44:11',
  duration_sec: 19132.74,
  total_raw_cels: 147748,
  total_filtered_cels: 67531,
  avg_fps_filtered: 3.53,
  avg_fps_raw: 7.72,
  filtering: { local_motion: 33151 },
};

const batchSample = {
  directory: 'E:/kazhumi Anime/329114_7sefun',
  duration_sec: 29061.9,
  net_cels: 143188,
  total_raw: 386778,
  net_duration_sec: 26696.5,
  avg_cels_per_sec: 5.36,
  oped_deducted_cels: 12670,
};

const record: FrameStatRecord = {
  id: 'live:2026-06-06 21:44:11:亚托莉',
  source: 'live',
  name: '亚托莉',
  recordedAt: '2026-06-06 21:44:11',
  celsPerSecond: 3.53,
  cels: 67531,
  durationSec: 19132.74,
};

let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-stats-'));
});

describe('保存 / 删除记录', () => {
  it('写进 frame-stats.json，重新实例化还读得出来', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    store.saveRecord('default::亚托莉', '亚托莉', record);

    expect(fs.existsSync(path.join(dir, 'frame-stats.json'))).toBe(true);

    const reopened = createFrameStats({ DATA_DIR: dir });
    const state = reopened.getState();
    expect(state.entries).toHaveLength(1);
    expect(state.entries[0].key).toBe('default::亚托莉');
    expect(state.entries[0].title).toBe('亚托莉');
    expect(state.entries[0].records[0].celsPerSecond).toBe(3.53);
  });

  it('同一个 id 再保存是覆盖，不是追加', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    store.saveRecord('k', 'X', record);
    store.saveRecord('k', 'X', { ...record, celsPerSecond: 3.55 });
    const entry = store.getState().entries[0];
    expect(entry.records).toHaveLength(1);
    expect(entry.records[0].celsPerSecond).toBe(3.55);
  });

  it('删掉最后一条，整部番的归档也摘掉', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    store.saveRecord('k', 'X', record);
    store.removeRecord('k', record.id);
    expect(store.getState().entries).toHaveLength(0);
  });

  it('拒绝没有名字或张数的记录', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    expect(() => store.saveRecord('k', 'X', { name: '', celsPerSecond: 1 })).toThrow();
    expect(() => store.saveRecord('k', 'X', { name: 'x' })).toThrow();
    expect(() => store.saveRecord('', 'X', record)).toThrow();
  });
});

describe('配置', () => {
  it('写进文件并回读；args 保持数组', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    store.setConfig({ exePath: 'D:/x/张数计数器.exe', args: ['--json', 'out.json'] });
    const state = createFrameStats({ DATA_DIR: dir }).getState();
    expect(state.config.exePath).toBe('D:/x/张数计数器.exe');
    expect(state.config.args).toEqual(['--json', 'out.json']);
    expect(state.discovered.exeSource).toBe('config');
  });
});

describe('扫描外部记录', () => {
  it('实时记录 + 批量报告都读得到，字段归一化正确', () => {
    const recordsPath = path.join(dir, 'cel_counter_records.json');
    fs.writeFileSync(recordsPath, JSON.stringify([liveSample]), 'utf-8');
    const reportsDir = path.join(dir, 'reports');
    fs.mkdirSync(reportsDir);
    fs.writeFileSync(
      path.join(reportsDir, '329114_7sefun_20261125_205129.json'),
      JSON.stringify(batchSample),
      'utf-8',
    );
    // 坏报告：不能被拖垮
    fs.writeFileSync(path.join(reportsDir, 'broken_20261125_205129.json'), '不是 JSON', 'utf-8');

    const store = createFrameStats({ DATA_DIR: dir });
    store.setConfig({ exePath: path.join(dir, 'counter.exe'), recordsPath, reportsDir });
    const scan = store.scan();

    expect(scan.live.count).toBe(1);
    expect(scan.reports.count).toBe(2);
    expect(scan.records).toHaveLength(2);
    const live = scan.records.find((r) => r.source === 'live')!;
    const batch = scan.records.find((r) => r.source === 'batch')!;
    expect(live.celsPerSecond).toBe(3.53);
    expect(batch.subjectId).toBe(329114);
    expect(batch.cels).toBe(143188);
  });

  it('本地番剧库绑定过同一个目录时，批量报告直接带上番剧 key', () => {
    const reportsDir = path.join(dir, 'reports');
    fs.mkdirSync(reportsDir);
    fs.writeFileSync(path.join(reportsDir, '329114_7sefun_20261125_205129.json'), JSON.stringify(batchSample), 'utf-8');
    // 与 local-library.json 的落盘形状一致：bindings[key] = { dirPaths, boundAt }
    fs.writeFileSync(path.join(dir, 'local-library.json'), JSON.stringify({
      version: 1,
      sources: [],
      bindings: {
        'default::放学后失眠的你': { dirPaths: ['E:/kazhumi Anime/329114_7sefun'], boundAt: '2026-01-01T00:00:00.000Z' },
      },
      metaCache: {},
      updatedAt: '2026-01-01T00:00:00.000Z',
    }), 'utf-8');

    const store = createFrameStats({ DATA_DIR: dir });
    store.setConfig({ exePath: path.join(dir, 'counter.exe'), recordsPath: path.join(dir, 'nope.json'), reportsDir });
    const scan = store.scan();
    const batch = scan.records.find((r) => r.source === 'batch')!;
    expect(batch.matchedKey).toBe('default::放学后失眠的你');
  });

  it('路径不存在时返回空结果和错误说明，而不是抛异常', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    store.setConfig({ exePath: path.join(dir, 'nope.exe'), recordsPath: path.join(dir, 'nope.json'), reportsDir: path.join(dir, 'nope') });
    const scan = store.scan();
    expect(scan.records).toHaveLength(0);
    expect(scan.live.error).toBeTruthy();
    expect(scan.reports.error).toBeTruthy();
  });
});

describe('启动', () => {
  it('配置的程序不存在时给出可读的错误，且不会真的去 spawn', () => {
    const store = createFrameStats({ DATA_DIR: dir });
    const missing = path.join(dir, '没有这个程序.exe');
    store.setConfig({ exePath: missing });
    const result = store.launch();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('程序不存在');
  });
});
