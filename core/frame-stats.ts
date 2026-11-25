/**
 * core/frame-stats — 「张数」检测记录的纯逻辑（解析 / 归一化 / 汇总 / 匹配）
 *
 * 张数（作画枚数/秒）不是 AnimeDiary 自己算出来的：它来自外部「张数计数器」
 * （ZSJC，https://github.com/Re02VClife/ZSJC）。本文件只负责把那个程序吐出的
 * JSON 变成应用能用的形状，**不碰文件系统、不启动进程** —— 那两件事在
 * `server/frame-stats.ts`，这样解析口径可以单测，前端也能复用同一个类型。
 *
 * 目前认两种来源：
 *   1. 实时运行记录 `cel_counter_records.json`（顶层数组，每保存一次追加一条）
 *   2. 整季批量报告 `reports/<subjectId>_<来源站>_<时间戳>.json`（kazumi 缓存扫描）
 *
 * 两个口径必须分清，混用会让「20 分钟的一集」和「3 小时的全季」没法同列比较：
 *   - `celsPerSecond` = **净张/秒**（扣掉 OP/ED 后），写进 Excel「张数」列的就是它
 *     （live: `avg_fps_filtered`，batch: `avg_cels_per_sec`）
 *   - `cels` = 整段检测出来的净张数（live: `total_filtered_cels`，batch: `net_cels`）
 *
 * 解析刻意写得宽松（`avg_fps_filtered` / `cels_per_second` / `avg_cels_per_sec`
 * 都认）：这就是留给「换一个检测器」的对接面 —— 只要它能写出这几个字段，
 * 不必改这个文件。
 */
import { round2 } from './math';
import { animeKeyFor, normalizeForMatch, titleVariants } from './music-links';

/** 落盘格式版本（server/frame-stats.ts 写 frame-stats.json 时带上） */
export const FRAME_STATS_VERSION = 1;

export type FrameStatSource = 'live' | 'batch';

/** 一条检测记录（两种来源归一化后的形状） */
export interface FrameStatRecord {
  /** 稳定 id：live 用「时间+名字」，batch 用报告文件名 —— 重复导入靠它去重 */
  id: string;
  source: FrameStatSource;
  /** 记录名（live 是用户自己起的名字，batch 是报告目录名） */
  name: string;
  /** 记录时间，本地时间 `YYYY-MM-DD HH:mm:ss`（同格式才能直接字典序排） */
  recordedAt: string;
  /** 净张/秒 —— 就是 Excel「张数」列的值 */
  celsPerSecond: number;
  /** 原始（未过滤运镜/重复帧）张/秒 */
  rawCelsPerSecond?: number;
  /** 净张数（整段） */
  cels: number;
  /** 原始张数（整段） */
  rawCels?: number;
  /** 检测覆盖的时长（秒） */
  durationSec: number;
  /** 扣掉 OP/ED 后的有效时长（批量报告才有） */
  effectiveSec?: number;
  /** 被 OP/ED 扣掉的张数 / 时长 */
  opedDeductedCels?: number;
  opedDeductedTime?: number;
  /** 批量报告目录名里的 Bangumi subject id（`329114_7sefun` → 329114） */
  subjectId?: number;
  /** 来源：实时记录文件或报告文件名（只留基名，便于跨机器阅读） */
  sourceFile?: string;
  /** 批量报告的番剧目录（kazumi 缓存路径，便于去重时认出是同一部番） */
  dirPath?: string;
  /**
   * 服务端扫描时顺手对上的番剧 key（来自本机「本地番剧库」的目录绑定）。
   * 批量报告目录就是 kazumi 缓存目录，而那个目录恰好已经绑定到某部番 ——
   * 这条线索比猜名字可靠得多，所以由服务端算好、前端直接信。
   */
  matchedKey?: string;
  /** 过滤明细（各规则各拦了多少张） */
  filtering?: Record<string, number>;
  /** 用户备注 */
  note?: string;
}

/** 计数器对接配置（「留接口」的全部内容：可执行文件 + 两个 JSON 位置） */
export interface FrameStatConfig {
  /** 计数器程序；`.lnk` / `.bat` / `.cmd` 也接受（用 `cmd /c start` 打开） */
  exePath: string;
  /** 启动参数（不同检测器可以带自己的 CLI 参数，例如 `["--json", "out.json"]`） */
  args: string[];
  /** 实时记录 JSON；空 = 按程序目录自动找 */
  recordsPath: string;
  /** 批量报告目录；空 = 按程序目录自动找 */
  reportsDir: string;
}

/** 某部番保存下来的记录（key 与音乐/本地库同一套「模板::标题」身份） */
export interface FrameStatAnimeEntry {
  key: string;
  title?: string;
  /** 最新在前 */
  records: FrameStatRecord[];
  updatedAt: string;
}

/** frame-stats.json 的落盘形状 */
export interface FrameStatsFile {
  version: number;
  config: FrameStatConfig;
  byAnime: Record<string, FrameStatAnimeEntry>;
  updatedAt: string;
}

/** 一组记录（或一组张数）的汇总口径 */
export interface FrameStatsSummary {
  count: number;
  /** 平均净张/秒 */
  mean: number;
  median: number;
  max: number;
  min: number;
  /** 净张数合计 */
  totalCels: number;
  /** 检测时长合计（秒） */
  totalDurationSec: number;
}

export function emptyFrameStatConfig(): FrameStatConfig {
  return { exePath: '', args: [], recordsPath: '', reportsDir: '' };
}

export function emptyFrameStatsFile(): FrameStatsFile {
  return {
    version: FRAME_STATS_VERSION,
    config: emptyFrameStatConfig(),
    byAnime: {},
    updatedAt: new Date(0).toISOString(),
  };
}

// ── 小工具（不引 lodash，几个判断够了）────────────────────

function asStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** 数字字段：只认有限数，`null` / `''` / `'3.5'` 都按「没有」或数字处理 */
function asNum(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function firstNum(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = asNum(v);
    if (n !== undefined) return n;
  }
  return undefined;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地时间 `YYYY-MM-DD HH:mm:ss`（不用 toISOString：记录时间按用户所在时区读起来才对） */
export function formatLocalTime(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 传进来的时间串已经是 `YYYY-MM-DD HH:mm:ss` 就原样用，否则尽量解析 */
function normalizeTimeText(v: unknown): string {
  const text = asStr(v);
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) return text;
  if (text) {
    const d = new Date(text);
    if (!Number.isNaN(d.getTime())) return formatLocalTime(d);
  }
  return '';
}

function baseName(p: string): string {
  const parts = p.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

function takesNumbers(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const out: Record<string, number> = {};
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    const n = asNum(raw);
    if (n !== undefined) out[k] = n;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ── 解析：实时运行记录 ───────────────────────────────────

/**
 * 解析一条实时记录。
 * 没名字、或者净张/秒不是正数的直接丢掉 —— 那种记录通常是「刚点开始就保存」，
 * 放进列表里只会让人以为检测失败。
 */
export function parseLiveRecord(raw: unknown): FrameStatRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;

  const name = asStr(o.name) || asStr(o.title);
  const celsPerSecond = firstNum(o.avg_fps_filtered, o.cels_per_second, o.avg_cels_per_sec, o.cps);
  if (!name || celsPerSecond === undefined || celsPerSecond <= 0) return null;

  const durationSec = firstNum(o.duration_sec, o.duration) ?? 0;
  const cels = firstNum(o.total_filtered_cels, o.net_cels, o.cels)
    ?? Math.round(celsPerSecond * durationSec);

  const startTs = firstNum(o.start_timestamp);
  const recordedAt = normalizeTimeText(o.record_time)
    || normalizeTimeText(o.recorded_at)
    || (startTs !== undefined ? formatLocalTime(new Date(startTs * 1000)) : formatLocalTime(new Date()));

  const rawFps = firstNum(o.avg_fps_raw);
  const rawCels = firstNum(o.total_raw_cels, o.total_raw);
  const oped = o.oped && typeof o.oped === 'object' ? o.oped as Record<string, unknown> : undefined;

  return {
    id: `live:${recordedAt}:${name}`,
    source: 'live',
    name,
    recordedAt,
    celsPerSecond: round2(celsPerSecond),
    rawCelsPerSecond: rawFps !== undefined ? round2(rawFps) : undefined,
    cels: Math.round(cels),
    rawCels: rawCels !== undefined ? Math.round(rawCels) : undefined,
    durationSec: round2(durationSec),
    opedDeductedCels: firstNum(oped?.total_deducted_cels),
    opedDeductedTime: firstNum(oped?.total_deducted_time),
    filtering: takesNumbers(o.filtering),
    sourceFile: undefined,
  };
}

/** 解析实时记录文件（顶层数组；也容忍 `{ records: [...] }` 这种包一层） */
export function parseLiveRecordsJson(raw: unknown): FrameStatRecord[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { records?: unknown })?.records)
      ? (raw as { records: unknown[] }).records
      : [];
  const out: FrameStatRecord[] = [];
  for (const item of list) {
    const rec = parseLiveRecord(item);
    if (rec) out.push(rec);
  }
  return sortFrameRecords(out);
}

// ── 解析：批量报告 ───────────────────────────────────────

/**
 * 解析一份批量报告。
 * 文件名带时间戳（`329114_7sefun_20261125_205129.json`），目录名带 Bangumi subject id，
 * 两样都是「绑定到番剧」时要用的线索，所以都解析出来。
 */
export function parseBatchReport(raw: unknown, fileName: string): FrameStatRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;

  const dirPath = asStr(o.directory);
  const reportBase = baseName(fileName).replace(/\.json$/i, '');
  const dirName = dirPath ? baseName(dirPath) : reportBase.replace(/_\d{8}_\d{6}$/i, '');
  const celsPerSecond = firstNum(o.avg_cels_per_sec, o.avg_fps_filtered, o.cels_per_second);
  if (!dirName || celsPerSecond === undefined || celsPerSecond <= 0) return null;

  const subjectIdMatch = /^(\d+)[_-]/.exec(dirName);
  const timeMatch = /[_\-](\d{8})[_\-](\d{6})/.exec(reportBase);
  const recordedAt = timeMatch
    ? `${timeMatch[1].slice(0, 4)}-${timeMatch[1].slice(4, 6)}-${timeMatch[1].slice(6, 8)} `
      + `${timeMatch[2].slice(0, 2)}:${timeMatch[2].slice(2, 4)}:${timeMatch[2].slice(4, 6)}`
    : normalizeTimeText(o.recorded_at) || formatLocalTime(new Date());

  const durationSec = firstNum(o.duration_sec, o.duration) ?? 0;
  const cels = firstNum(o.net_cels, o.total_cels, o.total_filtered_cels)
    ?? Math.round(celsPerSecond * durationSec);

  return {
    id: `batch:${baseName(fileName)}`,
    source: 'batch',
    name: dirName,
    recordedAt,
    celsPerSecond: round2(celsPerSecond),
    rawCelsPerSecond: undefined,
    cels: Math.round(cels),
    rawCels: firstNum(o.total_raw) !== undefined ? Math.round(firstNum(o.total_raw)!) : undefined,
    durationSec: round2(durationSec),
    effectiveSec: firstNum(o.net_duration_sec) !== undefined ? round2(firstNum(o.net_duration_sec)!) : undefined,
    opedDeductedCels: firstNum(o.oped_deducted_cels),
    opedDeductedTime: firstNum(o.oped_deducted_time),
    subjectId: subjectIdMatch ? Number(subjectIdMatch[1]) : undefined,
    sourceFile: baseName(fileName),
    dirPath: dirPath || undefined,
    filtering: takesNumbers(o.filtering),
  };
}

// ── 排序 / 增删 / 汇总 ───────────────────────────────────

/** 记录时间倒序；同一时间按名字排（保证列表稳定，不会每次刷新跳位置） */
export function sortFrameRecords(records: FrameStatRecord[]): FrameStatRecord[] {
  return [...records].sort((a, b) => {
    if (a.recordedAt !== b.recordedAt) return a.recordedAt < b.recordedAt ? 1 : -1;
    return a.name.localeCompare(b.name, 'zh');
  });
}

/** 保存一条记录到某部番（同 id 覆盖，最新在前） */
export function upsertAnimeFrameRecord(
  entry: FrameStatAnimeEntry | undefined,
  params: { key: string; title?: string; record: FrameStatRecord; now?: string },
): FrameStatAnimeEntry {
  const kept = (entry?.records || []).filter((r) => r.id !== params.record.id);
  return {
    key: params.key,
    title: params.title || entry?.title,
    records: sortFrameRecords([params.record, ...kept]),
    updatedAt: params.now || new Date().toISOString(),
  };
}

/** 从某部番里删掉一条记录；删空返回 undefined（由调用方决定是否整条摘掉） */
export function removeAnimeFrameRecord(
  entry: FrameStatAnimeEntry | undefined,
  recordId: string,
  now?: string,
): FrameStatAnimeEntry | undefined {
  if (!entry) return undefined;
  const records = entry.records.filter((r) => r.id !== recordId);
  if (records.length === 0) return undefined;
  return { ...entry, records, updatedAt: now || new Date().toISOString() };
}

/** 写进 Excel「张数」列的值：净张/秒取两位（与界面上的 InputNumber 精度一致） */
export function frameCountFromRecord(record: FrameStatRecord): number {
  return round2(record.celsPerSecond);
}

/** 汇总一组张数（张/秒）。空数组时全部为 0，避免 NaN 渗进界面 */
export function summarizeCelsPerSecond(values: number[]): FrameStatsSummary {
  const valid = values.filter((v) => Number.isFinite(v) && v > 0);
  if (valid.length === 0) {
    return { count: 0, mean: 0, median: 0, max: 0, min: 0, totalCels: 0, totalDurationSec: 0 };
  }
  const sorted = [...valid].sort((a, b) => a - b);
  const sum = valid.reduce((acc, v) => acc + v, 0);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    count: valid.length,
    mean: round2(sum / valid.length),
    median: round2(median),
    max: round2(sorted[sorted.length - 1]),
    min: round2(sorted[0]),
    totalCels: 0,
    totalDurationSec: 0,
  };
}

/** 汇总一组记录：张数口径 + 总张数 / 总时长 */
export function summarizeRecords(records: FrameStatRecord[]): FrameStatsSummary {
  const base = summarizeCelsPerSecond(records.map((r) => r.celsPerSecond));
  base.totalCels = Math.round(records.reduce((acc, r) => acc + r.cels, 0));
  base.totalDurationSec = Math.round(records.reduce((acc, r) => acc + r.durationSec, 0));
  return base;
}

// ── 与本番的匹配（保存记录时默认选中哪条）──────────────────

/**
 * 从「绑定链接」里抠 Bangumi subject id。
 *
 * Excel 没有专门存 Bangumi ID 的列（`bangumiId` 只在搜索添加那一次存在于内存里），
 * 但很多人把 `https://bgm.tv/subject/365437` 贴在了「绑定链接」里 ——
 * 对批量报告来说这是唯一能直接对上号的线索，值得单拎出来。
 */
export function subjectIdFromLink(link?: string | null): number | undefined {
  const text = String(link || '');
  if (!text) return undefined;
  const m = /(?:bgm\.tv|bangumi\.tv)\/subject\/(\d+)/i.exec(text);
  if (!m) return undefined;
  const id = Number(m[1]);
  return Number.isFinite(id) && id > 0 ? id : undefined;
}

/** 记录与本番的匹配度，0 = 没关系。 */
export function scoreRecordMatch(
  record: Pick<FrameStatRecord, 'name' | 'subjectId' | 'matchedKey'>,
  anime: {
    title?: string; titleJa?: string; searchAlias?: string; bangumiId?: number;
    templateId?: string; link?: string;
  } | null | undefined,
): number {
  if (!anime) return 0;
  // 1. 服务端已经用「本地番剧库目录绑定」对上了：最硬的证据
  if (record.matchedKey && anime.title && record.matchedKey === animeKeyFor(anime)) return 1;
  if (record.subjectId) {
    // 2. Bangumi ID 相等（内存里的 bangumiId，或从绑定链接里抠出来的 subject id）
    const id = Number(anime.bangumiId) || subjectIdFromLink(anime.link);
    if (id && id === Number(record.subjectId)) return 1;
  }
  // 3. 名字完全等于番名 / 日文名 / 检索别名的某个变体
  const recName = normalizeForMatch(record.name);
  if (!recName) return 0;
  const variants = titleVariants(anime)
    .map((v) => normalizeForMatch(v))
    .filter((v) => v.length >= 2);
  if (variants.length === 0) return 0;
  if (variants.some((v) => v === recName)) return 0.9;
  // 4. 名字包含番名（或反过来）
  if (variants.some((v) => recName.includes(v) || v.includes(recName))) return 0.6;
  return 0;
}

/** 找出最匹配的一条记录（同分取最新）；全都没匹配上返回 undefined */
export function bestRecordMatch(
  records: FrameStatRecord[],
  anime: Parameters<typeof scoreRecordMatch>[1],
): FrameStatRecord | undefined {
  let best: FrameStatRecord | undefined;
  let bestScore = 0;
  for (const record of sortFrameRecords(records)) {
    const score = scoreRecordMatch(record, anime);
    if (score > bestScore) {
      best = record;
      bestScore = score;
    }
  }
  return best;
}
