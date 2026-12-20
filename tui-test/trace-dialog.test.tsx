import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { ContextTraceData } from "../src/shared/rpc-trace.ts"
import { openTraceDialog, TraceDialogView } from "../src/tui/trace-dialog.tsx"

type LayerSpec = {
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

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
      rawContent: "FULL_RAW_ASSISTANT_BODY",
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

function createHarness(width: number, height: number) {
  const layers: (() => LayerSpec)[] = []
  const toasts: { readonly message: string; readonly variant: string }[] = []
  const [dialogView, setDialogView] = createSignal<(() => JSX.Element) | undefined>(undefined)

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
    ui: {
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
    },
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

  return { context, toasts, dialogView, trigger }
}

describe("TraceDialogView", () => {
  test("宽屏下支持选择条目、展开概述与切换到原始内容，以及切换时长模式与折叠调用", async () => {
    const h = createHarness(140, 38)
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
      { width: 140, height: 38 },
    )
    await view.renderOnce()
    const initial = view.captureCharFrame()
    expect(initial).toContain("上下文轨迹")
    expect(initial).toContain("初始系统提示词")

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

  test("窄屏下列表与详情全屏切换，无会话时弹 warning toast", async () => {
    const h = createHarness(68, 26)
    const copy = resolveMessages("zh")

    // 无会话场景
    await openTraceDialog({
      context: h.context,
      copy: () => copy,
      loadTrace: async () => undefined,
    })
    expect(h.toasts).toHaveLength(1)
    expect(h.toasts[0]?.variant).toBe("warning")

    // 窄屏渲染：Enter 切全屏详情，Esc 退回列表
    const view = await testRender(
      () => (
        <Show when={h.dialogView()}>
          {(render) => render()()}
        </Show>
      ),
      { width: 68, height: 26 },
    )
    void openTraceDialog({
      context: h.context,
      copy: () => copy,
      loadTrace: async () => TRACE_FIXTURE,
    })
    await Bun.sleep(10)
    await view.renderOnce()
    expect(view.captureCharFrame()).toContain("ping")

    h.trigger("down")
    h.trigger("down")
    h.trigger("return")
    await view.renderOnce()
    expect(view.captureCharFrame()).toContain("← 返回列表")

    h.trigger("escape")
    await view.renderOnce()
    expect(view.captureCharFrame()).toContain("初始系统提示词")

    view.renderer.destroy()
  })
})
