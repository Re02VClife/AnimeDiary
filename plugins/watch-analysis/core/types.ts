/**
 * plugins/watch-analysis/core/types — 拉片分析的数据模型
 *
 * 这一层是**纯类型**：没有 IO、没有第三方依赖、不 import 任何 server/src。
 * 所有 Port、adapter、runtime、UI 都只认这里的形状 —— 这是"换引擎不改上层"的前提。
 *
 * 命名约定（和 dsh-video-storyboard 保持一致，减少两边的翻译成本）：
 *   - 时间一律用**秒**（number），帧号只出现在需要精确对齐的地方
 *   - 一段 = 一个镜头，`Shot.i` 是它在整集里的序号（从 0 开始）
 *   - tier 是格子档位（边长 1/tier，1..8），由切点密度算出来，不是用户传的
 */

/** 一集视频的来源描述。file 是绝对路径，video 由本地番剧库给。 */
export interface VideoRef {
  /** 本地番剧库的 key：`模板::标题` */
  animeKey: string
  /** 第几集，从 1 开始（与 UI 显示一致） */
  episode: number
  /** 绝对路径 */
  file: string
  duration: number
  fps: number
  width: number
  height: number
}

/** 一次切点。t 是切点发生的秒数，score 是引擎自己的分数（不同引擎不可直接比大小）。 */
export interface Cut {
  t: number
  score: number
  /** 引擎标识，用于 A/B 对比时区分 */
  engine: string
}

/**
 * 一个镜头。
 *
 * `start`/`end` 是**半开区间** [start, end)，所以 `end - start` 就是时长，
 * 相邻镜头首尾相接、不重叠、不留缝 —— 这条不变量由 runtime 校验。
 */
export interface Shot {
  /** 整集内的序号，从 0 开始 */
  i: number
  start: number
  end: number
  /** 该镜头是否由"积分采样"补出来的（不是真切点） */
  sampled: boolean
  /** 格子档位 1..8；Phase 1 由 render adapter 回填，规划阶段为 1 */
  tier: number
  /** 这一格时间范围内的台词（storyboard 的 alignCells 结果），可能为空 */
  text?: string
}

/** 一条台词/字幕。时间同样用秒。 */
export interface Segment {
  start: number
  end: number
  text: string
  /** 来源标识，写进报告时要说清楚"这是 ASR 转的，可能有错字" */
  source: string
  /**
   * 说话人编号（`S01` / `S02`…），只有带**说话人分离**的 ASR 才有。
   * 外挂字幕文件没有这个字段 —— 不要为了填它去猜，空着比编错强。
   */
  speaker?: string
}

/** 单镜头的动感测量 */
export interface ShotMotion {
  shot: number
  /** 镜头内逐帧变化分的均值（0–255 口径，和 dsh-see-now 一致） */
  mean: number
  /** 峰值 */
  peak: number
  /** 是否达到"逐帧都有新画"的密度（粗估一拍一/二用） */
  dense: boolean
}

/** 配乐证据。measurements 与 inferred 必须分开 —— 后者是模型推的，不是测出来的。 */
export interface MusicEvidence {
  from: number
  to: number
  /** 测量值：可被第三方复核 */
  measurements: {
    tempo?: number
    beatCount?: number
    loudness?: number
    rms?: number
    onsetRate?: number
    /** 声学变化边界（秒），是测量，不是"这里是副歌" */
    boundaries?: number[]
  }
  /**
   * 推断值：引擎自己标的候选，报告里必须标注"推测"。
   *
   * 这一层**不是听感**，也谈不上"听懂了这首曲子"：
   *   - `tags` 是 MusicNN 的 **50 类固定词表**（slow / quiet / classical …），分值普遍 0.1–0.3
   *   - `events` 是 AudioSet 的 521 类（Bird / Tender music / Speech …），声源与场景线索
   *   - `impression` 是四维**查表**（明暗=谱质心、快慢=BPM、强弱=RMS、冷暖=调式），不是判断
   * 它们只能回答"像什么"，答不了"为什么好听"。提示词里必须带上分值/词表来源，
   * 否则模型会把 `classical 0.15` 写成"这是一首古典配乐"。
   *
   * 2026-12-10 起真的开始填了：`tags` / `impression` 只能从 MEE 的**文本模式**取到
   * （`--json` 里没有），所以 provider 会为了它多跑一遍（见 `adapters/music-mee.mjs`）。
   */
  inferred?: {
    /** MusicNN 50 类标签，按分从高到低 */
    tags?: string[]
    /** 标签分值（0–1）；低分只当方向，提示词必须照抄这个数 */
    tagScores?: Record<string, number>
    /** 乐器候选（要 Demucs 分轨，没装分轨时为 undefined，不是"没有乐器"） */
    instruments?: string[]
    /** 有没有人声（YAMNet 判的，粗粒度） */
    vocal?: boolean
    /** 四维候选（偏暗 / 偏快 / 偏弱 / 偏冷 之类），个数不固定 */
    impression?: string[]
    /** AudioSet 声源/环境音线索（YAMNet） */
    events?: string[]
  }
}

/**
 * 分轨（Demucs htdemucs）的产出。
 *
 * 为什么单独一块、不混进 `measurements`：分离本身有误差（串音、人声拖尾），
 * 「人声占比 0.38」只能当**相对**读数，不能理解成"全片 38% 的时间在唱"。
 * 它真正的用处是**归因** —— 整体 -37 dB 说明不了什么，
 * 但「鼓 0.42 / 贝斯 0.31 / 人声 0.02」就能说"这是器乐段"。
 *
 * 代价要知道：CPU 上约 0.7× 实时（24 分钟一集约 12–17 分钟），所以是**可选**步骤。
 */
export interface MusicStems {
  model?: string
  /** 各轨能量占比（0–1），键是 drums / bass / other / vocals（6s 模式还有 guitar / piano） */
  ratios: Record<string, number>
  /** 人声判定：引擎按占比 0.05 / 0.001 两档切（有人声 / 人声很轻 / 纯器乐） */
  vocals?: { present?: boolean; label?: string; ratio?: number }
  /** 无人声区间（秒），按时间排序，最多 6 段 */
  instrumental?: Array<[number, number]>
  /** 逐 16 秒块的分轨能量占比（从 block_db 换算），最多 40 块 */
  blocks?: Array<{ from: number; to: number; ratios: Record<string, number> }>
}

/** 拼好的一张宫格图 */
export interface Sheet {
  /**
   * **相对本集图片目录**的文件名，例如 `ep01.png` / `ep01-2.png`。
   * 取图时传 `/api/watch/sheet?key=&episode=&file=`，服务端会拼到
   * `{DATA_DIR}/watch-reports/{key}/{episode 的图目录}/` 下面并挡掉目录穿越。
   */
  file: string
  width: number
  height: number
  /** 这张图里放了几帧 */
  cells: number
  /** 每格在整集里对应的镜头序号，顺序即格子顺序（DP 装箱可能重排，这里给回映射） */
  shots: number[]
}

/** token 账本 */
export interface BudgetLedger {
  limit: number
  spent: number
  byKind: Record<string, number>
  /** 预占但还没结算的量，用于并发调用时不超卖 */
  reserved: number
  /** 已经熔断（花超或显式中止） */
  exhausted: boolean
}

/** 一次任务的阶段。UI 的进度条读这个。 */
export type WatchPhase =
  | 'queued'
  | 'probe'
  | 'scan'
  | 'render'
  | 'danmaku'
  | 'transcript'
  | 'motion'
  | 'music'
  | 'analyze'
  | 'done'
  | 'cancelled'
  | 'failed'

export interface WatchJobStatus {
  jobId: string
  phase: WatchPhase
  /** 0–100；未知时为 -1 */
  percent: number
  message: string
  /** 已经花掉的 token，UI 实时显示 */
  spent: number
  error?: string
}

/** 弹幕聚合的一个时间桶（观众反应） */
export interface DanmakuBucket {
  /** 桶起始时间（秒） */
  t: number
  /** 这个桶里有多少条有效弹幕 */
  count: number
  /** 代表弹幕（已去重、已过滤广告与刷屏） */
  samples: string[]
}

/**
 * 一集的弹幕摘要。
 *
 * 为什么值得占报告空间：弹幕是**观众在那一刻的真实反应**，
 * 「这里崩了 / 这段封神 / 横谷昌宏又来 / 角色设计是别当欧尼酱的」这类信息，
 * 画面和字幕都给不了。Kazumi 下载缓存自带 `danmaku.json`，零成本可得。
 */
export interface DanmakuSummary {
  /** 过滤后的有效弹幕条数 */
  total: number
  /** 原始条数 */
  rawTotal?: number
  /** 来源文件名 */
  file: string
  buckets: DanmakuBucket[]
}

/**
 * 配乐分析的**全局读数**（Music Evidence Engine 的 summary）。
 *
 * 为什么和 `MusicEvidence.measurements` 分开放：后者是"逐段的"，这个是"整集的"。
 * 影评 prompt 里两者都要（整集 LUFS 用来和段落对比，才知道哪段更响）。
 *
 * 全部是**测量值**。`caveats` 是引擎自报的适用范围限制（例如"和弦已降级为根音候选"），
 * 提示词必须把它们带给模型，否则模型会把不可靠读数当事实。
 */
export interface MusicAnalysisSummary {
  bpm?: number
  tempoStable?: boolean
  /** 调的候选（混音上不可靠，见 caveats） */
  key?: string
  keyConfidence?: number
  /** 整集响度（LUFS / dBFS） */
  lufs?: number
  rmsDbfs?: number
  peakDbfs?: number
  /** 能量标准差（越大说明起伏越明显） */
  energyStd?: number
  /** 起音率（每秒），高 = 节奏密 */
  onsetRate?: number
  /** 引擎按内容切出的段数 */
  segments: number
  /** 段落边界（秒 + 响度跳变 dB） */
  boundaries: Array<{ t: number; jumpDb?: number }>
  /** 是否做了音源分离（false = 不能归因到具体乐器） */
  sourcesAvailable: boolean
  /** 引擎自报限制 */
  caveats: string[]
}

/** 落盘的完整报告 */
export interface WatchReport {
  /** schema 版本：将来改结构时用来判断要不要迁移 */
  schema: 1
  key: string
  episode: number
  /**
   * 视频本身的信息。
   *
   * `hasAudio` / `hasSubtitle` 是**探测结果**（ffprobe 给的），不是"这次有没有取到"：
   *   - hasAudio=true 而 `loudness` / `audio` 都没有 = 音轨在，但我们没做音频分析
   *   - 影评 prompt 需要它：模型只收到静帧，不给这个字段它会以为"片源没有音轨"，
   *     然后在 caveats 里写下"全片无音频轨"这种**事实错误**（2026-11-17 实测两次都出现）
   * 老报告没有这两个字段，所以是可选的。
   */
  video: Omit<VideoRef, 'animeKey' | 'episode'> & {
    hasAudio?: boolean
    hasSubtitle?: boolean
  }
  /** 每个环节实际用的后端，写进报告让人知道这份结果是谁算的 */
  engine: {
    storyboard: string
    cut: string
    transcript: string
    motion: string
    music: string
  }
  shots: Array<Shot & {
    motion?: ShotMotion
    /** 这个镜头（按起点）落在哪张宫格图的哪一格 */
    cell?: { sheet: number; x: number; y: number }
    /** 镜头时长（秒）；grid6 由切点推导，storyboard 是格子跨度 */
    duration?: number
    /** 代表帧时刻 */
    frameAt?: number
  }>
  cuts: Cut[]
  /** 弹幕摘要（Kazumi 下载缓存自带 danmaku.json，没有就是 undefined） */
  danmaku?: DanmakuSummary
  transcript?: {
    source: string
    segments: Segment[]
    /** 引擎自报的不可信项，例如 `cuts unreliable here` */
    notes?: string[]
    /** 识别到的说话人数量。只有做了说话人分离的引擎会给（外挂字幕没有） */
    speakers?: number
  }
  motion?: {
    /** 整集折线：[秒, 变化分] */
    curve: Array<[number, number]>
    perShot: number[]
  }
  /**
   * 音轨响度（EBU R128），来自 storyboard 的 audio 条。
   *
   * 它和 `audio`（配乐证据）是**两件事**：
   *   - loudness 是"这一集有多大声"的原始测量，谁都能复核
   *   - audio 是"这段是不是音乐、什么调式"的推断，需要 MEE
   * Phase 1 只有前者；Phase 4 接 MEE 之后两者都有。
   */
  loudness?: {
    mean: number
    peak: number
    /** 每 step 秒一个采样，单位 LUFS */
    series: number[]
    step: number
    /** 静音区间（秒） */
    silences: Array<[number, number]>
  }
  /** 这次排版实际用的参数，写进报告便于"同样一集下次要多久/多少图"的复盘 */
  render?: {
    strategy: string
    sheets: number
    frames: number
    fill: number
    canvas: { width: number; height: number }
    tiers: Record<string, number>
  }
  audio?: {
    windows: MusicEvidence[]
    /** 引擎标识，例如 `music-evidence-engine@0.1.5` */
    engine?: string
    /** 整集读数（BPM / 调性 / LUFS / 段落边界 / 可用性） */
    summary?: MusicAnalysisSummary
    /**
     * 整集推断标签（固定词表 + 四维查表，不是听感；见 `MusicEvidence.inferred`）。
     * 为什么放在整集而不是 `windows[]`：它描述的是这一集，不是某一段。
     */
    inferred?: MusicEvidence['inferred']
    /**
     * 分轨结果（可选步骤）。没有就是"没做分轨"，不是"没有乐器" ——
     * 乐器候选在 `inferred.instruments` 里，那是 YAMNet 在混音上判的，与分轨无关。
     */
    stems?: MusicStems
    /** 引擎与适配器自报的限制（缺分轨、和弦不可用…） */
    notes?: string[]
  }
  sheets: Sheet[]
  report?: {
    markdown: string
    model: string
    tokens: number
    at: string
  }
  budget: BudgetLedger
  timing: {
    total: number
    probe?: number
    scan?: number
    render?: number
    danmaku?: number
    transcript?: number
    motion?: number
    music?: number
    analyze?: number
  }
  /** 生成这一份时的时间与软件版本，便于排查"旧报告为什么长这样" */
  created: string
  appVersion: string
  /** 引擎警告：不致命但要让人知道的分析局限（例如「连续运镜导致切点数不可信」） */
  notes?: string[]
}

/** 引擎就绪状态。所有 Provider 都返回它，缺依赖时**不抛错**，让 pipeline 降级。 */
export interface ReadyState {
  ok: boolean
  /** ok=false 时必填：缺什么、怎么补 */
  reason?: string
  /** 给 UI 的补充说明（版本号、路径等） */
  detail?: string
}
