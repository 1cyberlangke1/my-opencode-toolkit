import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import plugin from "../src/index.ts"
import { CONFIG_FILE } from "../src/shared/config-paths.ts"
import { clearSettingsCache } from "../src/shared/settings-store.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"
import { flushMicrotasks, MemoryStore } from "./helpers.ts"

function createPluginTestContext() {
  const dir = mkdtempSync(join(tmpdir(), "toolkit-compaction-guard-"))
  mkdirSync(join(dir, ".opencode"), { recursive: true })
  writeFileSync(
    join(dir, ".opencode", CONFIG_FILE),
    JSON.stringify({
      time: { enabled: false },
      subagentModelGuard: {
        enabled: true,
        allowedModels: ["openai/gpt-5.4-mini"],
        pruneUnavailableModels: false,
      },
    }),
    "utf8",
  )
  clearSettingsCache()

  const pendingResolvers: ((value: IteratorResult<{ readonly type: string; readonly data?: unknown }>) => void)[] = []
  const queuedEvents: { readonly type: string; readonly data?: unknown }[] = []
  let closed = false

  let promptHook: ((input: { readonly sessionID: string }) => Promise<void> | void) | undefined
  const synthetic = vi.fn().mockResolvedValue(undefined)
  const store = new MemoryStore()
  const disposable = () => Promise.resolve({ dispose: vi.fn().mockResolvedValue(undefined) })

  const ctx = {
    location: { directory: dir },
    storage: store,
    session: {
      synthetic,
      get: vi.fn().mockImplementation(({ sessionID }: { readonly sessionID: string }) =>
        Promise.resolve({
          id: sessionID,
          location: { directory: dir },
          data: { id: sessionID, directory: dir },
        }),
      ),
      list: vi.fn().mockResolvedValue({ data: [] }),
      context: vi.fn().mockResolvedValue([]),
      hook: vi.fn((name: string, fn: (input: { readonly sessionID: string }) => Promise<void> | void) => {
        if (name === "prompt") promptHook = fn
        return disposable()
      }),
    },
    tool: {
      hook: vi.fn(() => disposable()),
      transform: vi.fn(() => disposable()),
      register: vi.fn(() => disposable()),
      reload: vi.fn().mockResolvedValue(undefined),
    },
    command: {
      register: vi.fn(() => disposable()),
      transform: vi.fn(() => disposable()),
      reload: vi.fn().mockResolvedValue(undefined),
    },
    event: {
      subscribe: vi.fn(({ signal }: { readonly signal?: AbortSignal }) => {
        signal?.addEventListener("abort", () => {
          closed = true
          while (pendingResolvers.length > 0) {
            pendingResolvers.shift()?.({ value: undefined as never, done: true })
          }
        })
        return {
          [Symbol.asyncIterator]() {
            return {
              next(): Promise<IteratorResult<{ readonly type: string; readonly data?: unknown }>> {
                const nextEvent = queuedEvents.shift()
                if (nextEvent !== undefined) {
                  return Promise.resolve({ value: nextEvent, done: false })
                }
                if (closed) return Promise.resolve({ value: undefined as never, done: true })
                return new Promise((resolve) => {
                  pendingResolvers.push(resolve)
                })
              },
            }
          },
        }
      }),
    },
    rpc: {
      register: vi.fn().mockResolvedValue({
        events: { emit: vi.fn().mockResolvedValue(undefined) },
        dispose: vi.fn().mockResolvedValue(undefined),
      }),
    },
    provider: {
      reload: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue({ data: [] }),
    },
    model: {
      reload: vi.fn().mockResolvedValue(undefined),
      list: vi.fn().mockResolvedValue({ data: [] }),
    },
    agent: {
      get: vi.fn().mockResolvedValue({ data: {} }),
    },
    shell: {
      hook: vi.fn(() => disposable()),
    },
  } as unknown as Plugin.Context

  return {
    ctx,
    synthetic,
    cleanup: () => {
      clearSettingsCache()
      rmSync(dir, { recursive: true, force: true })
    },
    emitEvent: async (event: { readonly type: string; readonly data?: unknown }) => {
      if (pendingResolvers.length > 0) {
        pendingResolvers.shift()?.({ value: event, done: false })
      } else {
        queuedEvents.push(event)
      }
      await flushMicrotasks()
    },
    triggerPromptHook: async (sessionID: string) => {
      if (promptHook === undefined) throw new Error("prompt hook not registered")
      await promptHook({ sessionID })
    },
  }
}

describe("压缩后自动注入子代理模型白名单策略（不依赖用户发消息）", () => {
  it("session.compaction.ended 完成后无需用户发送消息，立即以 resume:false 注入策略声明", async () => {
    const { ctx, synthetic, emitEvent, cleanup } = createPluginTestContext()
    const dispose = await plugin.setup(ctx)
    try {
      await emitEvent({
        type: "session.compaction.ended",
        data: { sessionID: "ses_compact_1", status: "completed" },
      })

      expect(synthetic).toHaveBeenCalledTimes(1)
      const call = synthetic.mock.calls[0]?.[0] as {
        readonly sessionID?: string
        readonly text?: string
        readonly resume?: boolean
        readonly metadata?: Record<string, unknown>
      }
      expect(call.sessionID).toBe("ses_compact_1")
      expect(call.resume).toBe(false)
      expect(call.text).toContain("[Subagent Model Policy]")
      expect(call.text).toContain("`openai/gpt-5.4-mini`")
      expect(call.metadata?.["subagentModelGuard"]).toBe(true)
    } finally {
      await dispose?.()
      cleanup()
    }
  })

  it("session.compaction.ended 失败时不重置也不重复注入", async () => {
    const { ctx, synthetic, emitEvent, triggerPromptHook, cleanup } = createPluginTestContext()
    const dispose = await plugin.setup(ctx)
    try {
      await triggerPromptHook("ses_compact_fail")
      expect(synthetic).toHaveBeenCalledTimes(1)

      await emitEvent({
        type: "session.compaction.ended",
        data: { sessionID: "ses_compact_fail", status: "failed" },
      })
      expect(synthetic).toHaveBeenCalledTimes(1)

      await triggerPromptHook("ses_compact_fail")
      expect(synthetic).toHaveBeenCalledTimes(1)
    } finally {
      await dispose?.()
      cleanup()
    }
  })

  it("同一会话并发触发 triggerPrompt 时按会话串行化，不重复注入两条策略声明", async () => {
    let releaseFirst: (() => void) | undefined
    const firstPending = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let calls = 0
    const synthetic = vi.fn().mockImplementation(async () => {
      calls += 1
      if (calls === 1) await firstPending
    })
    const ctx = {
      location: { directory: "/repo" },
      session: {
        synthetic,
        context: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockResolvedValue({
          id: "ses_race",
          location: { directory: "/repo" },
          data: { id: "ses_race", directory: "/repo" },
        }),
      },
      model: { list: vi.fn().mockResolvedValue({ data: [] }) },
    } as unknown as Plugin.Context

    const guard = createSubagentModelGuard({
      ctx,
      roles: {
        isSubagent: vi.fn().mockResolvedValue(false),
        forget: vi.fn(),
      },
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5.4-mini"],
          pruneUnavailableModels: false,
        }),
    })

    const p1 = guard.triggerPrompt("ses_race")
    const p2 = guard.triggerPrompt("ses_race")
    await Promise.resolve()
    releaseFirst?.()
    await Promise.all([p1, p2])

    expect(synthetic).toHaveBeenCalledTimes(1)
  })
})
