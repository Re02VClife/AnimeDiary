/**
 * server/review-fanout — 分集子任务 + 汇总的 prompt 与解析
 *
 * 为什么需要它：整季影评把「所有集的图 + 所有集的报告」塞进**一次**调用。
 * 6 集 × 18 张 = 108 张图，请求体近 30MB、输入 9 万 token —— 上下文没爆，但
 * 上传/prefill 很慢，而且模型要在一口气里兼顾 6 集，容易写成流水账。
 *
 * 改成「每集一个子任务」后：
 *   1. 每集单独调用（只看这一集的 12–100 张图 + 这一集的报告），产出结构化小结；
 *   2. 最后只把 N 份**文字小结**（不带图）交给汇总调用，生成整季影评。
 * 好处：单请求上下文小、可复用缓存、某一集失败只丢那一集；
 * 代价：调用次数 = 集数 + 1，token 总量通常更高（每集都要重新描述一遍画面）。
 *
 * 这个文件只放**纯函数**（prompt 构建 + 解析），不碰 fs/网络 —— 便于单测。
 */

/** 单集小结（子任务的产物；只保留汇总需要的字段，避免上下文膨胀） */
export interface EpisodeBrief {
  episode: number
  /** 3–6 条，每条以 [mm:ss] 开头 */
  points: string[]
  /** 只评有把握的维度（听不到音频就不评音声） */
  scores: Array<{ dimension: string; value: number; reason?: string }>
  /** 0–3 条可引用的原话 */
  quotes: string[]
  /** 看不清/听不到的地方 */
  caveats: string[]
}

/** 秒 → mm:ss（和 review.ts 的 clock 同一口径，这里独立一份避免循环依赖） */
function clock(seconds: number): string {
  const total = Math.max(0, Math.round(seconds))
  const mm = Math.floor(total / 60)
  const ss = total % 60
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
}

/**
 * 一集的配乐证据 → 提示词里的几行（单次模式与 fanout 共用同一口径）。
 *
 * 分两类，界线不能糊：
 *   - **测量值**（响度/起音率/段落边界）原样报数，可以被第三方复核；
 *   - **推断**（MusicNN 50 类标签、四维查表、AudioSet 声源线索）单独一行、前缀写死
 *     "推测"，并且带分值 —— 引擎给的标签分只有 0.1–0.3，不写分值模型会当判定用。
 *
 * 仍然不做"好听/不好听"的概括：那要留给模型判断，而且它必须基于这些数。
 * 返回 null = 这一集没有配乐证据（没装 MEE 或关掉了），提示词里就不出现这一节。
 */
export function formatMusicEvidence(report: {
  episode: number
  audio?: {
    windows: Array<{ from: number; to: number; measurements: { loudness?: number; onsetRate?: number } }>
    summary?: {
      bpm?: number
      tempoStable?: boolean
      key?: string
      keyConfidence?: number
      lufs?: number
      energyStd?: number
      onsetRate?: number
      boundaries: Array<{ t: number; jumpDb?: number }>
    }
    inferred?: {
      tags?: string[]
      tagScores?: Record<string, number>
      instruments?: string[]
      vocal?: boolean
      impression?: string[]
      events?: string[]
    }
    stems?: {
      model?: string
      ratios: Record<string, number>
      vocals?: { present?: boolean; label?: string; ratio?: number }
      instrumental?: Array<[number, number]>
      blocks?: Array<{ from: number; to: number; ratios: Record<string, number> }>
    }
    notes?: string[]
  }
}): string | null {
  const audio = report.audio
  if (!audio || !Array.isArray(audio.windows) || audio.windows.length === 0) return null
  const s = audio.summary
  const head = [
    typeof s?.bpm === 'number' ? `BPM ${s.bpm}${s.tempoStable ? '（稳定）' : ''}` : '',
    s?.key ? `调性候选 ${s.key}${typeof s.keyConfidence === 'number' ? `（置信 ${s.keyConfidence.toFixed(2)}）` : ''}` : '',
    typeof s?.lufs === 'number' ? `整集 ${s.lufs} LUFS` : '',
    typeof s?.energyStd === 'number' ? `能量起伏 σ ${s.energyStd}dB` : '',
    typeof s?.onsetRate === 'number' ? `起音 ${s.onsetRate}/秒` : '',
  ].filter(Boolean).join('，')

  // 整集 30–60 段，全给会吃掉几千 token；均匀抽 14 段覆盖全片
  const windows = audio.windows
  const step = Math.max(1, Math.ceil(windows.length / 14))
  const picked = windows.filter((_, index) => index % step === 0).slice(0, 14)
  const rows = picked.map((w) => {
    const loud = typeof w.measurements?.loudness === 'number' ? `${w.measurements.loudness}dB` : '响度未知'
    const onset = typeof w.measurements?.onsetRate === 'number' ? ` 起音${w.measurements.onsetRate}/秒` : ''
    return `  [${clock(w.from)}–${clock(w.to)}] ${loud}${onset}`
  })
  const jumps = (s?.boundaries ?? []).slice(0, 8).map((b) => (
    `[${clock(b.t)}]${typeof b.jumpDb === 'number' ? `+${b.jumpDb}dB` : ''}`
  )).join(' ')

  // 推断层单独一行：标签带分值、四维写"查表"、声源写"线索"。
  // 只给 4 个标签、3 个声源线索 —— 这一段是补充线索，不是主证据，别让它吃掉 token。
  const inferred = audio.inferred
  const tagText = (inferred?.tags ?? [])
    .slice(0, 4)
    .map((tag) => {
      const score = inferred?.tagScores?.[tag]
      return typeof score === 'number' ? `${tag} ${score}` : tag
    })
    .join('/')
  const inferredBits = [
    tagText ? `标签 ${tagText}` : '',
    inferred?.impression?.length ? `四维 ${inferred.impression.join('/')}` : '',
    inferred?.events?.length ? `声源线索 ${inferred.events.slice(0, 3).join('/')}` : '',
    typeof inferred?.vocal === 'boolean' ? `人声 ${inferred.vocal ? '有' : '无'}` : '',
  ].filter(Boolean)

  // 分轨（可选步骤）：只报能量占比、人声判定、纯器乐区间。
  // 逐 16 秒的块不往提示词里放 —— 那是给"哪里变了"用的，8 行也说不清，还吃 token。
  const stems = audio.stems
  const stemBits: string[] = []
  if (stems?.ratios) {
    const order = ['vocals', 'drums', 'bass', 'other', 'guitar', 'piano']
    const names = [
      ...order.filter((name) => typeof stems.ratios[name] === 'number'),
      ...Object.keys(stems.ratios).filter((name) => !order.includes(name)),
    ]
    const text = names.map((name) => `${STEM_LABELS[name] ?? name} ${stems.ratios[name]}`).join('/')
    if (text) stemBits.push(text)
  }
  if (stems?.vocals?.label) stemBits.push(`判定 ${stems.vocals.label}`)
  if (stems?.instrumental?.length) {
    const ranges = stems.instrumental
      .slice(0, 3)
      .map(([start, end]) => `${clock(start)}–${clock(end)}`)
      .join('、')
    if (ranges) stemBits.push(`纯器乐 ${ranges}`)
  }
  const stemsLine = stemBits.length > 0
    ? `\n  分轨（Demucs${stems?.model ? ` ${stems.model}` : ''}，能量占比不是时长）：${stemBits.join(' · ')}`
    : ''

  return `E${report.episode}（${head || '只有分段响度'}）：\n${rows.join('\n')}`
    + `${jumps ? `\n  段落边界：${jumps}` : ''}`
    + `${inferredBits.length > 0
      ? `\n  推测（固定词表标签 + 查表四维，不是听感，别写成流派结论）：${inferredBits.join(' · ')}`
      : ''}`
    + `${stemsLine}`
    + `${audio.notes?.length ? `\n  注意：${audio.notes.slice(0, 3).join('；')}` : ''}`
}

/** 分轨名 → 中文（提示词里全用中文，模型不必猜 `other` 是什么） */
const STEM_LABELS: Record<string, string> = {
  vocals: '人声',
  drums: '鼓',
  bass: '贝斯',
  other: '其他',
  guitar: '吉他',
  piano: '钢琴',
}

/**
 * 整季速览的一行：这一集的**客观规模**，不含任何剧情判断。
 *
 * 刻意不依赖 `WatchReport` 类型（这个文件保持零 import），调用方自己映射。
 */
export interface SeasonOverviewRow {
  episode: number
  /** 片长（秒） */
  duration: number
  shots: number
  cuts: number
  /** 台词字符总数（没有台词/没做 ASR 就不传） */
  transcriptChars?: number
  /** 有效弹幕条数 */
  danmaku?: number
  /** 分镜图张数 */
  sheets: number
}

/**
 * 整季速览：给每个单集子任务的"我在季内的位置"。
 *
 * 为什么需要它：子任务是盲的 —— 它只知道自己在第几集，不知道别的集什么规模。
 * 但**不能给它前面几集的 AI 小结**：那要等前序子任务完成，等于把并行又变回串行，
 * 而且前序小结本身是"推测"，跨集引用会叠加错误。
 *
 * 所以给的是一组**测量值**（时长/镜头/切点密度/台词量/弹幕量），子任务能据此判断
 * "我这一集是打戏集还是文戏集、在全季里偏快还是偏慢"，而这些数字不需要任何前置调用。
 *
 * 提示词里必须写死"这不是剧情" —— 否则模型会把"E4 切点最多"写成"E4 信息量最大"。
 */
export function buildSeasonOverview(rows: SeasonOverviewRow[]): string {
  if (rows.length === 0) return ''
  const lines = [...rows]
    .sort((a, b) => a.episode - b.episode)
    .map((row) => {
      const bits = [`时长 ${clock(row.duration)}`, `镜头 ${row.shots}`, `切点 ${row.cuts} 次`]
      // 切点密度比裸次数有用：24 分钟 480 次和 12 分钟 480 次是两种节奏
      if (row.duration > 0) bits.push(`约 ${(row.cuts / (row.duration / 60)).toFixed(1)} 次/分`)
      if (typeof row.transcriptChars === 'number' && row.transcriptChars > 0) bits.push(`台词 ${row.transcriptChars} 字`)
      if (typeof row.danmaku === 'number' && row.danmaku > 0) bits.push(`弹幕 ${row.danmaku} 条`)
      bits.push(`分镜 ${row.sheets} 张`)
      return `  E${row.episode}：${bits.join(' / ')}`
    })
  return [
    '【整季速览（客观测量，不是剧情）】',
    ...lines,
    '这些数字只说明每集的规模与剪辑密度，**不含任何剧情信息**。',
    '可以据此判断本集在全季里偏快/偏慢、是不是打戏集，但不要从数字编造事件。',
  ].join('\n')
}

export interface BriefPromptInput {
  title: string
  episode: number
  duration: number
  shots: number
  cuts: number
  sheetCount: number
  /** 镜头时间码（已截断到前 40 个） */
  shotLines: string[]
  /** 台词行（已抽样，含 [mm:ss] 与 S01 编号） */
  dialogueLines: string[]
  /** 弹幕行（已抽样） */
  danmakuLines: string[]
  /** 配乐证据行（`formatMusicEvidence` 的产物；没有就不传） */
  musicLines?: string[]
  /**
   * 整季速览（`buildSeasonOverview` 的产物）。
   *
   * 只含测量值、不含剧情 —— 这是它能进单集子任务的前提：它不依赖任何前置调用，
   * 所以并行跑的时候每一集拿到的都是同一份完整速览。
   */
  seasonOverview?: string
  userScores: string
  /**
   * 维度定义（模板里每个维度的 description）。
   * 光给「电波 / 沉浸」这几个词，模型只能猜它们指什么。
   */
  dimensionHints?: Record<string, string>
  /**
   * 片源有没有音轨（ffprobe 的探测结果）。
   *
   * 不传的话模型只知道"我没收到音频"，会写成"全片无音频轨" —— 那是**事实错误**
   * （2026-11-17 实测两次都出现在 caveats 里）。有音轨时要让它知道：
   * 是"听不到"，不是"没有"。
   */
  hasAudio?: boolean
  /**
   * 允许评的维度（模板维度）。
   *
   * 用户没打分时也必须传默认八维 —— 不传的话模型会自己编「角色 / 搞笑 / 演出」
   * （2026-11-17 实测踩到，雷达图上多出三条不存在的轴）。
   */
  dimensions: string[]
}

const BRIEF_SYSTEM = [
  '你是一位资深的动画评论者，正在为一部番剧的**单集**做分析。',
  '',
  '你只负责这一集，输出一份给「整季汇总」用的结构化小结。铁律：',
  '1. **points 每条都要带时间码**，写清"发生了什么/为什么重要"，不要空话。',
  '2. **只评你有把握的维度**：看不清作画就不要评作画；',
  '   音频同理 —— 但如果你收到了【配乐证据】（响度/起音率/段落边界），就可以评「声音设计」',
  '   （响度层次、静音与爆发的用法、节奏密度），这时要标 `"inferred"` 并在 reason 里说明"依据是测量不是听感"。',
  '   没把握的维度**直接不写**，比编一个分数好得多。',
  '3. **quotes 是可引用的原话**（台词/弹幕），标明来源；没有就空数组。',
  '4. **caveats 老实写**你看不清/听不到的东西。',
  '5. 不要写完整影评正文 —— 汇总那一步会写。你只提供素材。',
  '6. **你收到的是静帧，没有声音**；但片源可能有音轨。音频维度只能写「听不到，无法判断」，',
  '   **不要断言「全片无音频轨」** —— 素材里会注明片源到底有没有音轨。',
  '7. 如果给了【整季速览】，那是各集的**测量值**（时长/镜头/切点密度/台词量），不含剧情。',
  '   可以用来判断本集的节奏在全季里的位置（"这一集明显更碎"），**不能**从数字推断发生了什么。',
  '',
  '输出必须是 JSON，不要任何解释文字。',
].join('\n')

/**
 * 单集小结的 prompt。
 *
 * 刻意**不**给整季的镜头/台词/弹幕，只给这一集 —— 这就是"子代理只看一集"的边界。
 */
export function buildEpisodeBriefPrompt(input: BriefPromptInput): { system: string; prompt: string } {
  const audioNote = input.hasAudio === true
    ? '；片源有音轨（本次没做音频分析，你听不到）'
    : input.hasAudio === false
      ? '；片源无音轨'
      : ''
  const prompt = [
    `【作品】${input.title}`,
    `【这一集】E${input.episode}（时长 ${clock(input.duration)}，${input.shots} 个镜头，${input.cuts} 个切点，分镜图 ${input.sheetCount} 张${audioNote}）`,
    '',
    // 整季速览放在这里：先给"我在季内的位置"，再看用户锚点和本集素材
    ...(input.seasonOverview ? [input.seasonOverview, ''] : []),
    '【用户自己的维度评分 —— 你的锚点】',
    input.userScores,
    '',
    '【镜头时间码（节选）】',
    ...(input.shotLines.length > 0 ? input.shotLines : ['  （没有镜头数据）']),
    '',
    ...(input.dialogueLines.length > 0
      ? [
          '【台词（字幕文件或本地 ASR，同音字可能有错）】',
          '`S01`/`S02` 是说话人编号，**编号本身不是角色名**，不要自己把编号和角色对上号。',
          ...input.dialogueLines,
          '',
        ]
      : []),
    ...(input.danmakuLines.length > 0
      ? [
          '【观众弹幕（按时间，已过滤广告/刷屏）】',
          '这是**真实观众**的反应，引用时要写清楚"弹幕在说"，不要当成你自己的判断。',
          ...input.danmakuLines,
          '',
        ]
      : []),
    ...(input.musicLines && input.musicLines.length > 0
      ? [
          '【配乐证据（本地测量，不是听感）】',
          '响度单位 dBFS（越接近 0 越响）；起音率 = 每秒音符/打击事件数；段落边界是声学变化点，',
          '**不是**"这里是副歌"这种结论。可以据此判断声音怎么参与叙事，不要评价旋律。',
          ...input.musicLines,
          '',
        ]
      : []),
    '【输出 JSON 结构】',
    '{',
    '  "episode": ' + input.episode + ',',
    '  "points": ["[12:34] 这一段的落幅把前面的伏笔收掉了", "..."],',
    '  "scores": [{ "dimension": "剧情", "value": 8.6, "reason": "一句话理由" }],',
    '  "quotes": ["原话/弹幕原句"],',
    '  "caveats": ["听不到音频，音声未评"]',
    '}',
    '',
    'points 给 3–6 条；scores 只给你有把握的维度；quotes 0–3 条；caveats 0–3 条。',
    '维度**只能用这几个**（一个字都不要改）：' + input.dimensions
      .map((name) => {
        const hint = input.dimensionHints?.[name]
        return hint ? `${name}（${hint}）` : name
      })
      .join(' / '),
  ].join('\n')

  return { system: BRIEF_SYSTEM, prompt }
}

/** 解析单集小结。解析不出来返回 null（调用方记一条失败，不中断整季）。 */
export function parseEpisodeBrief(text: string, episode: number): EpisodeBrief | null {
  const match = text.match(/\{[\s\S]*\}/)
  if (!match) return null
  let raw: unknown
  try {
    raw = JSON.parse(match[0])
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>

  const points = Array.isArray(record.points)
    ? record.points.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : []
  const quotes = Array.isArray(record.quotes)
    ? record.quotes.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : []
  const caveats = Array.isArray(record.caveats)
    ? record.caveats.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : []

  const scores: EpisodeBrief['scores'] = []
  if (Array.isArray(record.scores)) {
    for (const item of record.scores) {
      if (!item || typeof item !== 'object') continue
      const entry = item as Record<string, unknown>
      const dimension = typeof entry.dimension === 'string' ? entry.dimension.trim() : ''
      const value = Number(entry.value)
      if (!dimension || !Number.isFinite(value)) continue
      scores.push({
        dimension,
        value: Math.max(0, Math.min(10, value)),
        ...(typeof entry.reason === 'string' && entry.reason.trim() ? { reason: entry.reason.trim() } : {}),
      })
    }
  }

  // 一条素材都没有就当失败，避免把空小结喂给汇总
  if (points.length === 0 && scores.length === 0) return null

  return {
    episode,
    points: points.slice(0, 8),
    scores,
    quotes: quotes.slice(0, 4),
    caveats: caveats.slice(0, 4),
  }
}

export interface SeriesSummaryInput {
  title: string
  episodeRange: string
  briefs: EpisodeBrief[]
  /** 用户维度分（"剧情 8 / 作画 7.9"） */
  userScores: string
  /** 整季统计（镜头数、图数、集数） */
  stats: { episodes: number; shots: number; sheets: number }
  /** 用户写的评价（截断） */
  userReview?: string
  /** 集号列表，用于告诉模型时间轴只能引用这些集 */
  episodes: number[]
  /**
   * 这一批里**没有拿到小结**的集号（子任务失败 / 解析失败 / 重试后仍为半截 JSON）。
   *
   * 为什么必须显式传：并行跑的时候失败面会同时出现好几集，而汇总的 prompt 里
   * 只有"收到的那几份" —— 模型**不知道**少了几集。不告诉它，它会把缺掉的集
   * 当成"没发生什么"，把缺口两侧的因果直接接起来，写出一个没有 E3/E5 的"骨架"。
   */
  missingEpisodes?: number[]
  /** 用户模板的维度（汇总时只许用这几个） */
  dimensions: string[]
  /** 维度定义（模板 description），让模型知道「电波 / 沉浸」具体指什么 */
  dimensionHints?: Record<string, string>
  /**
   * 盲评：默认 `true` —— 不把用户评分 / 点评交给模型。
   *
   * 和单次模式（`review.ts` 的 buildPrompt）必须一致：以前这里没接这个旗标，
   * SUMMARY_SYSTEM 固定写着"明确说出你在哪些地方不同意他"，
   * 而盲评时 userScores 传的是"（盲评：未提供用户评分）" —— 提示词自相矛盾。
   */
  blind?: boolean
}

function buildSummarySystem(blind: boolean, hasGaps = false): string {
  return [
    '你是一位资深的动画评论者，正在为个人番剧记录应用写一篇**整季**影评。',
    '',
    '你手上没有分镜图，只有**每一集的分析小结**（points / 初评 / 引用）。所以：',
    '1. **不要假装看过画面**。能跨集归纳的是结构、节奏、人物弧线、制作水准的走向；',
    '   需要具体画面佐证时，引用小结里已有的时间码，不要自己编画面细节。',
    '2. **每个判断都要能指到具体集数和时间码**。说不出的不要写。',
    blind
      ? '3. **独立判断**：你没有看到用户的评分，按自己的标准打分，不要猜测用户想听什么。'
      : '3. **你的评分和用户评分是两回事**：明确说出你在哪些地方不同意他。',
    '4. **不要写成"第 1 集讲了…第 2 集讲了…"的流水账**。整季影评要回答：',
    '   这部剧的骨架是什么、哪几集是支点、它的毛病是不是结构性的。',
    '5. 正文不超过 1200 字；timeline 6–10 条；每个维度 reason 不超过 40 字。',
    '6. **列出的每个维度都必须出现在 scores 里**：有直接证据的给分并标 `"confidence":"direct"`；',
    '   只能间接推断的也要给分、标 `"inferred"` 并说清从什么推的；完全无从判断给 `"value":null` + `"none"`。',
    '   **禁止用 5.0 当作"不知道"的占位分。**',
    '7. **「沉浸」= 音声 × 视觉 × 氛围 的协同度**（配乐段落与画面切换是否同步、镜头节奏、台词与观众反应）。',
    '   reason 至少引用两类证据；只有一类时必须标 inferred。',
    '8. **「电波」是看完之后的第一印象总分**，不是其它维度的平均；正文结尾写一句第一印象，电波 reason 引用它。',
    '9. 【配乐证据】是**本地测量**，不是听感：「音声」评声音设计（响度层次/静音用法/节奏密度），',
    '   不要评旋律、编曲、声优演技；这类判断给分并标 inferred。只有连测量都没有时才允许 null。',
    ...(hasGaps
      ? [
          '10. **本次素材有缺口**：prompt 的【覆盖缺口】列出了没有分集小结的集。',
          '    缺口两侧的因果**不要直接接起来**；跨过缺口的"支点/结构"判断必须标 inferred，',
          '    并在 caveats 里点明缺了哪几集。不要把"没有小结"理解成"这一集没发生什么"。',
        ]
      : []),
    '',
    '输出必须是 JSON，不要任何解释文字。',
  ].join('\n')
}

/** 汇总 prompt：输入只有文字小结，没有图 —— 这正是"避免上下文爆满"的关键。 */
export function buildSeriesSummaryPrompt(input: SeriesSummaryInput): { system: string; prompt: string } {
  // 缺口要先归一化：重复/非法集号会让提示词自相矛盾（"缺 E3、E3"）
  const missing = [...new Set(
    (input.missingEpisodes ?? []).filter((ep) => Number.isInteger(ep) && ep > 0),
  )].sort((a, b) => a - b)
  const briefLines: string[] = []
  for (const brief of input.briefs) {
    const lines: string[] = [`E${brief.episode}：`]
    for (const point of brief.points.slice(0, 6)) lines.push(`  · ${point}`)
    if (brief.scores.length > 0) {
      lines.push(`  · 本集初评：${brief.scores.map((s) => `${s.dimension} ${s.value}`).join(' / ')}`)
    }
    if (brief.quotes.length > 0) lines.push(`  · 引用：${brief.quotes.slice(0, 3).join(' | ')}`)
    if (brief.caveats.length > 0) lines.push(`  · 注意：${brief.caveats.join('；')}`)
    briefLines.push(lines.join('\n'))
  }

  const prompt = [
    `【作品】${input.title}`,
    `【范围】${input.episodeRange}（共 ${input.stats.episodes} 集，${input.stats.shots} 个镜头，${input.stats.sheets} 张分镜）`,
    '',
    ...(missing.length > 0
      ? [
          `【覆盖缺口】本批应有 ${input.stats.episodes} 集，实际只收到 ${input.briefs.length} 集的小结；`
          + `${missing.map((ep) => `E${ep}`).join('、')} 没有任何素材。`,
          '- 不要把「没有小结」当成「这一集没发生什么」；缺口两侧的因果**不要直接接起来**。',
          '- 跨过缺口的支点/结构判断，confidence 用 "inferred"，并在 caveats 里写明缺了哪几集。',
        ]
      : []),
    '【用户自己的判断 —— 你的锚点】',
    `维度评分：${input.userScores}`,
    input.userReview ? `用户写的评价：\n"""\n${input.userReview.slice(0, 1500)}\n"""` : '',
    '',
    '【各集分析小结（子任务产出）】',
    ...briefLines,
    '',
    '【引用格式】',
    '时间码写成 `[mm:ss]`；时间轴只能引用这些集：' + input.episodes.map((ep) => `E${ep}`).join('、'),
    '',
    '【输出 JSON 结构】',
    '{',
    '  "scores": [{ "dimension": "剧情", "value": 8.1, "confidence": "direct", "reason": "一句话说清为什么",',
    '               "evidence": [{ "episode": 1, "t": 754, "note": "具体是什么" }] }],',
    '  "markdown": "整季影评正文（Markdown，1200 字以内，带 [mm:ss] 时间码）",',
    '  "timeline": [{ "episode": 1, "t": 754, "text": "这个时间点发生了什么/说明了什么" }],',
    '  "citations": [],',
    '  "spoiler": "涉及结局/反转的段落，没有就空字符串",',
    '  "caveats": ["总结过程中不确定的地方"]',
    '}',
    '',
    '**下面每个维度都必须出现**（一个字都不要改）：' + (input.dimensions.length > 0
      ? input.dimensions
        .map((name) => {
          const hint = input.dimensionHints?.[name]
          return hint ? `${name}（${hint}）` : name
        })
        .join(' / ')
      : Array.from(new Set(input.briefs.flatMap((brief) => brief.scores.map((s) => s.dimension)))).join(' / ')),
    '0–10 分，允许一位小数；每个分数都必须有 reason，能给出 evidence 就必须给。',
    '没把握的维度给 `"value": null` + `"confidence": "none"` 并写明缺什么 —— **不要用 5.0 充数**。',
  ].filter((line) => line !== '').join('\n')

  return { system: buildSummarySystem(input.blind !== false, missing.length > 0), prompt }
}
