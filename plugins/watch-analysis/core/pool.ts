/**
 * core/pool — 限并发的有序映射
 *
 * 为什么需要它：影评 fanout 的子任务彼此独立（每集只看自己那一集的图），
 * 串行跑等于把 N 次 110–180 秒的网络等待排成一列。但直接 Promise.all 会同时
 * 打 N 个几十 MB 的请求体，上游限流和本地内存都受不了 —— 所以要有上限。
 *
 * **顺序契约是这个文件的全部意义**：返回值严格对齐输入下标，第 i 个结果永远是
 * 第 i 个元素的产物，与完成先后无关。调用方不能拿"谁先跑完"来 push ——
 * 汇总提示词要按集号拼 brief，push 会把**完成顺序**写进 prompt（E5 排到 E2 前面，
 * 模型就会把剧情线读错）。
 *
 * 纯函数、不碰 fs/网络/时钟 —— 单测直接喂一个"故意乱序完成"的 worker 看结果顺序。
 */

/**
 * 按输入顺序返回结果，最多 `limit` 个 worker 同时在跑。
 *
 * `worker` 抛错会让整个调用 reject（其余在飞的任务不会被取消，它们的 await 仍会完成；
 * 需要可取消的调用方自己在 worker 里看 AbortSignal）。想"某一项失败只丢那一项"的
 * 调用要自己 catch —— fanout 就是这么用的（一集失败不该毁掉整季）。
 *
 * @param items   要处理的列表（不会被修改）
 * @param limit   并发上限；非法值/0 当 1，超过列表长度按列表长度
 * @param worker  (item, index) => Promise<R>；index 是**输入下标**，可直接用来回填
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const total = items.length
  if (total === 0) return []

  const width = Math.max(1, Math.min(total, Math.floor(Number(limit)) || 1))
  const results = new Array<R>(total)
  let cursor = 0

  // 每个 runner 循环"领下一个下标"：慢的那一项不会拖住后面已经空出来的位子
  const runners = Array.from({ length: width }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= total) return
      results[index] = await worker(items[index], index)
    }
  })

  await Promise.all(runners)
  return results
}
