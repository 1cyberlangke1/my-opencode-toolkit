import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import plugin from "../src/tui/main.tsx"

/** 已注册的 keymap 层。 */
type RegisteredLayer = {
  readonly commands?: readonly {
    readonly id?: string
    readonly slash?: { readonly name: string }
    readonly run: () => void | Promise<void>
  }[]
}

/** 一次 toast 调用。 */
type ToastCall = {
  readonly message: string
  readonly variant?: string
}

/** RPC toast 事件处理器。 */
type ToastHandler = (event: {
  readonly data: { readonly reason: string; readonly kind: string; readonly sessionID: string }
}) => void

/**
 * 输入：可选的设置写入实现。
 * 输出：实现 TUI setup 依赖的假上下文 + 捕获到的注册项。
 * 预期：不渲染真实终端；用来验证 setup 的注册、单窗挂载与销毁路径。
 */
function fakeContext(options: {
  readonly onSettingsSet?: (next: Settings) => Promise<Settings>
}): {
  readonly context: Context
  readonly slots: string[]
  readonly layers: RegisteredLayer[]
  readonly toasts: ToastCall[]
  readonly toastHandlers: ToastHandler[]
  readonly dialogShows: unknown[]
  readonly dialogSets: unknown[]
} {
  const slots: string[] = []
  const layers: RegisteredLayer[] = []
  const toasts: ToastCall[] = []
  const toastHandlers: ToastHandler[] = []
  const dialogShows: unknown[] = []
  const dialogSets: unknown[] = []

  const context = {
    renderer: { width: 120, height: 40 },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        feedback: {
          warning: { base: "#ffcc00" },
          error: { base: "#ff0000" },
          success: { base: "#00ff00" },
          info: { base: "#00ccff" },
        },
      },
      background: {
        base: "#111111",
        raised: { high: "#222222" },
      },
    },
    client: {
      rpc: () => ({
        settingsGet: () => Promise.resolve({ ...DEFAULT_SETTINGS }),
        settingsSet: (next: Settings) => options.onSettingsSet?.(next) ?? Promise.resolve(next),
        providersGet: () => Promise.resolve({ ok: true, providers: [] }),
        panelGet: () =>
          Promise.resolve({
            goal: null,
            loops: [],
            jobs: [],
            stats: { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, subagents: 0, lastTool: null, tools: [] },
            subagents: [],
          }),
        events: {
          on: (_name: string, handler: ToastHandler) => {
            toastHandlers.push(handler)
            return () => undefined
          },
        },
      }),
    },
    ui: {
      dialog: {
        show: (render: unknown) => {
          dialogShows.push(render)
        },
        set: (opts: unknown) => {
          dialogSets.push(opts)
        },
        clear: () => undefined,
        select: () => Promise.resolve(undefined),
        prompt: () => Promise.resolve(undefined),
      },
      toast: {
        show: (call: ToastCall) => {
          toasts.push(call)
        },
      },
      slot: (claim: { readonly append?: string; readonly prepend?: string }) => {
        slots.push(claim.append ?? claim.prepend ?? "")
        return () => undefined
      },
    },
    keymap: {
      layer: (factory: () => RegisteredLayer) => {
        layers.push(factory())
      },
    },
    data: {
      listen: () => () => undefined,
      session: {
        get: (id: string) => (id === "ses_1" ? { id } : undefined),
      },
    },
  } as unknown as Context

  return { context, slots, layers, toasts, toastHandlers, dialogShows, dialogSets }
}

describe("tui plugin setup", () => {
  test("注册侧栏 slot 与 /my-opencode-toolkit、/provider 斜杠命令，卸载时释放 slot", async () => {
    const { context, slots, layers } = fakeContext({})
    const cleanup = await plugin.setup(context)

    expect(slots).toEqual([
      "sidebar.content",
      "sidebar.content",
      "sidebar.content",
      "sidebar.content",
      "prompt.footer",
      "prompt.footer",
    ])
    expect(layers).toHaveLength(1)
    expect(layers[0]?.commands?.[0]?.slash?.name).toBe("my-opencode-toolkit")

    const providerCmd = layers[0]?.commands?.find((c) => c.slash?.name === "provider")
    expect(providerCmd).toBeDefined()
    expect(providerCmd?.id).toBe("my-opencode-toolkit.provider")

    await cleanup?.()
  })

  test("执行 /my-opencode-toolkit 直接通过 dialog.show 挂载单窗双栏设置面板", async () => {
    const { context, layers, dialogShows } = fakeContext({})
    const cleanup = await plugin.setup(context)

    await layers[0]?.commands?.[0]?.run()
    expect(dialogShows).toHaveLength(1)
    expect(typeof dialogShows[0]).toBe("function")

    await cleanup?.()
  })

  test("收到 plan skipped 事件时弹本地化 toast", async () => {
    const { context, toastHandlers, toasts } = fakeContext({})
    const cleanup = await plugin.setup(context)

    toastHandlers[0]?.({ data: { reason: "planSkipped", kind: "cron", sessionID: "ses_1" } })
    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.variant).toBe("warning")
    const zh = resolveMessages("zh")
    const en = resolveMessages("en")
    expect([zh.toast.planSkippedCron, en.toast.planSkippedCron]).toContain(toasts[0]?.message)

    toastHandlers[0]?.({ data: { reason: "planSkipped", kind: "loop", sessionID: "ses_1" } })
    expect(toasts).toHaveLength(2)
    expect([zh.toast.planSkippedLoop, en.toast.planSkippedLoop]).toContain(toasts[1]?.message)

    toastHandlers[0]?.({ data: { reason: "planSkipped", kind: "cron", sessionID: "ses_other" } })
    expect(toasts).toHaveLength(2)

    await cleanup?.()
  })
})
