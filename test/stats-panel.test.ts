import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import plugin from "../src/index.ts"
import { HANDLED_EVENT_TYPES } from "../src/shared/events.ts"
import { statsKey } from "../src/shared/keys.ts"
import type { PanelData } from "../src/shared/rpc.ts"
import { loadStats, saveStats } from "../src/stats-store.ts"
import type { SessionStats } from "../src/stats.ts"
import { MemoryStore } from "./helpers.ts"

type SessionInfo = {
  readonly location: { readonly directory: string; readonly workspaceID?: string }
  readonly title?: string
  readonly parentID?: string
  readonly agent?: string
}

type FeedEvent = { readonly type: string; readonly data: unknown }
type RpcHandler = (input: unknown) => Promise<unknown>
type ToolHook = (input: { readonly tool: string; readonly sessionID: string }) => Promise<void>
type SessionHook = (event: {
  readonly sessionID: string
  readonly tools: Record<string, unknown>
}) => Promise<void>

type Deferred = {
  readonly promise: Promise<void>
  resolve(): void
}

/** 输入：无；输出：可手动 resolve 的 Promise。 */
function deferred(): Deferred {
  let resolve: () => void = () => undefined
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** 输入：无；输出：会话不存在的结构化错误。预期：locateSession 按 missing 处理。 */
function missingSession(): Error {
  return Object.assign(new Error("session not found"), { _tag: "Session.NotFoundError" })
}

/** 输入：无；输出：让所有已排队微任务与一个宏任务跑完。 */
async function tick(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0)
  })
}

type Harness = {
  readonly storage: MemoryStore
  readonly sessions: Map<string, SessionInfo>
  readonly messages: Map<string, unknown[]>
  readonly contextCalls: Map<string, number>
  readonly hooks: {
    get?: (sessionID: string) => Promise<SessionInfo> | undefined
    context?: (sessionID: string) => Promise<unknown[]> | undefined
  }
  panelGet(input: { readonly sessionID: string }): Promise<PanelData>
  toolAfter(input: { readonly tool: string; readonly sessionID: string }): Promise<void>
  push(event: FeedEvent): Promise<void>
  subscribedTypes(): readonly string[]
  runSessionHook(name: string, sessionID: string, tools: Record<string, unknown>): Promise<void>
  panelEmits(): readonly string[]
  close(): Promise<void>
}

/**
 * 输入：本实例 location。
 * 输出：用真实 MemoryStore 与真实插件 setup 搭出的测试夹具。
 * 预期：RPC 是被捕获的真实 handler；事件从可控异步队列喂给插件的统一分发循环。
 */
async function createHarness(location: {
  readonly directory: string
  readonly workspaceID?: string
}): Promise<Harness> {
  const storage = new MemoryStore()
  const sessions = new Map<string, SessionInfo>()
  const messages = new Map<string, unknown[]>()
  const contextCalls = new Map<string, number>()
  const hooks: Harness["hooks"] = {}
  const toolHooks = new Map<string, ToolHook>()
  const sessionHooks = new Map<string, SessionHook>()
  const panelEmits: string[] = []
  const handlers = new Map<string, RpcHandler>()
  let subscribedTypes: readonly string[] = []

  const queue: { readonly event: FeedEvent; readonly processed: () => void }[] = []
  let closed = false
  let wake: (() => void) | undefined
  const flushWake = (): void => {
    const current = wake
    wake = undefined
    current?.()
  }

  async function* subscribe(options?: { readonly types?: readonly string[] }): AsyncGenerator<FeedEvent> {
    // 模拟宿主侧 types 过滤：白名单之外的事件不会进入插件分发循环。
    subscribedTypes = options?.types ?? []
    for (;;) {
      if (closed) return
      const item = queue.shift()
      if (item === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve
        })
        continue
      }
      if (subscribedTypes.length > 0 && !subscribedTypes.includes(item.event.type)) {
        item.processed()
        continue
      }
      yield item.event
      item.processed()
    }
  }

  const ctx = {
    location,
    storage,
    session: {
      get: (input: { readonly sessionID: string }) => {
        const overridden = hooks.get?.(input.sessionID)
        if (overridden !== undefined) return overridden
        const session = sessions.get(input.sessionID)
        if (session === undefined) return Promise.reject(missingSession())
        return Promise.resolve(session)
      },
      context: (input: { readonly sessionID: string }) => {
        contextCalls.set(input.sessionID, (contextCalls.get(input.sessionID) ?? 0) + 1)
        const overridden = hooks.context?.(input.sessionID)
        if (overridden !== undefined) return overridden
        return Promise.resolve(messages.get(input.sessionID) ?? [])
      },
      list: () => Promise.resolve({ data: [], cursor: {} }),
      synthetic: () => Promise.resolve(),
      prompt: () => Promise.resolve(),
      hook: (name: string, fn: SessionHook) => {
        sessionHooks.set(name, fn)
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    command: {
      transform: (apply: (editor: { add: () => void }) => void) => {
        apply({ add: () => undefined })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
      reload: () => Promise.resolve(),
    },
    tool: {
      transform: (apply: (tools: { add: () => void }) => void) => {
        apply({ add: () => undefined })
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
      hook: (name: string, hook: ToolHook) => {
        toolHooks.set(name, hook)
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
      reload: () => Promise.resolve(),
    },
    rpc: {
      register: (
        _definition: unknown,
        registered: Record<string, RpcHandler>,
      ) => {
        for (const [name, handler] of Object.entries(registered)) handlers.set(name, handler)
        return Promise.resolve({
          events: {
            emit: (name: string, payload?: { readonly sessionID?: string }) => {
              if (name === "panelUpdated" && payload?.sessionID !== undefined) {
                panelEmits.push(payload.sessionID)
              }
              return Promise.resolve()
            },
          },
          dispose: () => Promise.resolve(),
        })
      },
    },
    event: { subscribe },
  } as unknown as Plugin.Context

  const cleanup = await plugin.setup(ctx)

  const panelGet = async (input: { readonly sessionID: string }): Promise<PanelData> => {
    const handler = handlers.get("panelGet")
    if (handler === undefined) throw new Error("panelGet was not registered")
    return (await handler(input)) as PanelData
  }

  const toolAfter = async (input: { readonly tool: string; readonly sessionID: string }): Promise<void> => {
    const hook = toolHooks.get("execute.after")
    if (hook === undefined) throw new Error("execute.after was not registered")
    await hook(input)
  }

  return {
    storage,
    sessions,
    messages,
    contextCalls,
    hooks,
    panelGet,
    toolAfter,
    subscribedTypes: () => subscribedTypes,
    async runSessionHook(name, sessionID, tools) {
      const hook = sessionHooks.get(name)
      if (hook === undefined) throw new Error(`${name} hook was not registered`)
      await hook({ sessionID, tools })
    },
    panelEmits: () => panelEmits,
    async push(event) {
      if (closed) return
      let processed: () => void = () => undefined
      const done = new Promise<void>((resolve) => {
        processed = resolve
      })
      queue.push({ event, processed })
      flushWake()
      await done
    },
    async close() {
      closed = true
      flushWake()
      for (const item of queue.splice(0)) item.processed()
      if (typeof cleanup === "function") await cleanup()
    },
  }
}

/** 输入：token 参数 + 工具名；输出：buildStats 能识别的 assistant 消息。 */
function assistant(
  input: number,
  output: number,
  cache: { readonly read: number; readonly write: number },
  tools: readonly string[] = [],
): unknown {
  return {
    type: "assistant",
    tokens: { input, output, reasoning: 0, cache },
    content: tools.map((name) => ({ type: "tool", name })),
  }
}

const OWNER = { directory: "/work", workspaceID: "ws_a" }
const PARTIAL: SessionStats = { steps: 0, input: 0, output: 0, cached: 0, tools: {} }

describe("panelGet 统计首次重建", () => {
  it("已有部分存档时仍从完整历史补齐，之后读存档不再重建", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_rebuild"
      harness.sessions.set(sessionID, { location: OWNER })
      harness.messages.set(sessionID, [
        assistant(10, 2, { read: 4, write: 1 }, ["read"]),
        assistant(20, 3, { read: 6, write: 2 }, ["grep"]),
      ])
      await saveStats(harness.storage, sessionID, {
        steps: 1,
        input: 10,
        output: 2,
        cached: 4,
        tools: { stale: 9 },
      })

      const panel = await harness.panelGet({ sessionID })
      expect(panel.stats).toMatchObject({ steps: 2, input: 43, output: 5, cached: 10 })
      expect(panel.stats.tools).toEqual([
        { name: "read", count: 1 },
        { name: "grep", count: 1 },
      ])
      expect(await loadStats(harness.storage, sessionID)).toEqual({
        steps: 2,
        input: 43,
        output: 5,
        cached: 10,
        lastInput: 28,
        lastTool: "grep",
        tools: { read: 1, grep: 1 },
      })

      const calls = harness.contextCalls.get(sessionID) ?? 0
      await harness.panelGet({ sessionID })
      expect(harness.contextCalls.get(sessionID) ?? 0).toBe(calls)
    } finally {
      await harness.close()
    }
  })

  it("首次重建读取失败时保留已有存档且不标记完成，下次仍会重试", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_rebuild_failure"
      harness.sessions.set(sessionID, { location: OWNER })
      const stored: SessionStats = {
        steps: 3,
        input: 30,
        output: 4,
        cached: 10,
        lastTool: "read",
        tools: { read: 2 },
      }
      await saveStats(harness.storage, sessionID, stored)
      harness.hooks.context = () => Promise.reject(new Error("context unavailable"))

      const panel = await harness.panelGet({ sessionID })
      expect(panel.stats).toMatchObject({
        steps: 3,
        input: 30,
        output: 4,
        cached: 10,
        lastTool: "read",
      })
      expect(await loadStats(harness.storage, sessionID)).toEqual(stored)

      delete harness.hooks.context
      harness.messages.set(sessionID, [assistant(40, 5, { read: 2, write: 1 }, ["grep"])])
      await harness.panelGet({ sessionID })

      expect(harness.contextCalls.get(sessionID)).toBe(2)
      expect(await loadStats(harness.storage, sessionID)).toMatchObject({
        steps: 1,
        input: 43,
        output: 5,
        cached: 2,
        lastTool: "grep",
      })
    } finally {
      await harness.close()
    }
  })

  it("重建保存失败时不打完成标记，下次 panelGet 会再重建", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_rebuild_save_failure"
      harness.sessions.set(sessionID, { location: OWNER })
      harness.messages.set(sessionID, [assistant(10, 1, { read: 0, write: 0 }, ["read"])])
      const set = vi.spyOn(harness.storage, "set").mockRejectedValueOnce(new Error("storage unavailable"))

      const first = await harness.panelGet({ sessionID })
      expect(first.stats.steps).toBe(1)
      expect(await loadStats(harness.storage, sessionID)).toBeNull()

      const second = await harness.panelGet({ sessionID })
      expect(second.stats.steps).toBe(1)
      expect(harness.contextCalls.get(sessionID)).toBe(2)
      expect(await loadStats(harness.storage, sessionID)).toMatchObject({
        steps: 1,
        input: 10,
        lastTool: "read",
      })
      expect(set).toHaveBeenCalledTimes(2)
    } finally {
      await harness.close()
    }
  })

  it("完成标记与工作副本都在时直接用内存值，不再读存档", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_marker_without_stats"
      harness.sessions.set(sessionID, { location: OWNER })
      harness.messages.set(sessionID, [assistant(10, 1, { read: 0, write: 0 }, ["read"])])

      await harness.panelGet({ sessionID })
      // 外部清掉存档：本实例内存副本仍是权威值，面板不重新读盘/重建。
      await harness.storage.remove(statsKey(sessionID))

      const rebuilt = await harness.panelGet({ sessionID })
      expect(rebuilt.stats.steps).toBe(1)
      expect(harness.contextCalls.get(sessionID)).toBe(1)
    } finally {
      await harness.close()
    }
  })

  it("重建历史没有工具时保留存档里的 lastTool", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_last_tool_fallback"
      harness.sessions.set(sessionID, { location: OWNER })
      harness.messages.set(sessionID, [assistant(10, 1, { read: 0, write: 0 })])
      await saveStats(harness.storage, sessionID, {
        steps: 1,
        input: 10,
        output: 1,
        cached: 0,
        lastTool: "read",
        tools: {},
      })

      const panel = await harness.panelGet({ sessionID })
      expect(panel.stats.lastTool).toBe("read")
      expect((await loadStats(harness.storage, sessionID))?.lastTool).toBe("read")
    } finally {
      await harness.close()
    }
  })

  it("首次重建与工具增量共用串行链，工具计数不被覆盖", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_serial"
      harness.sessions.set(sessionID, { location: OWNER })
      harness.messages.set(sessionID, [assistant(10, 1, { read: 0, write: 0 })])
      await saveStats(harness.storage, sessionID, PARTIAL)

      const started = deferred()
      const gate = deferred()
      harness.hooks.context = (id) => {
        if (id !== sessionID) return undefined
        started.resolve()
        return gate.promise.then(() => harness.messages.get(sessionID) ?? [])
      }

      const panelPromise = harness.panelGet({ sessionID })
      await started.promise

      let toolDone = false
      const toolPromise = harness.toolAfter({ tool: "read", sessionID }).then(() => {
        toolDone = true
      })
      await tick()
      // 首次重建占着同一个会话串行链，工具增量必须排在它后面。
      expect(toolDone).toBe(false)

      gate.resolve()
      await panelPromise
      await toolPromise

      // 工具增量先落在内存工作副本；panelGet 直接返回最新内存快照而不打断防抖。
      expect((await harness.panelGet({ sessionID })).stats.tools).toEqual([{ name: "read", count: 1 }])
      await harness.push({
        type: "session.execution.failed",
        data: { sessionID, error: { message: "flush" } },
      })
      await vi.waitFor(
        async () => {
          expect(await loadStats(harness.storage, sessionID)).toEqual({
            steps: 1,
            input: 10,
            output: 1,
            cached: 0,
            lastInput: 10,
            lastTool: "read",
            tools: { read: 1 },
          })
        },
        { timeout: 2000, interval: 50 },
      )
    } finally {
      await harness.close()
    }
  })

  it("首次重建与删除串行，重建后的迟到保存不复活统计", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_deleted_during_rebuild"
      harness.sessions.set(sessionID, { location: OWNER })
      harness.messages.set(sessionID, [assistant(10, 1, { read: 0, write: 0 })])
      await saveStats(harness.storage, sessionID, PARTIAL)

      const started = deferred()
      const gate = deferred()
      harness.hooks.context = (id) => {
        if (id !== sessionID) return undefined
        started.resolve()
        return gate.promise.then(() => harness.messages.get(sessionID) ?? [])
      }

      const panelPromise = harness.panelGet({ sessionID })
      await started.promise

      harness.sessions.delete(sessionID)
      const deletion = harness.push({ type: "session.deleted", data: { sessionID } })
      await tick()

      gate.resolve()
      await panelPromise
      await deletion
      expect(await loadStats(harness.storage, sessionID)).toBeNull()
    } finally {
      await harness.close()
    }
  })

  it("删除会话与迟到工具写入串行，旧统计不复活", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_deleted_late_tool"
      harness.sessions.set(sessionID, { location: OWNER })
      await saveStats(harness.storage, sessionID, {
        steps: 1,
        input: 5,
        output: 1,
        cached: 0,
        tools: { old: 1 },
      })

      const started = deferred()
      const release = deferred()
      harness.hooks.get = (id) => {
        if (id !== sessionID) return undefined
        started.resolve()
        return release.promise.then(() => ({ location: OWNER }))
      }

      const toolPromise = harness.toolAfter({ tool: "read", sessionID })
      await started.promise

      harness.sessions.delete(sessionID)
      const deletion = harness.push({ type: "session.deleted", data: { sessionID } })
      await tick()

      release.resolve()
      await toolPromise
      await deletion
      expect(await loadStats(harness.storage, sessionID)).toBeNull()
    } finally {
      await harness.close()
    }
  })

  it("同目录多会话的统计互不干扰", async () => {
    const harness = await createHarness(OWNER)
    try {
      harness.sessions.set("ses_a", { location: OWNER })
      harness.sessions.set("ses_b", { location: OWNER })
      harness.messages.set("ses_a", [assistant(10, 1, { read: 0, write: 0 })])
      harness.messages.set("ses_b", [
        assistant(20, 2, { read: 0, write: 0 }),
        assistant(30, 3, { read: 0, write: 0 }),
      ])

      const [a, b] = await Promise.all([
        harness.panelGet({ sessionID: "ses_a" }),
        harness.panelGet({ sessionID: "ses_b" }),
      ])

      expect(a.stats.steps).toBe(1)
      expect(a.stats.input).toBe(10)
      expect(b.stats.steps).toBe(2)
      expect(b.stats.input).toBe(50)
      expect((await loadStats(harness.storage, "ses_a"))?.input).toBe(10)
      expect((await loadStats(harness.storage, "ses_b"))?.input).toBe(50)
    } finally {
      await harness.close()
    }
  })

  it("同目录不同 workspaceID 的会话不写统计", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_other_workspace"
      harness.sessions.set(sessionID, {
        location: { directory: "/work", workspaceID: "ws_b" },
      })
      await saveStats(harness.storage, sessionID, {
        steps: 1,
        input: 5,
        output: 1,
        cached: 0,
        tools: { old: 1 },
      })

      const panel = await harness.panelGet({ sessionID })
      // 非归属实例允许只读回查共享 storage 的持久化统计，避免多会话/跨目录查看时底栏误显示 0。
      expect(panel.stats.steps).toBe(1)

      await harness.toolAfter({ tool: "read", sessionID })
      await harness.push({
        type: "session.step.ended",
        data: {
          sessionID,
          tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      })

      expect(await loadStats(harness.storage, sessionID)).toEqual({
        steps: 1,
        input: 5,
        output: 1,
        cached: 0,
        tools: { old: 1 },
      })
      expect(harness.storage.values.has(statsKey(sessionID))).toBe(true)
    } finally {
      await harness.close()
    }
  })
})

describe("工具可见性与事件订阅", () => {
  it("context / compaction / generate 三类请求使用同一工具表", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_hooks"
      // 子代理：goal 与 scheduling 工具都应从三类请求里消失。
      harness.sessions.set(sessionID, { location: OWNER, parentID: "ses_parent" })
      const keySets: string[] = []
      for (const name of ["context", "compaction", "generate"]) {
        const tools: Record<string, unknown> = {


          cron_create: {},
          cron_list: {},
          cron_delete: {},
          schedule_wakeup: {},
          read: {},
          bash: {},
        }
        await harness.runSessionHook(name, sessionID, tools)
        keySets.push(Object.keys(tools).sort().join(","))
      }
      expect(new Set(keySets).size).toBe(1)
      expect(keySets[0]).toBe("bash,read")
    } finally {
      await harness.close()
    }
  })

  it("事件订阅只传需要处理的白名单类型", async () => {
    const harness = await createHarness(OWNER)
    try {
      await tick()
      expect(harness.subscribedTypes()).toEqual([...HANDLED_EVENT_TYPES])
      // 白名单之外的事件在宿主侧丢弃，push 立即完成而不是卡在队列里。
      await harness.push({ type: "session.text.delta", data: { sessionID: "ses_noise" } })
    } finally {
      await harness.close()
    }
  })
})

describe("统计合并刷盘与面板刷新", () => {
  it("工具增量由合并刷盘落盘，执行终态再兜底刷盘", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_flush_terminal"
      harness.sessions.set(sessionID, { location: OWNER })

      await harness.toolAfter({ tool: "read", sessionID })
      // execute.after 不再同步刷盘（避免每次工具调用都写盘）：hook 返回时计数只在内存副本里，
      // 靠 3s 合并定时器或执行终态落盘；这里触发执行终态立即刷盘。
      await harness.push({
        type: "session.execution.failed",
        data: { sessionID, error: { message: "boom" } },
      })
      await vi.waitFor(
        async () => {
          expect(await loadStats(harness.storage, sessionID)).toMatchObject({
            steps: 0,
            tools: { read: 1 },
            lastTool: "read",
          })
        },
        { timeout: 2000, interval: 50 },
      )
    } finally {
      await harness.close()
    }
  })

  it("session.moved 后失效归属缓存，新 location 可以记账", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_moved_in"
      harness.sessions.set(sessionID, { location: { directory: "/other" } })
      // 先查一次并缓存否定结果。
      expect((await harness.panelGet({ sessionID })).stats.steps).toBe(0)

      harness.sessions.set(sessionID, { location: OWNER })
      await harness.push({
        type: "session.moved",
        data: { sessionID, location: { directory: OWNER.directory, workspaceID: OWNER.workspaceID } },
      })
      // 按会话串行队列是异步分发的：等 moved 处理完（失效归属缓存）再记账，
      // 否则 toolAfter 可能抢在失效之前按旧归属被拒。
      await tick()
      await harness.toolAfter({ tool: "read", sessionID })
      await harness.push({
        type: "session.execution.failed",
        data: { sessionID, error: { message: "boom" } },
      })
      // 同理等终态刷盘链追上再断言落盘结果。
      await vi.waitFor(
        async () => {
          expect(await loadStats(harness.storage, sessionID)).toMatchObject({
            steps: 0,
            tools: { read: 1 },
          })
        },
        { timeout: 2000, interval: 50 },
      )
    } finally {
      await harness.close()
    }
  })

  it("连续 step.ended 只合并出一次 panelUpdated", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_panel_coalesce"
      harness.sessions.set(sessionID, { location: OWNER })
      for (let index = 0; index < 10; index += 1) {
        await harness.push({
          type: "session.step.ended",
          data: {
            sessionID,
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        })
      }
      await vi.waitFor(() => {
        expect(harness.panelEmits()).toEqual([sessionID])
      }, { timeout: 2_000, interval: 10 })
    } finally {
      await harness.close()
    }
  })

  it("删除会话会取消尚未发出的 panelUpdated", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_panel_deleted"
      harness.sessions.set(sessionID, { location: OWNER })
      await harness.push({
        type: "session.step.ended",
        data: {
          sessionID,
          tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      })
      harness.sessions.delete(sessionID)
      await harness.push({ type: "session.deleted", data: { sessionID } })
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 80)
      })
      expect(harness.panelEmits()).toEqual([])
    } finally {
      await harness.close()
    }
  })

  it("连续 3 轮压缩交替 step 与工具：每次压缩清过期 lastInput 且累计统计持续准确", async () => {
    const harness = await createHarness(OWNER)
    try {
      const sessionID = "ses_multi_compaction_stats"
      harness.sessions.set(sessionID, { location: OWNER })
      // 模拟会话打开时 TUI 面板首次挂载完成初始化
      expect((await harness.panelGet({ sessionID })).stats.steps).toBe(0)

      // 第 1 轮：2 个 step + 1 次工具调用
      await harness.push({
        type: "session.step.ended",
        data: { sessionID, tokens: { input: 20_000, output: 500, reasoning: 0, cache: { read: 10_000, write: 0 } } },
      })
      await harness.toolAfter({ tool: "read", sessionID })
      await harness.push({
        type: "session.step.ended",
        data: { sessionID, tokens: { input: 35_000, output: 800, reasoning: 0, cache: { read: 15_000, write: 0 } } },
      })
      await vi.waitFor(
        async () => {
          expect((await harness.panelGet({ sessionID })).stats).toMatchObject({
            steps: 2,
            input: 80_000,
            output: 1_300,
            cached: 25_000,
            lastInput: 50_000,
            tools: [{ name: "read", count: 1 }],
          })
        },
        { timeout: 2000, interval: 50 },
      )

      // 第 1 次压缩完成：清掉过期 lastInput，累计值完整保留，并推送面板更新
      await harness.push({ type: "session.compaction.ended", data: { sessionID, status: "completed" } })
      await vi.waitFor(
        async () => {
          const panel = await harness.panelGet({ sessionID })
          expect(panel.stats.lastInput).toBeUndefined()
          expect(panel.stats.steps).toBe(2)
          expect(panel.stats.input).toBe(80_000)
          expect(panel.stats.output).toBe(1_300)
          expect(panel.stats.cached).toBe(25_000)
          expect(panel.stats.tools).toEqual([{ name: "read", count: 1 }])
        },
        { timeout: 2000, interval: 50 },
      )

      // 第 2 轮：压缩后新 step（小上下文）+ edit 工具，随后第 2 次压缩
      await harness.push({
        type: "session.step.ended",
        data: { sessionID, tokens: { input: 4_000, output: 300, reasoning: 0, cache: { read: 1_000, write: 0 } } },
      })
      await harness.toolAfter({ tool: "edit", sessionID })
      await vi.waitFor(
        async () => {
          expect((await harness.panelGet({ sessionID })).stats).toMatchObject({
            steps: 3,
            input: 85_000,
            output: 1_600,
            cached: 26_000,
            lastInput: 5_000,
          })
          const names = (await harness.panelGet({ sessionID })).stats.tools.map((t) => `${t.name}:${String(t.count)}`)
          expect(names.sort()).toEqual(["edit:1", "read:1"])
        },
        { timeout: 2000, interval: 50 },
      )
      await harness.push({ type: "session.compaction.ended", data: { sessionID, status: "completed" } })
      await vi.waitFor(
        async () => {
          expect((await harness.panelGet({ sessionID })).stats.lastInput).toBeUndefined()
        },
        { timeout: 2000, interval: 50 },
      )

      // 第 3 轮：再次压缩前的新 step + 正常结束，落盘统计完全一致
      await harness.push({
        type: "session.step.ended",
        data: { sessionID, tokens: { input: 3_000, output: 200, reasoning: 0, cache: { read: 500, write: 0 } } },
      })
      await harness.push({ type: "session.execution.succeeded", data: { sessionID } })
      await vi.waitFor(
        async () => {
          expect(await loadStats(harness.storage, sessionID)).toMatchObject({
            steps: 4,
            input: 88_500,
            output: 1_800,
            cached: 26_500,
            lastInput: 3_500,
            tools: { read: 1, edit: 1 },
          })
        },
        { timeout: 2000, interval: 50 },
      )
      expect(harness.panelEmits().length).toBeGreaterThanOrEqual(1)
    } finally {
      await harness.close()
    }
  })
})
