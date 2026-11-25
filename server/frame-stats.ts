/**
 * server/frame-stats — 张数检测的对接层：落盘 / 扫描外部记录 / 启动计数器
 *
 * 只写 `{DATA_DIR}/frame-stats.json`，**绝不碰 Excel**：
 * 检测记录属于「本机跑出来的原始数据」，Excel 的「张数」列只存一个摘要值，
 * 写回 Excel 走前端现有的保存链路（context.handleSaveAnime），这里不另开一条写表路径。
 *
 * ── 对接协议（换一个检测器只需要满足这三条）────────────────────────────
 *   1. 程序能被 spawn 起来（GUI 或 CLI 都行，`config.args` 可以带自己的参数）
 *   2. 实时记录：一个 JSON 数组，每项至少有
 *        `{ name, avg_fps_filtered, duration_sec, total_filtered_cels }`
 *      （也认 `cels_per_second` / `avg_cels_per_sec` / `cels` 这些通用字段）
 *   3. 批量报告：一个目录，每份 JSON 至少有
 *        `{ directory, avg_cels_per_sec, net_cels, duration_sec }`
 * 这三样（程序路径、记录文件、报告目录）都能在「张数统计 → 路径设置」里手填，
 * 所以程序装在别处、或者换了名字，也不需要改代码。
 *
 * 自动发现只做「猜常见位置」：Windows 上没有可靠的办法从 Node 读 .lnk 的目标，
 * 所以猜的是 exe 的真实路径（PyInstaller 的 dist 目录、桌面），猜不到就让用户选。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import {
  FRAME_STATS_VERSION,
  emptyFrameStatConfig,
  emptyFrameStatsFile,
  formatLocalTime,
  parseBatchReport,
  parseLiveRecordsJson,
  removeAnimeFrameRecord,
  sortFrameRecords,
  upsertAnimeFrameRecord,
} from '../core/frame-stats';
import type {
  FrameStatAnimeEntry,
  FrameStatConfig,
  FrameStatRecord,
  FrameStatsFile,
} from '../core/frame-stats';

/** 单个报告目录最多读多少份（一次导入几百份没必要，也防止误指到超大目录） */
const MAX_REPORTS = 500;
/** 落盘文件名（在 DATA_DIR 下，与 local-library.json / music-links.json 并列） */
const FILE_NAME = 'frame-stats.json';
/** 本地番剧库（只读）：用它把批量报告目录直接对到番剧上 */
const LIBRARY_FILE_NAME = 'local-library.json';

export interface DiscoveredPaths {
  /** 实际会启动的程序（配置优先，否则用自动发现的） */
  exePath: string;
  /** 这个路径是怎么来的，界面上用来解释「为什么是它」 */
  exeSource: 'config' | 'discovered' | 'none';
  recordsPath: string;
  reportsDir: string;
}

export interface FrameStatsState {
  config: FrameStatConfig;
  discovered: DiscoveredPaths;
  entries: FrameStatAnimeEntry[];
  updatedAt: string;
}

export interface FrameStatsScan {
  records: FrameStatRecord[];
  live: { path: string; count: number; error?: string };
  reports: { dir: string; count: number; error?: string };
}

export interface FrameStatsOptions {
  DATA_DIR: string;
}

interface RouterLike {
  use(prefix: string, handler: (req: any, res: any) => void): void;
}

function exists(p: string): boolean {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExists(p: string): boolean {
  try {
    return Boolean(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function mtimeOf(p: string): number {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

function describeError(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 程序位置的候选（按可信度排；只挑第一个真实存在的） */
function candidateExePaths(): { file: string; label: string }[] {
  const home = os.homedir();
  const list: { file: string; label: string }[] = [];
  const envExe = process.env.ZSJC_EXE;
  if (envExe) list.push({ file: envExe, label: '环境变量 ZSJC_EXE' });
  list.push({
    file: path.join(home, 'PycharmProjects', 'ZSJC', 'dist', '张数计数器', '张数计数器.exe'),
    label: '源码目录 dist',
  });
  list.push({ file: path.join(home, 'Desktop', '张数计数器.exe'), label: '桌面' });
  const publicDir = process.env.PUBLIC;
  if (publicDir) {
    list.push({ file: path.join(publicDir, 'Desktop', '张数计数器.exe'), label: '公共桌面' });
  }
  // 这台机器把桌面放在了 D 盘（快捷方式在 D:\Desktop），顺手试一下
  list.push({ file: 'D:\\Desktop\\张数计数器.exe', label: 'D 盘桌面' });
  return list;
}

/** 实时记录文件的候选；真实存在的里面挑最新的（新记录一般都写同一个文件） */
function candidateRecordFiles(exePath: string): string[] {
  const home = os.homedir();
  const exeDir = exePath ? path.dirname(exePath) : '';
  const list: string[] = [];
  if (exeDir) {
    list.push(path.join(exeDir, 'cel_counter_records.json'));
    // PyInstaller one-folder 会把可写文件放在 _internal（实测本机就是这样）
    list.push(path.join(exeDir, '_internal', 'cel_counter_records.json'));
    list.push(path.join(exeDir, '..', 'cel_counter_records.json'));
  }
  // 从源码运行时记录写在源码根目录，通常比打包目录里的新
  list.push(path.join(home, 'PycharmProjects', 'ZSJC', 'cel_counter_records.json'));
  return list;
}

/** 批量报告目录的候选；挑「最近有更新」的那个 */
function candidateReportDirs(exePath: string): string[] {
  const home = os.homedir();
  const exeDir = exePath ? path.dirname(exePath) : '';
  const list: string[] = [];
  if (exeDir) list.push(path.join(exeDir, 'reports'));
  list.push(path.join(home, 'PycharmProjects', 'ZSJC', 'dist', '张数计数器', 'reports'));
  list.push(path.join(home, 'PycharmProjects', 'ZSJC', 'reports'));
  return list;
}

function latestReportMtime(dir: string): number {
  try {
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json'));
    let newest = 0;
    for (const f of files) newest = Math.max(newest, mtimeOf(path.join(dir, f)));
    return newest;
  } catch {
    return 0;
  }
}

/** 把客户端传来的记录洗干净（不信任任意 JSON：字段都得是有限数） */
function sanitizeIncomingRecord(raw: unknown): FrameStatRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const name = typeof o.name === 'string' ? o.name.trim() : '';
  const celsPerSecond = Number(o.celsPerSecond);
  if (!name || !Number.isFinite(celsPerSecond) || celsPerSecond <= 0) return null;

  const recordedAt = typeof o.recordedAt === 'string' && o.recordedAt.trim()
    ? o.recordedAt.trim()
    : formatLocalTime(new Date());
  const num = (v: unknown): number | undefined => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };
  const filtering: Record<string, number> = {};
  if (o.filtering && typeof o.filtering === 'object') {
    for (const [k, v] of Object.entries(o.filtering as Record<string, unknown>)) {
      const n = num(v);
      if (n !== undefined) filtering[k] = n;
    }
  }
  return {
    id: typeof o.id === 'string' && o.id ? o.id : `manual:${recordedAt}:${name}`,
    source: o.source === 'batch' ? 'batch' : 'live',
    name,
    recordedAt,
    celsPerSecond,
    rawCelsPerSecond: num(o.rawCelsPerSecond),
    cels: num(o.cels) ?? Math.round(celsPerSecond * (num(o.durationSec) ?? 0)),
    rawCels: num(o.rawCels),
    durationSec: num(o.durationSec) ?? 0,
    effectiveSec: num(o.effectiveSec),
    opedDeductedCels: num(o.opedDeductedCels),
    opedDeductedTime: num(o.opedDeductedTime),
    subjectId: num(o.subjectId),
    sourceFile: typeof o.sourceFile === 'string' ? o.sourceFile : undefined,
    dirPath: typeof o.dirPath === 'string' ? o.dirPath : undefined,
    matchedKey: typeof o.matchedKey === 'string' ? o.matchedKey : undefined,
    filtering: Object.keys(filtering).length > 0 ? filtering : undefined,
    note: typeof o.note === 'string' ? o.note : undefined,
  };
}

export function createFrameStats({ DATA_DIR }: FrameStatsOptions) {
  const FILE = path.join(DATA_DIR, FILE_NAME);
  const LIBRARY_FILE = path.join(DATA_DIR, LIBRARY_FILE_NAME);

  // ── 落盘 ─────────────────────────────────────────────────

  function read(): FrameStatsFile {
    try {
      if (!fs.existsSync(FILE)) return emptyFrameStatsFile();
      const raw = JSON.parse(fs.readFileSync(FILE, 'utf-8')) as Record<string, unknown>;
      if (!raw || typeof raw !== 'object') return emptyFrameStatsFile();
      const config = { ...emptyFrameStatConfig(), ...(raw.config as Partial<FrameStatConfig> | undefined) };
      config.args = Array.isArray(config.args) ? config.args.map(String) : [];
      const byAnime: Record<string, FrameStatAnimeEntry> = {};
      if (raw.byAnime && typeof raw.byAnime === 'object') {
        for (const [key, value] of Object.entries(raw.byAnime as Record<string, FrameStatAnimeEntry>)) {
          if (!value || typeof value !== 'object' || !Array.isArray(value.records)) continue;
          byAnime[key] = {
            key,
            title: typeof value.title === 'string' ? value.title : undefined,
            records: sortFrameRecords(value.records),
            updatedAt: String(value.updatedAt || new Date(0).toISOString()),
          };
        }
      }
      return {
        version: FRAME_STATS_VERSION,
        config,
        byAnime,
        updatedAt: String(raw.updatedAt || new Date(0).toISOString()),
      };
    } catch {
      // 文件损坏不该让整个面板打不开；退回空库，下次保存时覆盖
      return emptyFrameStatsFile();
    }
  }

  function write(next: FrameStatsFile): FrameStatsFile {
    const payload: FrameStatsFile = {
      ...next,
      version: FRAME_STATS_VERSION,
      updatedAt: new Date().toISOString(),
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = `${FILE}.tmp-${process.pid}-${Date.now()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf-8');
      fs.renameSync(tmp, FILE);
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 清不掉也没关系 */ }
      throw e;
    }
    return payload;
  }

  // ── 路径发现 ─────────────────────────────────────────────

  function discover(config: FrameStatConfig): DiscoveredPaths {
    const configuredExe = String(config.exePath || '').trim();
    if (configuredExe) {
      return {
        exePath: configuredExe,
        exeSource: 'config',
        recordsPath: String(config.recordsPath || '').trim()
          || pickLatest(candidateRecordFiles(configuredExe)),
        reportsDir: String(config.reportsDir || '').trim()
          || pickNewestDir(candidateReportDirs(configuredExe)),
      };
    }

    const found = candidateExePaths().find((c) => exists(c.file));
    const exePath = found?.file || '';
    return {
      exePath,
      exeSource: exePath ? 'discovered' : 'none',
      recordsPath: String(config.recordsPath || '').trim()
        || pickLatest(candidateRecordFiles(exePath)),
      reportsDir: String(config.reportsDir || '').trim()
        || pickNewestDir(candidateReportDirs(exePath)),
    };
  }

  function pickLatest(files: string[]): string {
    const existing = files.filter((f) => exists(f));
    if (existing.length === 0) return '';
    return existing.sort((a, b) => mtimeOf(b) - mtimeOf(a))[0];
  }

  function pickNewestDir(dirs: string[]): string {
    const existing = dirs.filter((d) => dirExists(d));
    if (existing.length === 0) return '';
    return existing.sort((a, b) => latestReportMtime(b) - latestReportMtime(a))[0];
  }

  // ── 扫描外部记录 ─────────────────────────────────────────

  function readLiveRecords(recordsPath: string): { path: string; records: FrameStatRecord[]; error?: string } {
    if (!recordsPath) return { path: '', records: [], error: '没有找到实时记录文件' };
    try {
      const raw = JSON.parse(fs.readFileSync(recordsPath, 'utf-8'));
      const records = parseLiveRecordsJson(raw).map((r) => ({
        ...r,
        sourceFile: r.sourceFile || path.basename(recordsPath),
      }));
      return { path: recordsPath, records };
    } catch (e) {
      return { path: recordsPath, records: [], error: describeError(e) };
    }
  }

  function readBatchReports(reportsDir: string): { records: FrameStatRecord[]; count: number; error?: string } {
    if (!reportsDir) return { records: [], count: 0, error: '没有找到批量报告目录' };
    try {
      const files = fs.readdirSync(reportsDir)
        .filter((f) => f.toLowerCase().endsWith('.json'))
        .map((f) => ({ name: f, at: mtimeOf(path.join(reportsDir, f)) }))
        .sort((a, b) => b.at - a.at)
        .slice(0, MAX_REPORTS);
      const records: FrameStatRecord[] = [];
      for (const f of files) {
        try {
          const raw = JSON.parse(fs.readFileSync(path.join(reportsDir, f.name), 'utf-8'));
          const rec = parseBatchReport(raw, f.name);
          if (rec) {
            rec.sourceFile = path.join(reportsDir, f.name);
            records.push(rec);
          }
        } catch {
          // 单份报告坏了不该拖垮整批扫描
        }
      }
      return { records, count: files.length };
    } catch (e) {
      return { records: [], count: 0, error: describeError(e) };
    }
  }

  /**
   * 用「本地番剧库」的目录绑定给批量报告对上番剧。
   *
   * 批量报告的 `directory` 就是 kazumi 缓存目录（`…/329114_7sefun`），
   * 而用户在「设置 → 本地」里绑定的目录名往往就是它 —— 两边同名即同一部番。
   * 绑定 key 本身就是 animeKeyFor(番剧)，前端按这个 key 找条目即可，不用再猜名字。
   */
  function readBindingIndex(): { byDirName: Map<string, string>; bySubject: Map<number, string[]> } {
    const byDirName = new Map<string, string>();
    const bySubject = new Map<number, string[]>();
    try {
      const raw = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf-8')) as {
        bindings?: Record<string, { dirPaths?: string[] }>;
      };
      for (const [key, binding] of Object.entries(raw?.bindings || {})) {
        for (const dirPath of binding?.dirPaths || []) {
          const dirName = path.basename(String(dirPath)).toLowerCase();
          if (!dirName) continue;
          byDirName.set(dirName, key);
          const m = /^(\d+)_/.exec(dirName);
          if (m) {
            const id = Number(m[1]);
            const list = bySubject.get(id) || [];
            if (!list.includes(key)) list.push(key);
            bySubject.set(id, list);
          }
        }
      }
    } catch {
      // 没有本地库 / 文件坏了：只影响「自动对上番」，不影响扫描本身
    }
    return { byDirName, bySubject };
  }

  function attachBindings(records: FrameStatRecord[]): void {
    if (records.length === 0) return;
    const { byDirName, bySubject } = readBindingIndex();
    if (byDirName.size === 0) return;
    for (const record of records) {
      if (record.source !== 'batch' || !record.dirPath) continue;
      const dirName = path.basename(record.dirPath).toLowerCase();
      const direct = byDirName.get(dirName);
      if (direct) {
        record.matchedKey = direct;
        continue;
      }
      if (record.subjectId) {
        const keys = bySubject.get(record.subjectId);
        // 同一 subject 绑了两个来源站目录时 key 相同，去重后唯一才敢用
        if (keys && keys.length === 1) record.matchedKey = keys[0];
      }
    }
  }

  /** 扫一遍外部记录（只读，不落盘）：实时记录 + 批量报告，按 id 去重 */
  function scan(): FrameStatsScan {
    const file = read();
    const paths = discover(file.config);
    const live = readLiveRecords(paths.recordsPath);
    const batch = readBatchReports(paths.reportsDir);

    const seen = new Set<string>();
    const records: FrameStatRecord[] = [];
    for (const r of [...batch.records, ...live.records]) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      records.push(r);
    }
    attachBindings(records);
    return {
      records: sortFrameRecords(records),
      live: { path: live.path, count: live.records.length, error: live.error },
      reports: { dir: paths.reportsDir, count: batch.count, error: batch.error },
    };
  }

  // ── 公开操作 ─────────────────────────────────────────────

  function getState(): FrameStatsState {
    const file = read();
    const entries = Object.values(file.byAnime)
      .filter((e) => e.records.length > 0)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    return {
      config: file.config,
      discovered: discover(file.config),
      entries,
      updatedAt: file.updatedAt,
    };
  }

  function setConfig(patch: Partial<FrameStatConfig>): FrameStatsState {
    const file = read();
    const next: FrameStatConfig = { ...file.config };
    if (typeof patch.exePath === 'string') next.exePath = patch.exePath.trim();
    if (typeof patch.recordsPath === 'string') next.recordsPath = patch.recordsPath.trim();
    if (typeof patch.reportsDir === 'string') next.reportsDir = patch.reportsDir.trim();
    if (Array.isArray(patch.args)) next.args = patch.args.map(String);
    write({ ...file, config: next });
    return getState();
  }

  function saveRecord(animeKey: string, title: string, raw: unknown): FrameStatAnimeEntry {
    const key = String(animeKey || '').trim();
    if (!key) throw new Error('缺少番剧 key');
    const record = sanitizeIncomingRecord(raw);
    if (!record) throw new Error('记录不完整（至少要有名字和净张/秒）');
    const file = read();
    const entry = upsertAnimeFrameRecord(file.byAnime[key], { key, title, record });
    file.byAnime[key] = entry;
    write(file);
    return entry;
  }

  function removeRecord(animeKey: string, recordId: string): FrameStatAnimeEntry | undefined {
    const file = read();
    const next = removeAnimeFrameRecord(file.byAnime[animeKey], recordId);
    if (next) file.byAnime[animeKey] = next;
    else delete file.byAnime[animeKey];
    write(file);
    return next;
  }

  /**
   * 启动计数器。
   *
   * detached + stdio ignore：程序是独立 GUI，不能让它的生命周期挂在
   * AnimeDiary 的进程树上（关掉应用不该把检测也带走；反过来 detector 崩溃
   * 也不该把 Node 的事件循环卡住）。`.lnk` / `.bat` / `.cmd` 走 `cmd /c start`。
   */
  function launch(): { ok: boolean; exePath?: string; error?: string } {
    const file = read();
    const { exePath, exeSource } = discover(file.config);
    if (!exePath) {
      return { ok: false, error: '没找到「张数计数器」程序，请在路径设置里指定 exe' };
    }
    if (!exists(exePath)) {
      return { ok: false, error: `程序不存在：${exePath}` };
    }
    const ext = path.extname(exePath).toLowerCase();
    const args = file.config.args || [];
    try {
      const child = ext === '.lnk' || ext === '.bat' || ext === '.cmd'
        ? spawn('cmd.exe', ['/c', 'start', '', exePath, ...args], {
          cwd: path.dirname(exePath), detached: true, stdio: 'ignore', windowsHide: true,
        })
        : spawn(exePath, args, {
          cwd: path.dirname(exePath), detached: true, stdio: 'ignore', windowsHide: true,
        });
      child.unref();
      return { ok: true, exePath };
    } catch (e) {
      return { ok: false, error: describeError(e), exePath };
    }
  }

  // ── 路由 ─────────────────────────────────────────────────
  //
  //   GET  /api/frame-stats           状态（配置 + 已保存的记录）
  //   GET  /api/frame-stats/scan      扫一遍外部记录（不落盘）
  //   POST /api/frame-stats/config    改配置 { exePath, recordsPath, reportsDir, args }
  //   POST /api/frame-stats/save      保存记录 { key, title, record }
  //   POST /api/frame-stats/remove    删除记录 { key, id }
  //   POST /api/frame-stats/launch    启动计数器
  //   POST /api/frame-stats/pick-exe  弹系统文件对话框选程序
  // （实现见 registerFrameStatsRoutes：路由要读 body，所以放在外层函数里）

  return {
    getState,
    setConfig,
    scan,
    saveRecord,
    removeRecord,
    launch,
  };
}

export type FrameStats = ReturnType<typeof createFrameStats>;

export function registerFrameStatsRoutes(
  router: RouterLike,
  options: FrameStatsOptions & { readJsonBody: (req: any) => Promise<any> },
): FrameStats {
  const stats = createFrameStats({ DATA_DIR: options.DATA_DIR });
  const readJsonBody = options.readJsonBody;

  const json = (res: any, status: number, body: unknown) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  };

  router.use('/api/frame-stats', (req, res) => {
    const pathname = String(req.url || '').split('?')[0].replace(/\/+$/, '');
    const sub = pathname.slice('/api/frame-stats'.length);

    try {
      if (sub === '' || sub === '/') {
        if (req.method !== 'GET') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        json(res, 200, stats.getState());
        return;
      }

      if (sub === '/scan') {
        if (req.method !== 'GET') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        json(res, 200, stats.scan());
        return;
      }

      if (sub === '/config') {
        if (req.method !== 'POST') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        void readJsonBody(req).then((body) => {
          try {
            json(res, 200, stats.setConfig(body || {}));
          } catch (e) {
            json(res, 500, { error: e instanceof Error ? e.message : '保存配置失败' });
          }
        });
        return;
      }

      if (sub === '/save') {
        if (req.method !== 'POST') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        void readJsonBody(req).then((body) => {
          try {
            const entry = stats.saveRecord(String(body?.key || ''), String(body?.title || ''), body?.record);
            json(res, 200, { entry });
          } catch (e) {
            json(res, 400, { error: e instanceof Error ? e.message : '保存记录失败' });
          }
        });
        return;
      }

      if (sub === '/remove') {
        if (req.method !== 'POST') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        void readJsonBody(req).then((body) => {
          try {
            const entry = stats.removeRecord(String(body?.key || ''), String(body?.id || ''));
            json(res, 200, { entry });
          } catch (e) {
            json(res, 500, { error: e instanceof Error ? e.message : '删除记录失败' });
          }
        });
        return;
      }

      if (sub === '/launch') {
        if (req.method !== 'POST') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        const result = stats.launch();
        json(res, result.ok ? 200 : 400, result);
        return;
      }

      /**
       * 选程序对话框：和 /api/local/pick-dir 同一个思路 ——
       * 放服务端而不是 preload，热更新也能覆盖到；dev（纯 Node）没有 dialog 就回 501。
       */
      if (sub === '/pick-exe') {
        if (req.method !== 'POST') { json(res, 405, { error: 'Method Not Allowed' }); return; }
        void (async () => {
          try {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const electron = require('electron');
            const dialog = electron?.dialog;
            const BrowserWindow = electron?.BrowserWindow;
            if (!dialog?.showOpenDialog) {
              json(res, 501, { error: '当前环境没有系统对话框，请直接粘贴路径' });
              return;
            }
            const win = BrowserWindow?.getFocusedWindow?.() ?? BrowserWindow?.getAllWindows?.()[0] ?? null;
            const result = await dialog.showOpenDialog(win, {
              title: '选择「张数计数器」程序',
              buttonLabel: '使用这个程序',
              properties: ['openFile'],
              filters: [{ name: '程序', extensions: ['exe', 'lnk', 'bat', 'cmd'] }],
            });
            const picked = !result?.canceled && result?.filePaths?.length ? String(result.filePaths[0]) : null;
            json(res, 200, { path: picked });
          } catch {
            json(res, 501, { error: '当前环境没有系统对话框，请直接粘贴路径' });
          }
        })();
        return;
      }

      json(res, 404, { error: 'Not Found' });
    } catch (e) {
      json(res, 500, { error: describeError(e) });
    }
  });

  return stats;
}
