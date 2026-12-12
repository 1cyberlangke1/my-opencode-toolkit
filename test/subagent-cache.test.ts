import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"

import {
  createSubagentListCache,
  SUBAGENT_LIST_CACHE_TTL_MS,
} from "../src/stats.ts"

/** 输入：ID + 更新时间；输出：`ctx.session.list` 返回的子会话形状。 */
function subagent(id: string, updated: number) {
  return {
    id,
    title: id,
    tokens: { input: 10, output: 2, reasoning: 1, cache: { read: 3, write: 1 } },
    time: { updated },
  }
}

/** 输入：无；输出：可控时钟 + 翻页计数的最小插件上下文。 */
function fixture(sessions = [subagent("ses_child_a", 20), subagent("ses_child_b", 10)]) {
  let listCalls = 0
  let clock = 0
  const ctx = {
    session: {
      list: () => {
        listCalls += 1
        return Promise.resolve({ data: sessions })
      },
    },
  } as unknown as Plugin.Context
  return {
    ctx,
    listCalls: () => listCalls,
    now: () => clock,
    advance(ms: number) {
      clock += ms
    },
  }
}

describe("createSubagentListCache", () => {
  it("TTL 内复用列表，过期后重新翻页", async () => {
    const f = fixture()
    const cache = createSubagentListCache(f.ctx, { now: f.now })

    const first = await cache.list("ses_parent")
    expect(first.map((item) => item.id)).toEqual(["ses_child_a", "ses_child_b"])
    expect(first[0]).toMatchObject({ input: 14, output: 3, cached: 3 })

    await cache.list("ses_parent")
    expect(f.listCalls()).toBe(1)

    f.advance(SUBAGENT_LIST_CACHE_TTL_MS - 1)
    await cache.list("ses_parent")
    expect(f.listCalls()).toBe(1)

    f.advance(1)
    await cache.list("ses_parent")
    expect(f.listCalls()).toBe(2)
  })

  it("invalidate / forget 立即失效对应会话，不影响其他会话", async () => {
    const f = fixture()
    const cache = createSubagentListCache(f.ctx, { now: f.now })

    await cache.list("ses_one")
    await cache.list("ses_two")
    expect(f.listCalls()).toBe(2)

    cache.invalidate("ses_one")
    await cache.list("ses_one")
    expect(f.listCalls()).toBe(3)
    await cache.list("ses_two")
    expect(f.listCalls()).toBe(3)

    cache.forget("ses_two")
    await cache.list("ses_two")
    expect(f.listCalls()).toBe(4)
  })

  it("容量满时按插入顺序淘汰最旧会话", async () => {
    const f = fixture()
    const cache = createSubagentListCache(f.ctx, { now: f.now, maxEntries: 2 })

    await cache.list("ses_a")
    await cache.list("ses_b")
    await cache.list("ses_c") // 触发淘汰 ses_a
    expect(f.listCalls()).toBe(3)

    await cache.list("ses_b")
    await cache.list("ses_c")
    expect(f.listCalls()).toBe(3)

    await cache.list("ses_a")
    expect(f.listCalls()).toBe(4)
  })
})
