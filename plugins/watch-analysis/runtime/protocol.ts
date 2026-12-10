/**
 * runtime/protocol — worker 子进程与 HTTP 层的数据契约
 *
 * **这是 Phase 1 的冻结点。** 三个并行开发方向（worker 适配器 / 字幕解析 / UI）
 * 都以这个文件为准，谁都不许私自改形状 —— 要改先改这里，再通知另外两方。
 *
 * 为什么 worker 要独立子进程：
 *   1. `dsh-video-storyboard` 是纯 ESM 包，主进程的 api-routes.cjs 是 CJS bundle，
 *      直接 import 会在构建期/运行期两头炸；
 *   2. 解码一集 24 分钟的视频会吃满 CPU，放在主进程里会卡住整个界面；
 *   3. 取消任务 = 杀子进程树，比在单线程里插检查点干净得多。
 *
 * 通信协议：一行一个 JSON（stdout），**不要往 stdout 打日志** —— 日志走 stderr。
 */
import type {
  BudgetLedger,
  DanmakuSummary,
  MusicAnalysisSummary,
  MusicEvidence,
  MusicStems,
  Sheet,
  Shot,
  WatchPhase,
} from '../core/types'
import type { RenderStrategy } from '../ports/render'

// ─────────────────────────────────────────────────────────────
// 主进程 → worker
// ─────────────────────────────────────────────────────────────

export interface WatchWorkerRequest {
  kind: 'analyze'
  /** 视频绝对路径 */
  input: string
  /** `模板::标题` */
  key: string
  /** 第几集，从 1 开始 */
  episode: number
  options: WatchAnalyzeOptions
}

export interface WatchAnalyzeOptions {
  /** 档位策略，默认 auto */
  strategy?: RenderStrategy
  /**
   * 最多取多少帧（只对 `storyboard` 排版策略生效；grid6 按张数算）。
   *
   * **不传 / 0 = 自动按「每 10 秒一帧」算**（worker 里实现）。
   * 别传 0 又期待"不封顶"：一集 24 分钟按每个镜头一帧会有 597 帧，
   * 塞进 8 张宫格图后每格只剩 66×56 px，模型读不出 staff 表和表情 —— 实测踩过。
   */
  maxFrames?: number
  /**
   * 宫格图**张数下限**（grid6 用）。不传 / 0 = 自动（每 80 秒一张，一集约 18 张）。
   * 例如 `{ minSheets: 100, maxSheets: 1000 }`：24 分钟的集会出 100 张而不是 18 张。
   */
  minSheets?: number
  /**
   * 宫格图**张数上限**（grid6 用）。不传 / 0 = 默认 40；面板允许配到 10000。
   * 上下限写反时按「下限优先」纠正，不会返回空计划。
   */
  maxSheets?: number
  /** 单图像素预算；默认 360000（800×450 ≈ 233 token） */
  budgetPixels?: number
  /**
   * 台词来源：
   *   - `auto`（默认）只找字幕轨 / 同目录字幕文件 —— 快；
   *   - `asr` 字幕优先，没有就跑本地语音识别（MOSS，一集 24 分钟约 10 分钟）；
   *   - `off` 完全不要台词。
   */
  transcript?: 'auto' | 'off' | 'asr'
  /**
   * ASR 分段秒数（60–600，默认 180）。
   *
   * 24 分钟整段喂给 MOSS 会 CUDA OOM；显存小调小、显存大调大（少加载几次模型）。
   */
  asrChunkSeconds?: number
  /**
   * 配乐证据（Music Evidence Engine）：
   *   - `auto`（默认）装了就跑，约 0.25× 实时（24 分钟 ≈ 30 秒）；
   *   - `off` 完全不碰（不想等、或这台机器没装）。
   *
   * 它给影评的「音声 / 沉浸」两维提供**可复核的测量**（响度/起音率/段落边界），
   * 不是"好听不好听"的判断 —— 见 adapters/music-mee.mjs 的边界说明。
   */
  music?: 'auto' | 'off'
  /**
   * 分轨（Demucs）。来源是设置里的「配乐分轨」，**默认关**。
   *
   * 为什么默认关：CPU 上约 0.7× 实时 —— 24 分钟一集要 12–17 分钟，
   * 而整条拉片链路本来只有几分钟。开了才有 `audio.stems`（各轨占比/人声判定/纯器乐区间）。
   */
  stems?: boolean
  /** 只分析这一段（秒） */
  from?: number
  to?: number
  /**
   * 性能预留（主进程按设置算好后传进来，worker 原样透传给 renderer）。
   *
   * - `concurrency`：同时跑几个抽帧 ffmpeg
   * - `threads`：单个 ffmpeg 的 `-threads`（0 = 不传，交给 ffmpeg 自己决定）
   *
   * 注意扫描阶段（dsh-video-storyboard 内部）的 ffmpeg 不受这里控制 —— 见 core/performance.ts。
   */
  performance?: {
    concurrency: number
    threads: number
  }
  /** 宫格图输出目录（绝对路径），由主进程创建好传进来 */
  outDir: string
  /** 文件名前缀，例如 `ep01` */
  prefix: string
  /** token 预算，worker 只在需要发图时参考（Phase 1 只落盘不调模型） */
  budget?: BudgetLedger
}

// ─────────────────────────────────────────────────────────────
// worker → 主进程（stdout 每行一个）
// ─────────────────────────────────────────────────────────────

export type WatchWorkerEvent =
  | { type: 'ready'; pid: number; storyboardVersion?: string }
  | { type: 'progress'; phase: WatchPhase; percent: number; message: string }
  | { type: 'result'; payload: WatchWorkerResult }
  | { type: 'error'; message: string; stack?: string; phase?: WatchPhase }

/**
 * worker 的产出。
 *
 * 刻意**不复用** `dsh-video-storyboard` 的原始返回结构：
 *   - 它带 Buffer/PNG 二进制，穿 IPC 要 base64，白白膨胀几十 MB
 *   - 它有 60+ 字段，大部分我们不用，但每次上升级都可能变
 * 所以 worker 内部做完映射，只交出这个稳定形状。
 */
export interface WatchWorkerResult {
  video: {
    duration: number
    fps: number
    width: number
    height: number
    hasAudio: boolean
    hasSubtitle: boolean
  }
  /**
   * 切点。`t` 是切点秒数；`score` 是本引擎的分数（0–255，不同引擎不可比）；
   * `kind` 是引擎给的分类（`hardcut` / `motion` / `flash`…），只作参考。
   */
  cuts: Array<{ t: number; score: number; kind?: string }>
  /**
   * 镜头序列。`i` 从 0 开始。
   *
   * **语义（2026-11-17 修正）**：grid6 以前把「格子」当镜头（每格 1.2 秒、tier 固定 2），
   * 导致镜头清单里全是同档位、而且一集 1200 个"镜头"其实是 200 张图 × 6 格。
   * 现在 `shots` 是从切点推导的**真实镜头**（一集约 600 个），`frames` 才是格子。
   */
  shots: Array<{
    i: number
    start: number
    end: number
    /** 镜头时长（秒）；= end - start */
    duration?: number
    /** 取帧时刻（格子代表帧）；真实镜头通常 = start */
    frameAt?: number
    tier: number
    text?: string
    /** 该格内部有几个切点 */
    cuts?: number
    /** 这个镜头（按起点）落在哪张宫格图的哪一格 */
    cell?: { sheet: number; x: number; y: number }
  }>
  /**
   * 抽样的格子（grid6：一张图 6 格 → 6 个格子）。
   * UI 的「镜头清单」用 shots，宫格图用 sheets + frames 做定位。
   */
  frames?: Array<{ i: number; start: number; end: number; sheet: number }>
  sheets: Sheet[]
  /** 弹幕摘要（Kazumi 下载缓存自带 danmaku.json；没有就是 undefined） */
  danmaku?: DanmakuSummary
  transcript?: {
    source: string
    model?: string
    /** 完整台词（句粒度），按时间排序 */
    segments: Array<{ start: number; end: number; text: string; speaker?: string }>
    /** 字符数，用于报告里的"台词密度" */
    chars: number
    /** 说话人数量（只有说话人分离的 ASR 会给） */
    speakers?: number
    /** 引擎自报的不可信提示 */
    notes?: string[]
  }
  /**
   * 音轨证据（EBU R128 响度序列）。
   * 它同时是两个东西的数据源：宫格图底部的音轨条，以及报告里的"响度曲线"。
   */
  audio?: {
    mean: number
    peak: number
    /** 每 step 秒一个采样 */
    series: number[]
    step: number
    /** 静音区间（秒），匹配 dsh-see-now 的口径 */
    silences: Array<[number, number]>
  }
  /**
   * 配乐证据（Music Evidence Engine）。
   *
   * 与上面的 `audio` 是两件事：`audio` 是 storyboard 顺手给的响度序列（经常没有），
   * 这个是**专门跑一次 MEE** 的结果 —— 逐段响度/起音率 + 整集 BPM/调性/段落边界。
   * 落盘后进 `WatchReport.audio`，影评 prompt 的【配乐证据】小节直接读它。
   */
  music?: {
    windows: MusicEvidence[]
    engine?: string
    summary?: MusicAnalysisSummary
    /** 整集推断标签（固定词表 + 四维查表，不是听感；见 `MusicEvidence.inferred`） */
    inferred?: MusicEvidence['inferred']
    /** 分轨（设置里打开才跑）；没有 = 没做分轨，不是"没有乐器" */
    stems?: MusicStems
    notes?: string[]
  }
  /** 各阶段实测耗时（秒） */
  timing: Record<string, number>
  /** 引擎警告，例如「连续运镜导致切点数不可信」 */
  warnings?: string[]
  /** storyboard 的实际 plan（档位/填充率/张数），写进报告便于复盘 */
  plan: {
    strategy: string
    sheets: number
    frames: number
    fill: number
    canvas: { width: number; height: number }
    tiers: Record<string, number>
  }
}

// ─────────────────────────────────────────────────────────────
// HTTP 契约（UI 只认这里）
// ─────────────────────────────────────────────────────────────

/** POST /api/watch/analyze 的请求体 */
export interface AnalyzeBody {
  /** `模板::标题` */
  key: string
  /** 第几集，从 1 开始 */
  episode: number
  /**
   * 视频绝对路径。**可以省略** —— 省略时宿主用本地番剧库的绑定目录
   * 按 key+episode 解析。前端一般不该传它（它拿不到可信的绝对路径）。
   */
  file?: string
  options?: Partial<WatchAnalyzeOptions>
}

/** POST /api/watch/analyze 的响应 */
export interface AnalyzeResponse {
  ok: boolean
  jobId?: string
  error?: string
}

/** GET /api/watch/status?jobId= 的响应 */
export interface StatusResponse {
  ok: boolean
  job?: {
    jobId: string
    key: string
    episode: number
    phase: WatchPhase
    percent: number
    message: string
    spent: number
    startedAt: number
    error?: string
  }
  error?: string
}

/** GET /api/watch/report?key=&episode= 的响应 —— report 形状见 core/types.ts 的 WatchReport */
export interface ReportResponse {
  ok: boolean
  report?: unknown
  error?: string
}
