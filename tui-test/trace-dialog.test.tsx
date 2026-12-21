import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { ContextTraceData } from "../src/shared/rpc-trace.ts"
import { TraceDialogView } from "../src/tui/trace-dialog.tsx"
import { openTraceDialog } from "../src/tui/trace-opener.tsx"

type LayerSpec = {
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

const LONG_RAW = Array.from({ length: 60 }, (_, i) => `LINE_${String(i + 1).padStart(2, "0")}_RAW_CONTENT`).join("\n")

const TRACE_FIXTURE: ContextTraceData = {
  sessionID: "ses_trace_test",
  title: "Ping",
  model: "deepseek-reasoner",
  totalTurns: 2,
  totalTokens: 1662,
  tools: [{ name: "read", description: "Read file" }],
  entries: [
    {
      id: "sys:0",
      index: 0,
      turn: 0,
      step: 0,
      kind: "system",
      lane: 0,
      title: "初始系统提示词",
      preview: "初始系统提示词",
      rawContent: "System prompt body line 1\nSystem prompt body line 2",
      status: "completed",
    },
    {
      id: "u:1",
      index: 1,
      turn: 1,
      step: 0,
      kind: "user",
      lane: 0,
      title: "ping",
      preview: "ping",
      rawContent: "ping",
      status: "completed",
    },
    {
      id: "a:1",
      index: 2,
      turn: 1,
      step: 1,
      kind: "assistant",
      lane: 1,
      requestNumber: 1,
      title: "pong",
      preview: "pong",
      rawContent: `FULL_RAW_ASSISTANT_BODY\n${LONG_RAW}`,
      reasoning: "Thinking step",
      status: "completed",
      startedAt: Date.UTC(2026, 11, 12, 7, 34, 57, 476),
      durationMs: 8320,
      reasoningMs: 1560,
      tokens: { input: 520, output: 438, cacheRead: 256, total: 1214 },
    },
    {
      id: "t:1",
      index: 3,
      turn: 1,
      step: 1,
      kind: "tool",
      lane: 2,
      parentIndex: 2,
      title: "read",
      preview: "read README.md",
      rawContent: '{"filePath":"README.md"}',
      inputRaw: '{"filePath":"README.md"}',
      outputRaw: "# Toolkit",
      status: "completed",
      durationMs: 180,
    },
  ],
}

function createHarness(width: number, height: number, opts?: { readonly withSlot?: boolean }) {
  const layers: (() => LayerSpec)[] = []
  const toasts: { readonly message: string; readonly variant: string }[] = []
  const [dialogView, setDialogView] = createSignal<(() => JSX.Element) | undefined>(undefined)
  let slotMounted = 0
  let slotDisposed = 0

  const ui: Record<string, unknown> = {
    toast: {
      show: (input: { readonly message: string; readonly variant: string }) => {
        toasts.push(input)
      },
    },
    dialog: {
      show: (render: () => JSX.Element) => {
        layers.length = 0
        setDialogView(() => render)
      },
      set: () => undefined,
      clear: () => {
        layers.length = 0
        setDialogView(undefined)
      },
    },
    router: { current: () => ({ type: "session", sessionID: "ses_trace_test" }) },
  }

  if (opts?.withSlot === true) {
    ui["slot"] = (claim: { readonly append?: string; readonly render: () => JSX.Element }) => {
      slotMounted += 1
      layers.length = 0
      setDialogView(() => claim.render)
      return () => {
        slotDisposed += 1
        layers.length = 0
        setDialogView(undefined)
      }
    }
  }

  const context = {
    renderer: { width, height },
    theme: {
      text: {
        base: "#e6edf3",
        muted: "#8b949e",
        formfield: { base: "#e6edf3" },
        feedback: {
          warning: { base: "#d29922" },
          error: { base: "#f85149" },
          success: { base: "#3fb950" },
          info: { base: "#4f8ef7" },
        },
      },
      background: {
        base: "#0d1117",
        raised: { high: "#161b22" },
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
    ui,
  } as unknown as Context

  const trigger = (bind: string): void => {
    for (let i = layers.length - 1; i >= 0; i--) {
      const cmd = layers[i]?.().commands?.find((c) => c.bind === bind)
      if (cmd !== undefined) {
        cmd.run()
        return
      }
    }
  }

  return {
    context,
    toasts,
    dialogView,
    trigger,
    getSlotStats: () => ({ slotMounted, slotDisposed }),
  }
}

describe("TraceDialogView", () => {
  test("宽屏下渲染统一搜索框、展开概述与原文、支持滚轮滚动与折叠开关", async () => {
    const h = createHarness(160, 42)
    let closed = false
    const copy = resolveMessages("zh")
    const view = await testRender(
      () => (
        <TraceDialogView
          context={h.context}
          copy={copy}
          data={TRACE_FIXTURE}
          onRefresh={async () => TRACE_FIXTURE}
          onClose={() => {
            closed = true
          }}
        />
      ),
      { width: 160, height: 42 },
    )
    await view.renderOnce()
    const initial = view.captureCharFrame()
    expect(initial).toContain("上下文轨迹")
    expect(initial).toContain("初始系统提示词")
    expect(initial).toContain("▍ ⌕")
    expect(initial).toContain("esc")

    // 移动到助手行（index 2）并打开详情检查器
    h.trigger("down")
    h.trigger("down")
    h.trigger("return")
    await view.renderOnce()
    const overviewFrame = view.captureCharFrame()
    expect(overviewFrame).toContain("请求 #1")
    expect(overviewFrame).toContain("已完成")
    expect(overviewFrame).toContain("8.32s")
    expect(overviewFrame).toContain("52.6 tok/s")

    // 切换到原始内容页签（3）并开启时长模式（d）
    h.trigger("3")
    h.trigger("d")
    await view.renderOnce()
    const rawFrame = view.captureCharFrame()
    expect(rawFrame).toContain("FULL_RAW_ASSISTANT_BODY")
    expect(rawFrame).toContain("[*] 时长")
    expect(rawFrame).toContain("第 1-")

    // 模拟详情区域鼠标滚轮下滚，行号范围应推进
    await view.mockMouse.scroll(120, 20, "down")
    await view.renderOnce()
    const scrolledFrame = view.captureCharFrame()
    expect(scrolledFrame).toContain("第 4-")

    // 折叠工具调用（c）
    h.trigger("c")
    await view.renderOnce()
    expect(view.captureCharFrame()).not.toContain("read README.md")

    // 连续两次 Esc（先收起详情，再关闭弹窗）
    h.trigger("escape")
    await view.renderOnce()
    expect(closed).toBe(false)
    h.trigger("escape")
    await view.renderOnce()
    expect(closed).toBe(true)

    view.renderer.destroy()
  })

  test("窄屏下列表与详情全屏切换，无会话时弹 warning toast，且优先挂载 app slot", async () => {
    const h = createHarness(68, 26, { withSlot: true })
    const copy = resolveMessages("zh")

    // 无会话场景
    await openTraceDialog({
      context: h.context,
      copy: () => copy,
      loadTrace: async () => undefined,
    })
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0]?.variant).toBe("warning")

    // 窄屏渲染：通过 app slot 挂载大浮层，Enter 切全屏详情，Esc 退回列表再关闭
    const view = await testRender(
      () => (
        <Show when={h.dialogView()}>
          {(render) => render()()}
        </Show>
      ),
      { width: 68, height: 26 },
    )
    const openPromise = openTraceDialog({
      context: h.context,
      copy: () => copy,
      loadTrace: async () => TRACE_FIXTURE,
    })
    const frame = await view.waitForFrame((text) => text.includes("ping"))
    expect(h.getSlotStats().slotMounted).toBe(1)
    expect(frame).toContain("ping")

    h.trigger("down")
    h.trigger("down")
    h.trigger("return")
    await view.renderOnce()
    expect(view.captureCharFrame()).toContain("← 返回列表")

    h.trigger("escape")
    await view.renderOnce()
    expect(view.captureCharFrame()).toContain("初始系统提示词")

    h.trigger("escape")
    await openPromise
    expect(h.getSlotStats().slotDisposed).toBe(1)

    view.renderer.destroy()
  })
})
