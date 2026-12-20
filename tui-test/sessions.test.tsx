import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { ManagedSessionSummary, ToolkitRpcClient } from "../src/shared/rpc-types.ts"
import { openSessionMenu } from "../src/tui/session-menu.ts"

const DAY_MS = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0)

type LayerSpec = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

function createHarness() {
  const layers: (() => LayerSpec)[] = []
  const toasts: { readonly message: string; readonly variant: string }[] = []
  let activeDialog: (() => JSX.Element) | undefined
  const [dialogView, setDialogView] = createSignal<(() => JSX.Element) | undefined>(undefined)

  const context = {
    renderer: { width: 92, height: 30 },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        formfield: { base: "#ffffff" },
        feedback: {
          warning: { base: "#ffcc00" },
          error: { base: "#ff0000" },
          success: { base: "#00cc66" },
          info: { base: "#3399ff" },
        },
      },
      background: {
        base: "#111111",
        raised: { high: "#222222" },
      },
    },
    keymap: {
      layer: (factory: () => LayerSpec) => {
        layers.push(factory)
        return () => {
          const idx = layers.indexOf(factory)
          if (idx >= 0) layers.splice(idx, 1)
        }
      },
    },
    ui: {
      toast: {
        show: (input: { readonly message: string; readonly variant: string }) => {
          toasts.push(input)
        },
      },
      dialog: {
        show: (render: () => JSX.Element) => {
          layers.length = 0
          activeDialog = render
          setDialogView(() => render)
        },
        set: () => undefined,
        clear: () => {
          layers.length = 0
          activeDialog = undefined
          setDialogView(undefined)
        },
      },
    },
  } as unknown as Context

  const press = (bind: string): boolean => {
    const active = layers
      .map((factory) => factory())
      .filter((layer) => layer.enabled !== false)
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    for (const layer of active) {
      const cmd = layer.commands?.find((item) => item.bind === bind)
      if (cmd !== undefined) {
        cmd.run()
        return true
      }
    }
    return false
  }

  return {
    context,
    toasts,
    press,
    hasDialog: () => activeDialog !== undefined,
    Root: () => <Show when={dialogView()} keyed>{(view) => view()}</Show>,
  }
}

async function flush(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 15))
}

describe("TUI /sessions 交互流", () => {
  test("展示会话列表、支持单删确认并保护运行中会话，支持按天数批量清理", async () => {
    const harness = createHarness()
    let sessions: ManagedSessionSummary[] = [
      {
        id: "ses_run",
        title: "Running Task",
        directory: "/work/a",
        createdAt: NOW - 2 * DAY_MS,
        updatedAt: NOW - 5 * 60_000,
        archived: false,
        running: true,
        totalTokens: 1200,
      },
      {
        id: "ses_idle",
        title: "Idle Feature",
        directory: "/work/b",
        createdAt: NOW - 5 * DAY_MS,
        updatedAt: NOW - 3 * DAY_MS,
        archived: false,
        running: false,
        totalTokens: 4500,
      },
      {
        id: "ses_old",
        title: "Ancient Draft",
        directory: "/work/c",
        createdAt: NOW - 60 * DAY_MS,
        updatedAt: NOW - 45 * DAY_MS,
        archived: true,
        running: false,
        totalTokens: 800,
      },
    ]

    const deletedSingle: string[] = []
    const prunedCalls: { readonly retentionDays?: number; readonly dryRun?: boolean }[] = []

    const client = {
      sessionsList: () => Promise.resolve({ ok: true, sessions: [...sessions] }),
      sessionDelete: ({ sessionID }: { readonly sessionID: string }) => {
        deletedSingle.push(sessionID)
        sessions = sessions.filter((s) => s.id !== sessionID)
        return Promise.resolve({ ok: true })
      },
      sessionsPrune: ({ retentionDays, dryRun }: { readonly retentionDays?: number; readonly dryRun?: boolean }) => {
        prunedCalls.push({ retentionDays, dryRun })
        const cutoff = NOW - (retentionDays ?? 30) * DAY_MS
        const expired = sessions.filter((s) => !s.running && s.updatedAt < cutoff)
        if (dryRun !== true) {
          const ids = new Set(expired.map((s) => s.id))
          sessions = sessions.filter((s) => !ids.has(s.id))
        }
        return Promise.resolve({
          ok: true,
          retentionDays: retentionDays ?? 30,
          matchedCount: expired.length,
          deletedIDs: dryRun === true ? [] : expired.map((s) => s.id),
          skippedRunning: 0,
          failedCount: 0,
        })
      },
      events: {
        on: () => () => undefined,
      },
    } as unknown as ToolkitRpcClient

    const copy = () => resolveMessages("zh")
    const rendered = await testRender(() => <harness.Root />, { width: 92, height: 30 })

    const menuPromise = openSessionMenu({
      context: harness.context,
      client,
      copy,
      rpcOptions: () => ({}),
      getRetentionDays: () => 30,
      now: () => NOW,
    })

    await flush()
    await rendered.renderOnce()
    const frame1 = rendered.captureCharFrame()
    expect(frame1).toContain("会话管理（共 3 条）")
    expect(frame1).toContain("清理 30 天前未更新的旧会话")
    expect(frame1).toContain("Running Task")
    expect(frame1).toContain("Idle Feature")
    expect(frame1).toContain("Ancient Draft")

    // 1. 选中第 2 项（Running Task）回车 -> 应触发保护提示，不调用删除
    harness.press("down")
    harness.press("enter")
    await flush()
    expect(harness.toasts.some((t) => t.message.includes("不能删除正在运行"))).toBe(true)
    expect(deletedSingle).toEqual([])

    // 2. 选中第 3 项（Idle Feature）回车 -> 弹出危险确认框 -> 回车确认删除
    harness.press("down")
    harness.press("down")
    harness.press("enter")
    await flush()
    await rendered.renderOnce()
    const confirmFrame = rendered.captureCharFrame()
    expect(confirmFrame).toContain("删除会话")
    expect(confirmFrame).toContain("Idle Feature")

    // 默认焦点在「取消」或「确认」，切到确认按钮并回车（danger confirm 默认焦点在取消，按左切到确认）
    harness.press("left")
    harness.press("enter")
    await flush()
    expect(deletedSingle).toEqual(["ses_idle"])

    // 3. 回到列表后，第一项即为「清理 30 天前未更新的旧会话」-> 回车 -> dryRun + 确认 -> 真正删除 Ancient Draft
    harness.press("enter")
    await flush()
    await rendered.renderOnce()
    const pruneConfirmFrame = rendered.captureCharFrame()
    expect(pruneConfirmFrame).toContain("1 条超过 30 天未更新")

    harness.press("left")
    harness.press("enter")
    await flush()
    expect(prunedCalls).toEqual([
      { retentionDays: 30, dryRun: true },
      { retentionDays: 30, dryRun: false },
    ])
    expect(sessions.map((s) => s.id)).toEqual(["ses_run"])

    // 4. Esc 退出会话管理弹窗
    harness.press("escape")
    await flush()
    await menuPromise
    rendered.renderer.destroy()
  })

  test("批量清理确认后立即切到带进度条的进度框，并随进度事件实时刷新", async () => {
    const harness = createHarness()
    let sessions: ManagedSessionSummary[] = [
      {
        id: "ses_old_1",
        title: "Old One",
        directory: "/work/1",
        createdAt: NOW - 60 * DAY_MS,
        updatedAt: NOW - 50 * DAY_MS,
        archived: false,
        running: false,
        totalTokens: 100,
      },
      {
        id: "ses_old_2",
        title: "Old Two",
        directory: "/work/2",
        createdAt: NOW - 60 * DAY_MS,
        updatedAt: NOW - 40 * DAY_MS,
        archived: false,
        running: false,
        totalTokens: 100,
      },
    ]

    let emitProgress: ((event: { readonly data: { readonly done: number; readonly total: number; readonly deleted: number; readonly failed: number } }) => void) | undefined
    let releasePrune: (() => void) | undefined
    const pruneGate = new Promise<void>((resolve) => {
      releasePrune = resolve
    })

    const client = {
      sessionsList: () => Promise.resolve({ ok: true, sessions: [...sessions] }),
      sessionDelete: () => Promise.resolve({ ok: true }),
      sessionsPrune: async ({ retentionDays, dryRun }: { readonly retentionDays?: number; readonly dryRun?: boolean }) => {
        if (dryRun === true) {
          return {
            ok: true,
            retentionDays: retentionDays ?? 30,
            matchedCount: sessions.length,
            deletedIDs: [],
            skippedRunning: 0,
            failedCount: 0,
          }
        }
        await pruneGate
        const deletedIDs = sessions.map((s) => s.id)
        sessions = []
        return {
          ok: true,
          retentionDays: retentionDays ?? 30,
          matchedCount: deletedIDs.length,
          deletedIDs,
          skippedRunning: 0,
          failedCount: 0,
        }
      },
      events: {
        on: (name: string, handler: typeof emitProgress) => {
          if (name === "sessionsPruneProgress") emitProgress = handler
          return () => {
            if (name === "sessionsPruneProgress") emitProgress = undefined
          }
        },
      },
    } as unknown as ToolkitRpcClient

    const copy = () => resolveMessages("zh")
    const rendered = await testRender(() => <harness.Root />, { width: 92, height: 30 })

    const menuPromise = openSessionMenu({
      context: harness.context,
      client,
      copy,
      rpcOptions: () => ({}),
      getRetentionDays: () => 30,
      now: () => NOW,
    })

    await flush()
    // 打开批量清理确认框并确认
    harness.press("enter")
    await flush()
    harness.press("left")
    harness.press("enter")
    await flush()
    await rendered.renderOnce()

    // 确认后应立刻切换到进度框（0/2、0%、进度条），不再停在确认删除按钮上
    const initialProgressFrame = rendered.captureCharFrame()
    expect(initialProgressFrame).toContain("正在清理旧会话 (0/2)")
    expect(initialProgressFrame).toContain("0%")
    expect(initialProgressFrame).toContain("░")
    expect(initialProgressFrame).not.toContain("确认删除")

    // 收到 1/2 进度事件后实时推进到 50% 并出现已填充进度块
    emitProgress?.({ data: { done: 1, total: 2, deleted: 1, failed: 0 } })
    await flush()
    await rendered.renderOnce()
    const midProgressFrame = rendered.captureCharFrame()
    expect(midProgressFrame).toContain("正在清理旧会话 (1/2)")
    expect(midProgressFrame).toContain("50%")
    expect(midProgressFrame).toContain("█")

    // 放行完成清理，关闭进度框并弹成功提示
    releasePrune?.()
    await flush()
    expect(harness.toasts.some((t) => t.message.includes("已清理 2 条旧会话"))).toBe(true)

    harness.press("escape")
    await flush()
    await menuPromise
    rendered.renderer.destroy()
  })
})
