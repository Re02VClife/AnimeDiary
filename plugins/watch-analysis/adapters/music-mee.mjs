/**
 * adapters/music-mee — 配乐证据（Music Evidence Engine）
 *
 * 这个 adapter 存在的理由：影评的「音声 / 沉浸」两维以前**没有任何依据** ——
 * grid6 只抽画面帧，报告里 `loudness` 是 null，模型只能写"听不到，无法判断"。
 * 接了 MEE 之后，模型至少拿到一组**可复核的测量**（响度/动态/起音密度/结构边界），
 * 能在这些数上做"声音怎么参与叙事"的判断。
 *
 * ⚠️ 边界（写进注释也写进 prompt）：这些是**测量**，不是鉴赏。
 * 「BPM 123」是测出来的；「这段配乐很燃」不是。所以端口把两者的字段分开，
 * 上层提示词只许引用测量值。
 *
 * 推断层（2026-12-10 补）：引擎其实还产出一层"像什么"——MusicNN 的 50 类标签
 * （slow / quiet / classical …）和四维查表（明暗=谱质心、快慢=BPM、强弱=RMS、冷暖=调式）。
 * 但它**只在文本模式里**（`--json` 的顶层键里没有 musicnn，也没有四维），
 * 所以我们得为它单跑一遍，取出来的东西一律进 `inferred`、标"推测"。
 *
 * 三条实测约束：
 *   1. **CLI 会往 stdout 打人类可读进度**（`[结构] 10 个候选边界…`），JSON 是多行
 *      pretty-print 跟在后面 —— 直接 JSON.parse(stdout) 必炸。`parseMeeJson()` 负责抠。
 *   2. **必须先把视频抽成 wav**。MEE 只吃音频文件；我们用 22050Hz 单声道
 *      （引擎自己的 sample_rate 就是 22050，多给的采样率它也会降）。
 *   3. **CPU 上不快**：3 分钟音频约 5 秒，24 分钟约 40–60 秒（见下）。
 *      所以它是可选步骤（`options.music === 'off'` 可关），失败也只是降级、不影响切镜。
 *   4. **两遍 = 两倍时间**：推断层要第二遍（整集再分析一次），所以它可单独关
 *      （`analyze(video, { inferred: false })`），且必须让 log 说清楚。
 */
import { execFile, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const runFile = promisify(execFile)

export const MEE_SOURCE = 'music-evidence-engine'
/** CLI 的模块入口：`python -m music_evidence_engine <wav> --json` */
const MEE_MODULE = 'music_evidence_engine'
/** 抽音频用的采样率：和引擎内部一致，别用 44100 白占内存 */
const SAMPLE_RATE = 22050
/** 单次分析最多保留多少个能量段（24 分钟实测 30–60 段，全给会让提示词爆掉） */
const MAX_WINDOWS = 40
/** 段边界最多保留几条 */
const MAX_BOUNDARIES = 12
/** 无人声区间最多保留几段（给提示词够用就行） */
const MAX_INSTRUMENTAL = 6
/** 分轨的 16 秒块最多保留几块（24 分钟约 90 块，全给会吃掉几千 token） */
const MAX_STEM_BLOCKS = 40

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** 裸命令名交给 PATH；带路径的必须存在 */
function existsOrCommand(candidate) {
  if (typeof candidate !== 'string' || candidate.trim() === '') return false
  if (candidate.includes(path.sep) || /^[a-zA-Z]:/.test(candidate)) return fs.existsSync(candidate)
  return true
}

/**
 * Python 候选。MEE 是纯 CPU 的 pip 包，通常装在系统 python 里，
 * 所以 PATH 优先；同时认 conda 环境（有人会装在专用 env 里）。
 */
export function pythonCandidates(env = process.env) {
  const home = env.USERPROFILE || env.HOME || ''
  const list = []
  if (env.ANIMEDIARY_MEE_PYTHON) list.push(env.ANIMEDIARY_MEE_PYTHON)
  if (env.CONDA_PREFIX) {
    list.push(path.join(env.CONDA_PREFIX, 'python.exe'))
    list.push(path.join(env.CONDA_PREFIX, 'bin', 'python'))
  }
  if (home) {
    for (const root of ['miniconda3', 'anaconda3', '.conda']) {
      list.push(path.join(home, root, 'python.exe'))
      list.push(path.join(home, root, 'bin', 'python'))
    }
  }
  list.push('python', 'python3', 'py')
  return list
}

/**
 * 解析运行环境：哪个 python 装了 MEE、版本多少。
 *
 * 探测一次要 spawn 一个 python（约 0.5–1.5 秒），所以结果会被 `createMusicMeeProvider`
 * 缓存；deps 自检走的是自己的探测（`server/deps.ts`），两边口径一致即可。
 */
export function resolveMeeRuntime(env = process.env, run = runSync) {
  for (const candidate of pythonCandidates(env)) {
    if (!existsOrCommand(candidate)) continue
    const result = run(candidate, [
      '-c',
      `import ${MEE_MODULE} as m; print(getattr(m, "__version__", "unknown"))`,
    ])
    if (!result?.ok) continue
    const version = String(result.out ?? '').split(/\r?\n/).map((line) => line.trim()).reverse()
      .find((line) => /^(unknown|\d+\.\d+)/.test(line))
    return {
      ok: true,
      python: candidate,
      version: version && version !== 'unknown' ? version : undefined,
      detail: `${candidate}${version ? ` · MEE ${version}` : ''}`,
    }
  }
  return {
    ok: false,
    python: null,
    reason: '找不到装了 music-evidence-engine 的 Python',
    detail: 'python -m pip install music-evidence-engine（或安装官方 wheel）',
  }
}

/** 同步跑一个短命令（只用于环境探测） */
function runSync(exe, args) {
  try {
    const result = spawnSync(exe, args, {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      shell: false,
    })
    if (result.error) return null
    return { ok: result.status === 0, out: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
  } catch {
    return null
  }
}

/** 抽音频：只保留音轨，单声道 22050Hz（MEE 内部就是这个采样率） */
async function extractAudio(input, output, opts = {}) {
  const args = ['-y', '-loglevel', 'error']
  if (opts.start !== undefined) args.push('-ss', String(opts.start))
  if (opts.duration !== undefined) args.push('-t', String(opts.duration))
  args.push('-i', input, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE), output)
  await runFile('ffmpeg', args, { windowsHide: true, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 })
}

/**
 * 从混排输出里抠出 JSON。
 *
 * CLI 会先打一行人类可读的 `[结构] ...`，再打 pretty-print 的 JSON。
 * 所以：整体 parse 不行时，取第一个 `{` 到最后一个 `}` 之间。
 */
export function parseMeeJson(stdout) {
  const raw = String(stdout ?? '').trim()
  if (!raw) return null
  try {
    const direct = JSON.parse(raw)
    if (direct && typeof direct === 'object') return direct
  } catch {
    // 混了日志，继续抠
  }
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const sliced = JSON.parse(raw.slice(start, end + 1))
    return sliced && typeof sliced === 'object' ? sliced : null
  } catch {
    return null
  }
}

/* ── 文本模式的解析（推断层只能从这里取） ── */

/** 找第一条匹配的文本行；文本模式里每条结论就是一行 */
function findLine(stdout, pattern) {
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const text = line.trim()
    if (pattern.test(text)) return text
  }
  return ''
}

/**
 * `[标签] 模型预测标签(50 类,仅作辅助参考,不等同于流派识别): slow 0.23、quiet 0.20、classical 0.15`
 *
 * 为什么值得单独解析：`--json` 的输出里**没有** musicnn 这一段（2026-12-10 在 0.1.5 上
 * 逐键核对过：顶层只有 scope/summary/timeline/chords/confidence/measurements/sources/activity），
 * 而它恰恰是整条链路里最接近"这是什么音乐"的一层。
 *
 * 标签里有带空格的（`no vocals` / `male vocal` / `new age`），所以分数从**行尾**取。
 */
export function parseMeeTagLine(stdout) {
  const line = findLine(stdout, /^\[标签\]/)
  if (!line) return []
  const colon = Math.max(line.indexOf(':'), line.indexOf('：'))
  if (colon < 0) return []
  const tags = []
  for (const piece of line.slice(colon + 1).split('、')) {
    const match = piece.trim().match(/^(.+?)\s+(\d+(?:\.\d+)?)$/)
    if (!match) continue
    const score = Number(match[2])
    if (!Number.isFinite(score)) continue
    tags.push({ label: match[1].trim(), score })
  }
  return tags
}

/**
 * `[四维] 推测：偏暗 · 偏弱 · 偏暖（明暗=谱质心，快慢=BPM…）`
 *
 * 四维**凑不齐就不说**（引擎的约定：中间态宁可不提），所以个数不固定，
 * 不能按位置取第 1/2/3 个 —— 只能整串拿回去当"推测"。
 */
export function parseMeeImpression(stdout) {
  const line = findLine(stdout, /^\[四维\]/)
  if (!line) return []
  const open = line.indexOf('（')
  const body = open > 0 ? line.slice(0, open) : line
  const colon = Math.max(body.indexOf('：'), body.indexOf(':'))
  const tail = colon >= 0 ? body.slice(colon + 1) : body.replace(/^\[四维\]\s*/, '')
  return tail.split(/[·・]/).map((item) => item.trim()).filter(Boolean)
}

/**
 * `[听不到] 音符级的旋律、歌词和语言;乐器/人声只能给方向,不是识别`
 *
 * 引擎自己声明的能力边界。原样带给提示词，比我们替它总结可靠 ——
 * 模型看到这句就不会把标签写成"这首曲子是古典"。
 */
export function parseMeeHearingLimit(stdout) {
  const line = findLine(stdout, /^\[听不到\]/)
  return line ? line.replace(/^\[听不到\]\s*/, '').trim() : ''
}

/**
 * 文本模式的一次输出 → 端口要的 `inferred`。
 *
 * 全是推断：`tags` 是 50 类固定词表 + 低分，`impression` 是测量查表。
 * 什么都没解析出来就返回 null，让报告里干脆不出现这一节（而不是给一个空标签）
 */
export function mapMeeTextOutput(stdout) {
  const tags = parseMeeTagLine(stdout)
  const impression = parseMeeImpression(stdout)
  const hearingLimit = parseMeeHearingLimit(stdout)
  const inferred = {}
  if (tags.length > 0) {
    inferred.tags = tags.map((item) => item.label)
    inferred.tagScores = Object.fromEntries(tags.map((item) => [item.label, item.score]))
  }
  if (impression.length > 0) inferred.impression = impression
  return {
    inferred: Object.keys(inferred).length > 0 ? inferred : null,
    hearingLimit,
  }
}

/* ── 分轨（Demucs）的映射 ── */

/**
 * MEE 的 `stems` 块 → 端口要的 `MusicStems`。
 *
 * 三件必须保住的事实：
 *   - `ratios` 是**能量占比**，不是时长占比（能说"人声占 38% 能量"，不能说"38% 的时间在唱"）
 *   - `vocals` 的档位是引擎按 0.05 / 0.001 切的（有人声 / 人声很轻 / 纯器乐），标签照抄
 *   - `instrumental` 是分离结果的直接产物，串音会让区间偏短
 */
export function mapMeeStems(raw) {
  if (!raw || raw.available !== true) return null
  const stems = raw.stems && typeof raw.stems === 'object' ? raw.stems : {}
  const ratios = {}
  for (const [name, item] of Object.entries(stems)) {
    const ratio = Number(item?.ratio)
    if (Number.isFinite(ratio)) ratios[name] = Math.round(ratio * 1000) / 1000
  }
  if (Object.keys(ratios).length === 0) return null

  const vocalsRaw = raw.vocals && typeof raw.vocals === 'object' ? raw.vocals : {}
  const vocals = {
    ...(typeof vocalsRaw.present === 'boolean' ? { present: vocalsRaw.present } : {}),
    ...(typeof vocalsRaw.label === 'string' ? { label: vocalsRaw.label } : {}),
    ...(Number.isFinite(Number(vocalsRaw.ratio))
      ? { ratio: Math.round(Number(vocalsRaw.ratio) * 1000) / 1000 }
      : {}),
  }

  const instrumental = Array.isArray(raw.instrumental)
    ? raw.instrumental
      .map((item) => [Number(item?.start_sec ?? item?.a), Number(item?.end_sec ?? item?.b)])
      .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
      .map(([start, end]) => [Math.round(start), Math.round(end)])
      .slice(0, MAX_INSTRUMENTAL)
    : []

  // block_db 是「每条轨一份 16 秒块列表」，换算成「每块里谁占多少」才有可比性。
  const blockDb = raw.block_db && typeof raw.block_db === 'object' ? raw.block_db : {}
  const names = Object.keys(blockDb).filter((name) => Array.isArray(blockDb[name]))
  const blocks = []
  if (names.length > 0) {
    const count = Math.max(...names.map((name) => blockDb[name].length))
    for (let index = 0; index < Math.min(count, MAX_STEM_BLOCKS); index += 1) {
      const energyByName = {}
      let total = 0
      let from = NaN
      let to = NaN
      for (const name of names) {
        const item = blockDb[name][index]
        if (!item) continue
        if (!Number.isFinite(from)) from = Number(item.start_sec)
        if (!Number.isFinite(to)) to = Number(item.end_sec)
        const db = Number(item.db)
        if (!Number.isFinite(db)) continue
        const energy = 10 ** (db / 10)
        energyByName[name] = energy
        total += energy
      }
      if (total <= 0 || !Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue
      const share = {}
      for (const [name, energy] of Object.entries(energyByName)) {
        share[name] = Math.round((energy / total) * 100) / 100
      }
      blocks.push({ from: Math.round(from), to: Math.round(to), ratios: share })
    }
  }

  return {
    ...(typeof raw.model === 'string' ? { model: raw.model } : {}),
    ratios,
    ...(Object.keys(vocals).length > 0 ? { vocals } : {}),
    ...(instrumental.length > 0 ? { instrumental } : {}),
    ...(blocks.length > 0 ? { blocks } : {}),
  }
}

/** 把秒数夹到 [0, duration]；duration 无效时不夹 */
function clampSeconds(value, duration) {
  const n = Number(value)
  if (!Number.isFinite(n)) return 0
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, n)
  return Math.max(0, Math.min(duration, n))
}

/**
 * MEE 的 JSON → 端口要求的 `MusicResult`。
 *
 * 映射口径：
 *   - 每个 `timeline.energy` 段 = 一个 window（这是引擎自己按内容切的段，比固定窗更有意义）
 *   - `measurements` 只放**测出来的**：响度、起音率、段内结构边界、tempo
 *   - `inferred` 放 JSON 能给的推断：声源/环境音线索（YAMNet）、人声有/无、乐器候选（要分轨）
 *   - 空数组不能当结论传下去：`instruments: []` 在没装分轨时是"不知道"，不是"没有乐器"
 *   - 全局读数（BPM/调性/LUFS/可用性）进 `summary`，`notes` 放引擎自报的限制
 *   - 文本模式才有的那一层（MusicNN 标签 / 四维）由 `mapMeeTextOutput` 补，provider 负责合并
 */
export function mapMeeResult(parsed, { offset = 0, duration = 0 } = {}) {
  if (!parsed || typeof parsed !== 'object') return null
  const summary = parsed.summary && typeof parsed.summary === 'object' ? parsed.summary : {}
  const timeline = parsed.timeline && typeof parsed.timeline === 'object' ? parsed.timeline : {}
  const activity = parsed.activity && typeof parsed.activity === 'object' ? parsed.activity : {}
  const confidence = parsed.confidence && typeof parsed.confidence === 'object' ? parsed.confidence : {}
  const scope = parsed.scope && typeof parsed.scope === 'object' ? parsed.scope : {}

  const spanStart = Number(scope.start_sec)
  const spanEnd = Number(scope.end_sec)
  const base = Number.isFinite(spanStart) ? spanStart : 0
  const total = Number.isFinite(spanEnd - spanStart) && spanEnd > spanStart
    ? spanEnd - spanStart
    : Number(duration) > 0 ? Number(duration) : 0

  const loudness = summary.loudness && typeof summary.loudness === 'object' ? summary.loudness : {}
  const keyInfo = summary.key && typeof summary.key === 'object' ? summary.key : {}
  const energyRange = summary.energy_range_dbfs && typeof summary.energy_range_dbfs === 'object'
    ? summary.energy_range_dbfs
    : {}

  const boundaries = Array.isArray(timeline.section_boundaries)
    ? timeline.section_boundaries
      .map((item) => ({
        t: Number(item?.time_sec),
        jump: Number(item?.jump_db),
      }))
      .filter((item) => Number.isFinite(item.t))
      .slice(0, MAX_BOUNDARIES)
    : []

  const activitySegments = Array.isArray(activity.timeline) ? activity.timeline : []
  const energySegments = Array.isArray(timeline.energy) ? timeline.energy : []

  /** 找与这个能量段重叠最多的活动段（两边的切段口径可能略有不同） */
  function overlappingActivity(from, to) {
    let best = null
    let bestOverlap = 0
    for (const segment of activitySegments) {
      const start = Number(segment?.start_sec)
      const end = Number(segment?.end_sec)
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue
      const overlap = Math.min(to, end) - Math.max(from, start)
      if (overlap > bestOverlap) {
        bestOverlap = overlap
        best = segment
      }
    }
    return best
  }

  const windows = []
  for (const segment of energySegments.slice(0, MAX_WINDOWS)) {
    const start = Number(segment?.start_sec)
    const end = Number(segment?.end_sec)
    const mean = Number(segment?.mean_dbfs)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const activitySegment = overlappingActivity(start, end)
    const onsetRate = Number(activitySegment?.onset_rate)
    // 段内的声学变化边界（测量值，不是"这里是副歌"那种推断）
    // 边界通常正好落在段交界（前一段 end == 后一段 start），归给后一段更符合直觉
    const innerBoundaries = boundaries
      .filter((item) => item.t >= start && item.t < end)
      .map((item) => clampSeconds(item.t + offset, offset + total))
    windows.push({
      from: clampSeconds(start + offset, offset + total),
      to: clampSeconds(end + offset, offset + total),
      measurements: {
        ...(Number.isFinite(mean) ? { loudness: Math.round(mean * 10) / 10 } : {}),
        ...(Number.isFinite(onsetRate) ? { onsetRate: Math.round(onsetRate * 100) / 100 } : {}),
        ...(Number.isFinite(Number(summary.bpm)) ? { tempo: Number(summary.bpm) } : {}),
        ...(innerBoundaries.length > 0 ? { boundaries: innerBoundaries } : {}),
      },
    })
  }

  const activitySummary = activity.summary && typeof activity.summary === 'object' ? activity.summary : {}
  const reading = confidence.reading && typeof confidence.reading === 'object' ? confidence.reading : {}
  const caveats = Array.isArray(confidence.caveats) ? confidence.caveats.filter(Boolean) : []

  const notes = []
  // 哪些读数可信：引擎自己会标「可用 / 不可用」，这比我们猜准得多
  const unusable = Object.entries(reading)
    .filter(([, value]) => typeof value === 'string' && /不可用|unavailable/i.test(value))
    .map(([key]) => key)
  if (unusable.length > 0) notes.push(`引擎标记不可用：${unusable.join(' / ')}（这些读数不要当事实引用）`)
  const sources = parsed.sources && typeof parsed.sources === 'object' ? parsed.sources : {}

  // 推断层（JSON 能给的那一半）：声源/环境音线索、人声判定、乐器候选。
  // 全部挂 `inferred`，绝不进 measurements —— YAMNet 做的是**分类**不是分离：
  // 它说"像 Music / Tender music"和"这段配了弦乐"是两回事。
  const inferred = {}
  if (sources.available === true) {
    const hints = Array.isArray(sources.hints)
      ? sources.hints
      : (Array.isArray(sources.top) ? sources.top : [])
    const events = [...new Set(hints
      // AudioSet 的标签是层级串（`Bird vocalization, bird call, bird song`），
      // 只留第一段：提示词里一行要放三个，全串会把这一行撑到 80 字符还没进入正题
      .map((item) => String(item?.label ?? '').split(',')[0].trim())
      .filter(Boolean))]
      .slice(0, 6)
    if (events.length > 0) inferred.events = events

    const verdict = sources.vocal && typeof sources.vocal === 'object'
      ? String(sources.vocal.verdict ?? '')
      : ''
    if (verdict === '有') inferred.vocal = true
    else if (verdict === '无') inferred.vocal = false

    const instruments = Array.isArray(sources.instruments)
      ? sources.instruments.map((item) => String(item?.name ?? '').trim()).filter(Boolean).slice(0, 6)
      : []
    if (instruments.length > 0) inferred.instruments = instruments
    else notes.push('乐器清单是空的：要 Demucs 分轨才有（`--stems`），没装分轨不代表这一集没有乐器')

    if (sources.low_confidence === true) {
      notes.push('声源标签低置信：AudioSet 没有「抒情/慢板」这类类别，情绪词不可信，只当方向')
    }
  } else {
    // 2026-12-10 更正：以前这里写"未做音源分离"，真实原因其实是缺 YAMNet 资源
    // （yamnet.onnx 16 MB + class map），补上之后 available 就是 true。补装线索要写对，
    // 否则用户会以为"这个引擎只能测响度"。
    notes.push('没有声源/环境音线索：缺 YAMNet 资源（yamnet.onnx 约 16 MB + class map，放 ~/.music-evidence-engine/models/）')
  }
  if (caveats.length > 0) notes.push(...caveats.slice(0, 4))
  if (parsed.measurements?.structure_aware === false) notes.push('未启用结构感知，段落是按固定块切的')

  // 分轨（可选）：只有请求里带 `--stems` 才有这个键。
  const stems = mapMeeStems(parsed.stems)
  if (parsed.stems && parsed.stems.available !== true) {
    notes.push(`分轨不可用：${parsed.stems.reason || '引擎没给原因'}`)
  } else if (stems) {
    notes.push('分轨来自 Demucs 分离：有串音与人声拖尾；占比是**能量**不是时长，人声判定阈值 0.05')
  }

  return {
    windows,
    engine: MEE_SOURCE,
    ...(Object.keys(inferred).length > 0 ? { inferred } : {}),
    ...(stems ? { stems } : {}),
    summary: {
      ...(Number.isFinite(Number(summary.bpm)) ? { bpm: Number(summary.bpm) } : {}),
      ...(summary.tempo_stable === true ? { tempoStable: true } : {}),
      ...(keyInfo.best ? { key: String(keyInfo.best) } : {}),
      ...(Number.isFinite(Number(keyInfo.confidence)) ? { keyConfidence: Number(keyInfo.confidence) } : {}),
      ...(Number.isFinite(Number(loudness.lufs)) ? { lufs: Number(loudness.lufs) } : {}),
      ...(Number.isFinite(Number(loudness.rms_dbfs)) ? { rmsDbfs: Number(loudness.rms_dbfs) } : {}),
      ...(Number.isFinite(Number(loudness.peak_dbfs)) ? { peakDbfs: Number(loudness.peak_dbfs) } : {}),
      ...(Number.isFinite(Number(energyRange.std)) ? { energyStd: Number(energyRange.std) } : {}),
      ...(Number.isFinite(Number(activitySummary.onset_rate_per_sec))
        ? { onsetRate: Number(activitySummary.onset_rate_per_sec) }
        : {}),
      segments: windows.length,
      boundaries: boundaries.map((item) => ({
        t: clampSeconds(item.t + offset, offset + total),
        ...(Number.isFinite(item.jump) ? { jumpDb: item.jump } : {}),
      })),
      sourcesAvailable: sources.available === true,
      caveats: caveats.slice(0, 6),
    },
    notes,
  }
}

/** 杀进程树：python 可能再拉子进程（onnxruntime 有时会），单杀父进程会留孤儿 */
function killTree(child) {
  if (!child || child.killed || typeof child.pid !== 'number') return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    // 已经退出
  }
}

/** 超时：MEE 在 CPU 上约 0.25× 实时（24 分钟 ≈ 40–60 秒），给足余量 */
export function timeoutForDuration(duration) {
  const seconds = Number(duration)
  const base = Number.isFinite(seconds) && seconds > 0 ? seconds * 2 + 180 : 600
  return Math.round(Math.min(30 * 60, Math.max(120, base)) * 1000)
}

/**
 * 跑一次 CLI。不抛错：失败返回 `{ ok:false, error }`。
 *
 * `args` / `expectJson` 是为推断层加的第二遍服务的：文本模式没有 JSON，
 * 判定成功只能看退出码（`expectJson:false`），stdout 原样交给调用方去解析。
 * 默认还是老行为（`--json`），这样调用方和测试都不用改。
 */
export function runMee({
  python,
  file,
  timeoutMs,
  signal,
  onLog,
  args = ['--json'],
  expectJson = true,
}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(python, ['-m', MEE_MODULE, file, ...args], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, error: `启动 Python 失败：${errorMessage(error)}` })
      return
    }

    const MAX_STDOUT = 32 * 1024 * 1024
    let stdout = ''
    let stderrTail = ''
    let settled = false
    let timer = null

    const cleanup = () => {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
    const finish = (result) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }
    const onAbort = () => {
      killTree(child)
      finish({ ok: false, error: '已取消' })
    }

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        killTree(child)
        finish({ ok: false, error: `配乐分析超时（${Math.round(timeoutMs / 1000)} 秒）` })
      }, timeoutMs)
      timer.unref?.()
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < MAX_STDOUT) stdout += chunk
    })

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4000)
      for (const line of String(chunk).split(/\r?\n/)) {
        const text = line.trim()
        if (!text) continue
        if (/\[结构\]/.test(text)) onLog?.('配乐分析：检测段落边界')
        else if (/BPM|bpm/i.test(text)) onLog?.('配乐分析：估算节拍')
      }
    })

    child.on('error', (error) => {
      finish({ ok: false, error: `启动 Python 失败：${errorMessage(error)}` })
    })

    child.on('close', (code) => {
      if (settled) return
      if (!expectJson) {
        // 文本模式：结论都在 stdout 里，能退出码 0 就算跑成，解析交给调用方
        if (code === 0) {
          finish({ ok: true, stdout })
          return
        }
        const reason = stderrTail.split(/\r?\n/).filter(Boolean).slice(-1)[0] || `Python 退出码 ${code}`
        finish({ ok: false, error: retargetError(reason) })
        return
      }
      const parsed = parseMeeJson(stdout)
      if (parsed) {
        finish({ ok: true, parsed, stdout })
        return
      }
      const reason = stderrTail.split(/\r?\n/).filter(Boolean).slice(-1)[0] || `Python 退出码 ${code}`
      finish({ ok: false, error: retargetError(reason) })
    })
  })
}

/** 把 python 的报错翻译成一句人话（用户不该看到 traceback 尾巴） */
function retargetError(reason) {
  const text = String(reason ?? '')
  if (/No module named|ModuleNotFoundError/i.test(text)) return 'Python 里没有 music-evidence-engine'
  if (/onnxruntime/i.test(text)) return '缺少 onnxruntime（pip install onnxruntime）'
  if (/librosa|soundfile/i.test(text)) return '缺少 librosa / soundfile 依赖'
  return text.split(/\r?\n/).filter(Boolean).slice(-1)[0] || '配乐分析失败'
}

/**
 * 工厂：测试可以注入 `runtime()` / `runCli()`，生产用默认实现。
 * 和 transcript-moss 一样 —— 「环境没装好」与「装好了但分析失败」两条降级路径都要能被测。
 */
export function createMusicMeeProvider(deps = {}) {
  let cached = null
  const resolveRuntime = deps.runtime ?? (() => {
    if (!cached) cached = resolveMeeRuntime()
    return cached
  })
  const runCli = deps.runCli ?? runMee

  return {
    id: MEE_SOURCE,
    label: '配乐证据（Music Evidence Engine）',

    async ready() {
      const runtime = resolveRuntime()
      return runtime.ok
        ? { ok: true, detail: runtime.detail, version: runtime.version }
        : { ok: false, reason: runtime.reason, detail: runtime.detail }
    },

    /**
     * 分析整集音轨。**不抛错**：缺环境 / 跑失败 / 没数据都返回 `windows: []` + notes，
     * 让 pipeline 决定报告里写"没做配乐分析"而不是整集失败。
     *
     * 两遍：第一遍 `--json` 拿逐段测量，第二遍**文本模式**拿 MusicNN 标签与四维
     * （`--json` 里没有这两样）。第二遍可关：`{ inferred: false }`，
     * 关掉只损失推断层、不影响测量层。
     *
     * `{ stems: true }` 会让第一遍带 `--stems`（Demucs 分轨，约 0.7× 实时），
     * 产出 `stems`（各轨能量占比 / 人声判定 / 纯器乐区间 / 逐 16 秒块）。
     *
     * @param {{ file: string, duration?: number }} video
     * @param {{ signal?: AbortSignal, onProgress?: (p:number,t:number)=>void, onLog?: (m:string)=>void, from?: number, to?: number, inferred?: boolean, stems?: boolean }} [opts]
     */
    async analyze(video, opts = {}) {
      const runtime = resolveRuntime()
      if (!runtime.ok) {
        return { windows: [], engine: MEE_SOURCE, notes: [`未做配乐分析：${runtime.reason}`] }
      }
      if (!video || typeof video.file !== 'string' || !fs.existsSync(video.file)) {
        return { windows: [], engine: MEE_SOURCE, notes: ['找不到视频文件，跳过配乐分析'] }
      }
      if (opts.signal?.aborted) return { windows: [], engine: MEE_SOURCE }

      const from = Number(opts.from)
      const to = Number(opts.to)
      const hasWindow = Number.isFinite(from) && Number.isFinite(to) && to > from
      const duration = Number(video.duration)
      const clipLength = hasWindow ? to - from : duration

      const dir = await mkdtemp(path.join(tmpdir(), 'mee-audio-'))
      const wav = path.join(dir, 'audio.wav')
      try {
        opts.onLog?.('配乐分析：抽取音轨（22050Hz 单声道）')
        try {
          await extractAudio(video.file, wav, hasWindow ? { start: from, duration: clipLength } : {})
        } catch (error) {
          // 抽音轨失败（文件损坏 / 没音轨 / ffmpeg 不在）不该让整集分析失败
          return { windows: [], engine: MEE_SOURCE, notes: [`抽取音轨失败：${errorMessage(error)}`] }
        }
        opts.onLog?.(`配乐分析：开始分析${Number.isFinite(clipLength) && clipLength > 0 ? `（${Math.round(clipLength)} 秒）` : ''}`)

        const wantStems = opts.stems === true
        if (wantStems) {
          opts.onLog?.(`配乐分析：分轨（Demucs 约 0.7× 实时${Number.isFinite(clipLength) && clipLength > 0 ? `，这一集预计 ${Math.max(1, Math.round((clipLength * 0.7) / 60))} 分钟` : ''}）`)
        }
        const result = await runCli({
          python: runtime.python,
          file: wav,
          timeoutMs: timeoutForDuration(clipLength) * (wantStems ? 4 : 1),
          signal: opts.signal,
          onLog: opts.onLog,
          args: wantStems ? ['--stems', '--json'] : ['--json'],
        })
        if (!result?.ok) {
          return { windows: [], engine: MEE_SOURCE, notes: [`配乐分析失败：${result?.error || '未知原因'}`] }
        }

        const mapped = mapMeeResult(result.parsed, {
          offset: hasWindow ? from : 0,
          duration: clipLength,
        })
        if (!mapped || mapped.windows.length === 0) {
          return { windows: [], engine: MEE_SOURCE, notes: ['配乐分析没有产出可用段落（可能是静音或无音轨）'] }
        }

        // ── 第二遍：推断层（标签 / 四维）──
        // 失败只降级：这一段跑不出来，测量层照样是完整的。
        const extraNotes = []
        let inferred = mapped.inferred
        if (opts.inferred !== false) {
          opts.onLog?.('配乐分析：第二遍取模型标签（标签只在文本输出里，耗时约等于第一遍）')
          const textPass = await runCli({
            python: runtime.python,
            file: wav,
            timeoutMs: timeoutForDuration(clipLength),
            signal: opts.signal,
            onLog: opts.onLog,
            args: [],
            expectJson: false,
          })
          if (!textPass?.ok) {
            extraNotes.push(`模型标签层没跑出来：${textPass?.error || '未知原因'}（测量层不受影响）`)
          } else {
            const text = mapMeeTextOutput(textPass.stdout)
            if (text.inferred) inferred = { ...(inferred ?? {}), ...text.inferred }
            else extraNotes.push('模型标签层没有输出（MusicNN 没加载，或标签分都没到 0.15）')
            if (text.hearingLimit) extraNotes.push(`引擎自报听不到：${text.hearingLimit}`)
          }
        }

        opts.onProgress?.(1, 1)
        const version = runtime.version ? `@${runtime.version}` : ''
        return {
          ...mapped,
          ...(inferred ? { inferred } : {}),
          engine: `${MEE_SOURCE}${version}`,
          notes: [
            `Music Evidence Engine${version ? ` ${runtime.version}` : ''}：${mapped.windows.length} 段，${mapped.summary?.boundaries?.length ?? 0} 个段落边界`,
            ...mapped.notes,
            ...extraNotes,
          ],
        }
      } finally {
        await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    },
  }
}

/** 生产用单例（和 cut-hsv / transcript-moss 一样的导出形状） */
export const musicMeeProvider = createMusicMeeProvider()

export default musicMeeProvider
