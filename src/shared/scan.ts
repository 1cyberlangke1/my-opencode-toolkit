import type { ScannableStore } from "./json.ts"

/**
 * 输入：具备 scan 能力的存储 + 前缀 + 每条目处理函数 + 每页条数 + 并发上限。
 * 输出：无。
 * 预期：按 next 游标分页遍历全部匹配条目；页内最多 `concurrency` 条并行处理，
 *       默认 1 保持旧的串行语义，冷启动可显式提高到 8。
 */
export async function forEachScannedEntry(
  store: ScannableStore,
  prefix: string,
  visit: (entry: { key: string; value: unknown }) => Promise<void>,
  limit = 100,
  concurrency = 1,
): Promise<void> {
  let after: string | undefined
  for (;;) {
    const page = await store.scan({ prefix, limit, ...(after === undefined ? {} : { after }) })
    const entries = page.entries
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor
        cursor += 1
        const entry = entries[index]
        if (entry === undefined) return
        await visit(entry)
      }
    }
    const safeConcurrency = Number.isFinite(concurrency) ? Math.max(1, Math.floor(concurrency)) : 1
    const workers = Math.min(safeConcurrency, entries.length)
    await Promise.all(Array.from({ length: workers }, worker))
    // 游标不前进时立即停下，防止异常存储导致死循环。
    if (page.next === undefined || page.next === after) return
    after = page.next
  }
}
