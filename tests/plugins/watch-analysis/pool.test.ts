// @vitest-environment node
/**
 * core/pool — 限并发映射
 *
 * 这条测试守的是**顺序**这一个契约：影评 fanout 的 briefs 要按集号拼进汇总提示词，
 * 一旦返回值按完成顺序排，模型读到的剧情线就是乱的（E5 排在 E2 前面）。
 * 所以哪怕 worker 故意乱序完成，结果也必须对齐输入下标。
 */
import { describe, expect, it } from 'vitest'
import { mapWithConcurrency } from '../../../plugins/watch-analysis/core/pool'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('mapWithConcurrency', () => {
  it('结果严格按输入下标，与完成先后无关', async () => {
    // 越靠前的越慢：实际完成顺序是 3 → 2 → 1 → 0
    const out = await mapWithConcurrency([0, 1, 2, 3], 4, async (item) => {
      await sleep((4 - item) * 10)
      return `item-${item}`
    })
    expect(out).toEqual(['item-0', 'item-1', 'item-2', 'item-3'])
  })

  it('同时在跑的任务数不超过 limit', async () => {
    let running = 0
    let peak = 0
    const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item) => {
      running += 1
      peak = Math.max(peak, running)
      await sleep(5)
      running -= 1
      return item * 2
    })
    expect(peak).toBe(2)
    expect(out).toEqual([2, 4, 6, 8, 10, 12])
  })

  it('limit 非法或超过列表长度都不炸', async () => {
    const identity = async (n: number) => n
    expect(await mapWithConcurrency([1, 2], 0, identity)).toEqual([1, 2])
    expect(await mapWithConcurrency([1, 2], 99, identity)).toEqual([1, 2])
    expect(await mapWithConcurrency([1, 2], Number.NaN, identity)).toEqual([1, 2])
  })

  it('空列表一个任务都不发', async () => {
    let called = 0
    const out = await mapWithConcurrency([], 2, async () => {
      called += 1
      return 1
    })
    expect(out).toEqual([])
    expect(called).toBe(0)
  })

  it('worker 收到的 index 就是输入下标（调用方直接拿来回填）', async () => {
    const seen: Array<[string, number]> = []
    await mapWithConcurrency(['a', 'b', 'c'], 2, async (item, index) => {
      seen.push([item, index])
      return item
    })
    expect(seen).toEqual([['a', 0], ['b', 1], ['c', 2]])
  })

  it('某一项抛错会 reject（"整批失败"还是"自己 catch"由调用方决定）', async () => {
    await expect(mapWithConcurrency([1, 2, 3], 2, async (n) => {
      if (n === 2) throw new Error('boom')
      return n
    })).rejects.toThrow('boom')
  })
})
