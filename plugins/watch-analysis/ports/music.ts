/**
 * ports/music — 配乐证据接口
 *
 * 与其它 port 的区别：这一层**特别容易把推断当测量**。
 * 「这里 BPM 128」是测量，「这里进入副歌」是推断 —— 两者必须分开放，
 * 上层提示词才能明确告诉模型哪些能当事实引用。
 *
 * 当前实现：`adapters/music-mee.ts`（Music Evidence Engine CLI）
 * 降级实现：`adapters/music-none.ts`（返回空，报告里注明「本集未做配乐分析」）
 */
import type { MusicEvidence, MusicStems, ReadyState, VideoRef } from '../core/types'

export interface TimeWindow {
  from: number
  to: number
}

export interface MusicOptions {
  signal?: AbortSignal
  /** 只分析这些时间窗；省略 = 引擎自己决定（通常按固定长度滑窗） */
  windows?: TimeWindow[]
  /** 窗长（秒），引擎在没给 windows 时用 */
  windowSeconds?: number
  /**
   * 分轨（Demucs）。默认关：CPU 上约 0.7× 实时，24 分钟一集约 12–17 分钟。
   * 开了才有 `MusicResult.stems`（各轨占比 / 人声判定 / 无人声区间）。
   */
  stems?: boolean
  /**
   * 推断标签（MusicNN 50 类 + 四维）。默认开。
   * 关掉能省一半时间：它要额外跑一遍文本模式（`--json` 里没有这两样）。
   */
  inferred?: boolean
  onProgress?: (processed: number, total: number) => void
}

export interface MusicResult {
  windows: MusicEvidence[]
  /** 引擎版本/模型，写进报告 */
  engine: string
  /**
   * 整集级别的推断标签（MusicNN 50 类 / AudioSet 521 类 / 四维查表）。
   *
   * 为什么不塞进 `windows[]`：它是整集的，不是某一段的；而且它是推断，
   * 与 `measurements` 的逐段测量必须分开放（见 `core/types.ts` 的 `MusicEvidence`）。
   */
  inferred?: MusicEvidence['inferred']
  /** 分轨结果（`options.stems` 打开才有）；没有 = 没做分轨，不是"没有乐器" */
  stems?: MusicStems
  /** 引擎自报的限制，例如「跨段落的调性变化不可靠」 */
  notes?: string[]
}

export interface MusicProvider {
  readonly id: string
  readonly label: string
  ready(): Promise<ReadyState>
  analyze(video: VideoRef, opts?: MusicOptions): Promise<MusicResult>
}
