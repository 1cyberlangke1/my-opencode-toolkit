import { afterEach, describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"

import {
  SESSION_OWNERSHIP_CACHE_MAX,
  SESSION_OWNERSHIP_NEGATIVE_TTL_MS,
  forgetSessionOwnership,
  ownsSession,
  sessionOwnershipCacheSize,
} from "../src/shared/session.ts"

afterEach(() => {
  vi.useRealTimers()
})

/** 输入：本实例目录/工作区 + session.get 实现；输出：最小插件上下文。 */
function ctxWith(directory: string, get: () => Promise<unknown>, workspaceID?: string): Plugin.Context {
  return {
    location: workspaceID === undefined ? { directory } : { directory, workspaceID },
    session: { get },
  } as unknown as Plugin.Context
}

describe("ownsSession", () => {
  it("会话在同一目录时返回 true", async () => {
    const ctx = ctxWith("/work", () => Promise.resolve({ location: { directory: "/work" } }))
    expect(await ownsSession(ctx, "ses_a")).toBe(true)
  })

  it("会话属于别的目录时返回 false", async () => {
    const ctx = ctxWith("/work", () => Promise.resolve({ location: { directory: "/other" } }))
    expect(await ownsSession(ctx, "ses_a")).toBe(false)
  })

  it("同目录不同 workspaceID 时返回 false", async () => {
    const ctx = ctxWith(
      "/work",
      () => Promise.resolve({ location: { directory: "/work", workspaceID: "ws_b" } }),
      "ws_a",
    )
    expect(await ownsSession(ctx, "ses_a")).toBe(false)
  })

  it("结构化 NotFound 返回 false", async () => {
    const notFound = Object.assign(new Error("session not found"), { _tag: "Session.NotFoundError" })
    const ctx = ctxWith("/work", () => Promise.reject(notFound))
    expect(await ownsSession(ctx, "ses_gone")).toBe(false)
  })

  it("瞬时错误按查询失败处理，也返回 false", async () => {
    const ctx = ctxWith("/work", () => Promise.reject(new Error("socket hang up")))
    expect(await ownsSession(ctx, "ses_a")).toBe(false)
  })
})

describe("ownsSession 实例内缓存", () => {
  it("同一会话只查一次 session.get", async () => {
    let calls = 0
    const ctx = ctxWith("/work", () => {
      calls += 1
      return Promise.resolve({ location: { directory: "/work" } })
    })
    expect(await ownsSession(ctx, "ses_a")).toBe(true)
    expect(await ownsSession(ctx, "ses_a")).toBe(true)
    expect(calls).toBe(1)
  })

  it("并发调用共享同一个进行中的查询", async () => {
    let calls = 0
    let release: (value: unknown) => void = () => undefined
    const gate = new Promise<unknown>((resolve) => {
      release = resolve
    })
    const ctx = ctxWith("/work", () => {
      calls += 1
      return gate
    })
    const first = ownsSession(ctx, "ses_a")
    const second = ownsSession(ctx, "ses_a")
    release({ location: { directory: "/work" } })
    expect(await Promise.all([first, second])).toEqual([true, true])
    expect(calls).toBe(1)
  })

  it("forget 后重新查询（用于 session.moved / session.deleted）", async () => {
    let calls = 0
    const ctx = ctxWith("/work", () => {
      calls += 1
      return Promise.resolve({ location: { directory: "/work" } })
    })
    await ownsSession(ctx, "ses_a")
    forgetSessionOwnership(ctx, "ses_a")
    await ownsSession(ctx, "ses_a")
    expect(calls).toBe(2)
  })

  it("否定结果只在 TTL 内复用，过期后重查", async () => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    let calls = 0
    const ctx = ctxWith("/work", () => {
      calls += 1
      return Promise.resolve({ location: { directory: "/other" } })
    })
    expect(await ownsSession(ctx, "ses_a")).toBe(false)
    expect(await ownsSession(ctx, "ses_a")).toBe(false)
    expect(calls).toBe(1)

    vi.setSystemTime(SESSION_OWNERSHIP_NEGATIVE_TTL_MS + 1)
    expect(await ownsSession(ctx, "ses_a")).toBe(false)
    expect(calls).toBe(2)
  })

  it("缓存条目数有界", async () => {
    const ctx = ctxWith("/work", () => Promise.resolve({ location: { directory: "/work" } }))
    for (let index = 0; index < SESSION_OWNERSHIP_CACHE_MAX + 100; index += 1) {
      await ownsSession(ctx, `ses_${String(index)}`)
    }
    expect(sessionOwnershipCacheSize(ctx)).toBe(SESSION_OWNERSHIP_CACHE_MAX)
  })
})
