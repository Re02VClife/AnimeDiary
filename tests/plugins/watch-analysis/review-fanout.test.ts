// @vitest-environment node
/**
 * review-fanout 的纯函数单测：分集 prompt / 小结解析 / 汇总 prompt
 *
 * 这条链路的风险和单次影评不同：**坏掉的一集会让整季悄悄少一集**。
 * 所以解析必须"宁可返回 null"（调用方记失败），prompt 必须把边界写死：
 * 子任务只能看这一集、汇总只能拿到文字、维度只能用模板那几个。
 */
import { describe, expect, it } from 'vitest'
import {
  buildEpisodeBriefPrompt,
  buildSeasonOverview,
  buildSeriesSummaryPrompt,
  formatMusicEvidence,
  parseEpisodeBrief,
} from '../../../plugins/watch-analysis/server/review-fanout'

describe('formatMusicEvidence', () => {
  it('测量值照旧，推断层单独一行、带分值、写死"推测"', () => {
    const line = formatMusicEvidence({
      episode: 3,
      audio: {
        windows: [{ from: 0, to: 14, measurements: { loudness: -27.8, onsetRate: 3.89 } }],
        summary: { bpm: 123, key: 'G minor', boundaries: [] },
        inferred: {
          tags: ['slow', 'quiet', 'classical'],
          tagScores: { slow: 0.23, quiet: 0.2, classical: 0.15 },
          impression: ['偏暗', '偏弱'],
          events: ['Bird'],
          vocal: true,
        },
      },
    })!
    expect(line).toContain('BPM 123')
    expect(line).toContain('推测（固定词表标签')
    // 分值必须照抄：只说 classical 不说 0.15，模型就会写成"这是古典配乐"
    expect(line).toContain('slow 0.23/quiet 0.2/classical 0.15')
    expect(line).toContain('四维 偏暗/偏弱')
    expect(line).toContain('声源线索 Bird')
    expect(line).toContain('人声 有')
  })

  it('没有推断层时不出现"推测"行（不编造）', () => {
    const line = formatMusicEvidence({
      episode: 3,
      audio: {
        windows: [{ from: 0, to: 14, measurements: { loudness: -27.8 } }],
        summary: { bpm: 123, boundaries: [] },
      },
    })!
    expect(line).toContain('BPM 123')
    expect(line).not.toContain('推测')
  })

  it('有分轨时给出能量占比、人声判定与纯器乐区间，并说明不是时长占比', () => {
    const line = formatMusicEvidence({
      episode: 3,
      audio: {
        windows: [{ from: 0, to: 14, measurements: { loudness: -27.8 } }],
        summary: { bpm: 123, boundaries: [] },
        stems: {
          model: 'htdemucs',
          ratios: { vocals: 0.175, drums: 0.083, bass: 0, other: 0.682 },
          vocals: { present: true, label: '有人声' },
          instrumental: [[65, 109], [240, 268]],
        },
      },
    })!
    expect(line).toContain('分轨（Demucs htdemucs，能量占比不是时长）')
    expect(line).toContain('人声 0.175/鼓 0.083/贝斯 0/其他 0.682')
    expect(line).toContain('判定 有人声')
    expect(line).toContain('纯器乐 01:05–01:49、04:00–04:28')
  })
})

describe('buildEpisodeBriefPrompt', () => {
  it('只给这一集的素材，并要求结构化小结（不是完整影评）', () => {
    const { system, prompt } = buildEpisodeBriefPrompt({
      title: '测试番',
      episode: 3,
      duration: 1440,
      shots: 500,
      cuts: 498,
      sheetCount: 12,
      shotLines: ['  #0 00:00–00:12'],
      dialogueLines: ['  [00:12] S01: 台词'],
      danmakuLines: [],
      userScores: '剧情 8 / 作画 7.5',
      dimensions: ['剧情', '作画', '音声'],
    })

    expect(system).toContain('单集')
    expect(system).toContain('只评你有把握的维度')
    expect(prompt).toContain('E3')
    expect(prompt).toContain('"points"')
    expect(prompt).toContain('剧情 8 / 作画 7.5')
    // 维度白名单必须真的写进 prompt（否则模型会自己编维度）
    expect(prompt).toContain('剧情 / 作画 / 音声')
    // 子任务不该被要求写整篇正文
    expect(prompt).not.toContain('"markdown"')
    // 没传速览时不该凭空出现那一节
    expect(prompt).not.toContain('【整季速览')
  })

  it('给了整季速览就插进去，且强调它是测量不是剧情', () => {
    const overview = buildSeasonOverview([
      { episode: 1, duration: 1440, shots: 620, cuts: 480, sheets: 18 },
      { episode: 2, duration: 1440, shots: 500, cuts: 300, sheets: 18 },
    ])
    const { system, prompt } = buildEpisodeBriefPrompt({
      title: '测试番',
      episode: 2,
      duration: 1440,
      shots: 500,
      cuts: 300,
      sheetCount: 12,
      shotLines: [],
      dialogueLines: [],
      danmakuLines: [],
      seasonOverview: overview,
      userScores: '（盲评：未提供用户评分）',
      dimensions: ['剧情'],
    })

    expect(prompt).toContain('【整季速览')
    // 子任务能看到别的集的规模 —— 这是并行下唯一的跨集视野
    expect(prompt).toContain('E1：')
    expect(prompt).toContain('E2：')
    // 边界必须写给模型看，否则它会把"切点多"读成"剧情激烈"
    expect(prompt).toContain('不含任何剧情信息')
    expect(system).toContain('整季速览')
    expect(system).toContain('不能')
  })
})

describe('parseEpisodeBrief', () => {
  it('解析正常 JSON，保留时间码与初评', () => {
    const brief = parseEpisodeBrief(
      JSON.stringify({
        episode: 2,
        points: ['[00:12] 第一次切镜', '[03:40] 回忆段'],
        scores: [{ dimension: '剧情', value: 8.2, reason: '开场干净' }],
        quotes: ['原话'],
        caveats: ['听不到音频'],
      }),
      2,
    )
    expect(brief).not.toBeNull()
    expect(brief?.episode).toBe(2)
    expect(brief?.points).toHaveLength(2)
    expect(brief?.scores[0]).toMatchObject({ dimension: '剧情', value: 8.2 })
    expect(brief?.caveats).toContain('听不到音频')
  })

  it('能从 ```json 代码块里抠出来（模型常包一层）', () => {
    const brief = parseEpisodeBrief(
      '```json\n{"episode":1,"points":["[00:05] 开场"],"scores":[],"quotes":[],"caveats":[]}\n```',
      1,
    )
    expect(brief?.points).toEqual(['[00:05] 开场'])
  })

  it('points 和 scores 都空 → null（不把空小结喂给汇总）', () => {
    expect(parseEpisodeBrief('{"episode":1,"points":[],"scores":[],"quotes":[],"caveats":[]}', 1)).toBeNull()
  })

  it('坏 JSON 返回 null，不抛错', () => {
    expect(parseEpisodeBrief('这不是 json', 1)).toBeNull()
    expect(parseEpisodeBrief('{"points": [', 1)).toBeNull()
  })

  it('分数被夹在 0–10，非法条目丢弃', () => {
    const brief = parseEpisodeBrief(
      JSON.stringify({
        episode: 1,
        points: [],
        scores: [
          { dimension: '剧情', value: 99 },
          { dimension: '', value: 8 },
          { dimension: '作画', value: 'abc' },
        ],
      }),
      1,
    )
    expect(brief?.scores).toHaveLength(1)
    expect(brief?.scores[0].value).toBe(10)
  })
})

describe('buildSeriesSummaryPrompt', () => {
  it('包含每集小结与维度白名单，并约束时间轴只能引用这些集', () => {
    const { system, prompt } = buildSeriesSummaryPrompt({
      title: '测试番',
      episodeRange: 'E1–E2（2 集）',
      briefs: [
        { episode: 1, points: ['[00:12] 切镜'], scores: [{ dimension: '剧情', value: 8 }], quotes: ['原话'], caveats: [] },
        { episode: 2, points: ['[00:30] 回忆'], scores: [{ dimension: '作画', value: 7 }], quotes: [], caveats: ['听不到音频'] },
      ],
      userScores: '剧情 8',
      stats: { episodes: 2, shots: 1000, sheets: 24 },
      episodes: [1, 2],
      dimensions: ['剧情', '作画', '音声'],
    })

    expect(system).toContain('整季')
    expect(system).toContain('不要假装看过画面')
    expect(prompt).toContain('E1：')
    expect(prompt).toContain('[00:12] 切镜')
    expect(prompt).toContain('E1、E2')
    expect(prompt).toContain('剧情 / 作画 / 音声')
    // 汇总这一步不该要求引用分镜（没有图）
    expect(prompt).not.toContain('{{sheet:')
  })

  it('有缺集时显式写【覆盖缺口】，并禁止把缺口当成"这一集没发生什么"', () => {
    const { system, prompt } = buildSeriesSummaryPrompt({
      title: '测试番',
      episodeRange: 'E1–E3（3 集）',
      briefs: [
        { episode: 1, points: ['[00:12] 切镜'], scores: [], quotes: [], caveats: [] },
        { episode: 3, points: ['[00:30] 收尾'], scores: [], quotes: [], caveats: [] },
      ],
      userScores: '剧情 8',
      stats: { episodes: 3, shots: 1000, sheets: 24 },
      episodes: [1, 3],
      missingEpisodes: [2],
      dimensions: ['剧情'],
    })

    expect(prompt).toContain('【覆盖缺口】')
    expect(prompt).toContain('应有 3 集')
    expect(prompt).toContain('只收到 2 集')
    expect(prompt).toContain('E2')
    // 两条纪律必须和缺口段一起出现，否则模型只会"补一句 caveat"然后照旧连因果
    expect(prompt).toContain('不要直接接起来')
    expect(system).toContain('本次素材有缺口')
    expect(system).toContain('inferred')
  })

  it('没有缺口时不出现缺口段（不能每次都吓唬模型）', () => {
    const { system, prompt } = buildSeriesSummaryPrompt({
      title: '测试番',
      episodeRange: 'E1（1 集）',
      briefs: [{ episode: 1, points: ['[00:12] 切镜'], scores: [], quotes: [], caveats: [] }],
      userScores: '剧情 8',
      stats: { episodes: 1, shots: 500, sheets: 12 },
      episodes: [1],
      dimensions: ['剧情'],
    })
    expect(prompt).not.toContain('【覆盖缺口】')
    expect(system).not.toContain('本次素材有缺口')
  })
})

describe('buildSeasonOverview', () => {
  it('按集号排序，只给测量值，并写死"不含剧情"', () => {
    const text = buildSeasonOverview([
      { episode: 2, duration: 1440, shots: 500, cuts: 300, sheets: 18 },
      { episode: 1, duration: 1440, shots: 620, cuts: 480, transcriptChars: 4000, danmaku: 3200, sheets: 18 },
    ])

    // 输入乱序也要按集号排：子任务和汇总都靠它读"我在哪一集"
    expect(text.indexOf('E1：')).toBeLessThan(text.indexOf('E2：'))
    expect(text).toContain('台词 4000 字')
    expect(text).toContain('弹幕 3200 条')
    // 480 个切点 / 24 分钟 = 20.0 次/分（密度比裸次数有用）
    expect(text).toContain('约 20.0 次/分')
    expect(text).toContain('不含任何剧情信息')
  })

  it('没有台词/弹幕的集不写那几个字段，时长为 0 时不算密度（不除零）', () => {
    const text = buildSeasonOverview([{ episode: 1, duration: 0, shots: 10, cuts: 5, sheets: 1 }])
    expect(text).not.toContain('台词')
    expect(text).not.toContain('弹幕')
    expect(text).not.toContain('次/分')
  })

  it('空列表返回空串（调用方据此不插那段）', () => {
    expect(buildSeasonOverview([])).toBe('')
  })
})
