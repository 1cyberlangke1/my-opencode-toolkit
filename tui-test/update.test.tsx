import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import {
  updateCommandLine,
  type UpdateCheckResult,
  type UpdateProgress,
  type UpdateStartResult,
} from "../src/shared/update.ts"
import plugin, { createUpdateMenu, type UpdateDeps } from "../src/tui/main.tsx"

type KeybindCommand = {
  readonly bind: string
  readonly run: () => void | Promise<void>
}

type KeymapLayerDef = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly (KeybindCommand & {
    readonly slash?: { readonly name: string }
  })[]
}

type ToastCall = {
  readonly title?: string
  readonly message: string
  readonly variant?: string
  readonly duration?: number
}

type UpdateCapture = {
  readonly layers: (() => KeymapLayerDef)[]
  readonly toasts: ToastCall[]
  shows: number
  clears: number
}

const COLORS = {
  base: RGBA.fromInts(240, 240, 240, 255),
  muted: RGBA.fromInts(136, 136, 136, 255),
  raised: RGBA.fromInts(40, 40, 40, 255),
  bg: RGBA.fromInts(18, 18, 18, 255),
  info: RGBA.fromInts(51, 153, 255, 255),
  success: RGBA.fromInts(0, 204, 102, 255),
  warning: RGBA.fromInts(255, 193, 7, 255),
  error: RGBA.fromInts(255, 0, 0, 255),
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const started = Date.now()
  while (Date.now() - started < 2_000) {
    if (predicate()) return
    await Bun.sleep(10)
  }
  throw new Error("condition was not met")
}

function pressKey(captured: UpdateCapture, bind: string): boolean {
  const active = captured.layers
    .map((factory) => factory())
    .filter((layer) => layer.enabled !== false)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
  for (const layer of active) {
    const cmd = layer.commands?.find((c) => c.bind === bind)
    if (cmd !== undefined) {
      void cmd.run()
      return true
    }
  }
  return false
}

async function mountUpdateContext() {
  const [content, setContent] = createSignal<(() => JSX.Element) | undefined>(undefined)
  const captured: UpdateCapture = {
    layers: [],
    toasts: [],
    shows: 0,
    clears: 0,
  }
  const app = await testRender(
    () => (
      <box width="100%" height="100%">
        <Show when={content()} keyed>
          {(factory) => factory()}
        </Show>
      </box>
    ),
    { width: 80, height: 24 },
  )
  const context = {
    renderer: {
      width: 80,
      height: 24,
    },
    theme: {
      background: {
        base: COLORS.bg,
        raised: { high: COLORS.raised },
      },
      text: {
        base: COLORS.base,
        muted: COLORS.muted,
        formfield: { base: COLORS.base },
        feedback: {
          info: { base: COLORS.info },
          success: { base: COLORS.success },
          warning: { base: COLORS.warning },
          error: { base: COLORS.error },
        },
      },
    },
    ui: {
      dialog: {
        show: (factory: () => JSX.Element) => {
          captured.shows += 1
          setContent(() => factory)
        },
        set: () => undefined,
        clear: () => {
          captured.clears += 1
          setContent(undefined)
        },
      },
      toast: {
        show: (call: ToastCall) => {
          captured.toasts.push(call)
        },
      },
    },
    keymap: {
      layer: (factory: () => KeymapLayerDef) => {
        captured.layers.push(factory)
      },
    },
  } as unknown as Context

  const waitForFrame = async (predicate: (frame: string) => boolean): Promise<string> => {
    const started = Date.now()
    while (Date.now() - started < 2_000) {
      await app.renderOnce()
      const text = app.captureCharFrame()
      if (predicate(text)) return text
      await Bun.sleep(10)
    }
    throw new Error(`frame condition was not met; last frame:\n${app.captureCharFrame()}`)
  }

  return { app, context, captured, waitForFrame }
}

function setupContext(lang: "zh" | "en"): {
  readonly context: Context
  readonly captured: UpdateCapture
} {
  const captured: UpdateCapture = {
    layers: [],
    toasts: [],
    shows: 0,
    clears: 0,
  }
  const initial: Settings = { ...DEFAULT_SETTINGS, lang }
  const context = {
    theme: {
      text: {
        base: COLORS.warning,
        muted: COLORS.error,
        feedback: {
          warning: { base: COLORS.warning },
          error: { base: COLORS.error },
        },
      },
    },
    client: {
      rpc: () => ({
        settingsGet: () => Promise.resolve(initial),
        settingsSet: (next: Settings) => Promise.resolve(next),
        providersGet: () => Promise.resolve({ ok: true, providers: [] }),
        panelGet: () =>
          Promise.resolve({
            goal: null,
            loops: [],
            jobs: [],
            stats: { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, subagents: 0, lastTool: null, tools: [] },
            subagents: [],
          }),
        events: { on: () => () => undefined },
      }),
    },
    ui: {
      dialog: {
        show: () => {
          captured.shows += 1
        },
        set: () => undefined,
        clear: () => {
          captured.clears += 1
        },
      },
      toast: {
        show: (call: ToastCall) => {
          captured.toasts.push(call)
        },
      },
      slot: () => () => undefined,
    },
    keymap: {
      layer: (factory: () => KeymapLayerDef) => {
        captured.layers.push(factory)
      },
    },
    data: {
      listen: () => () => undefined,
      session: { get: () => undefined },
    },
  } as unknown as Context
  return { context, captured }
}

function depsFor(
  check: UpdateCheckResult | (() => Promise<UpdateCheckResult>),
  run: UpdateDeps["run"] = () => Promise.resolve({ ok: true, command: updateCommandLine() }),
): UpdateDeps {
  return {
    check: typeof check === "function" ? check : () => Promise.resolve(check),
    run,
  }
}

const NEW_VERSION: UpdateCheckResult = {
  kind: "update-available",
  currentVersion: PLUGIN_VERSION,
  latestVersion: "9.9.9",
}

const UP_TO_DATE: UpdateCheckResult = {
  kind: "up-to-date",
  currentVersion: PLUGIN_VERSION,
  latestVersion: PLUGIN_VERSION,
}

describe("更新入口", () => {
  test("执行设置命令通过 dialog.show 打开单窗双栏设置面板", async () => {
    const { context, captured } = setupContext("en")
    const cleanup = await plugin.setup(context)

    captured.layers[0]?.().commands?.[0]?.run()
    await waitFor(() => captured.shows >= 1)

    expect(captured.shows).toBe(1)
    await cleanup?.()
  })

  test("新版确认框使用统一弹窗显示版本，取消后通过 onResult 保留新版本状态", async () => {
    const text = resolveMessages("zh")
    const { app, context, captured, waitForFrame } = await mountUpdateContext()
    try {
      const results: UpdateCheckResult[] = []
      const pending = createUpdateMenu(context, () => resolveMessages("zh"), {
        deps: depsFor(NEW_VERSION),
        onResult: (result) => {
          results.push(result)
        },
      })()

      const frame = await waitForFrame((rendered) =>
        rendered.includes(text.update.confirm(PLUGIN_VERSION, "9.9.9")),
      )
      expect(frame).toContain("esc")
      expect(pressKey(captured, "escape")).toBe(true)
      await expect(pending).resolves.toBe(false)
      expect(results).toEqual([NEW_VERSION])
    } finally {
      app.renderer.destroy()
    }
  })

  test("确认后原地显示统一进度框，成功时关闭进度框并发成功 toast", async () => {
    const text = resolveMessages("en")
    let report: UpdateProgress | undefined
    let finish: ((result: UpdateStartResult) => void) | undefined
    let started: (() => void) | undefined
    const runStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    const { app, context, captured, waitForFrame } = await mountUpdateContext()
    try {
      const deps = depsFor(
        NEW_VERSION,
        (onProgress) =>
          new Promise((resolve) => {
            report = onProgress
            finish = resolve
            started?.()
          }),
      )

      const running = createUpdateMenu(context, () => resolveMessages("en"), { deps })()
      await waitForFrame((rendered) => rendered.includes(text.update.updateNow))
      expect(pressKey(captured, "left")).toBe(true)
      expect(pressKey(captured, "enter")).toBe(true)
      await runStarted

      await waitForFrame((rendered) => rendered.includes(text.update.running))
      report?.("Downloading my-opencode-toolkit")
      await waitForFrame((rendered) => rendered.includes("Downloading my-opencode-toolkit"))

      finish?.({ ok: true, command: updateCommandLine() })
      await running

      expect(captured.toasts[0]).toMatchObject({
        title: text.update.title,
        message: text.update.succeeded,
        variant: "success",
      })
      expect(captured.clears).toBeGreaterThanOrEqual(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("更新失败时以 error toast 给出可执行命令", async () => {
    const text = resolveMessages("en")
    const { app, context, captured, waitForFrame } = await mountUpdateContext()
    try {
      const deps = depsFor(NEW_VERSION, async (onProgress) => {
        onProgress("npm exited with code 1")
        return { ok: false, command: updateCommandLine() }
      })

      const running = createUpdateMenu(context, () => resolveMessages("en"), { deps })()
      await waitForFrame((rendered) => rendered.includes(text.update.updateNow))
      expect(pressKey(captured, "left")).toBe(true)
      expect(pressKey(captured, "enter")).toBe(true)
      await running

      expect(captured.toasts[0]).toMatchObject({
        title: text.update.title,
        message: `${text.update.runFailed} ${updateCommandLine()}`,
        variant: "error",
      })
    } finally {
      app.renderer.destroy()
    }
  })

  test("已是最新版本时弹出统一提示框，不运行更新", async () => {
    const text = resolveMessages("zh")
    let starts = 0
    const { app, context, captured, waitForFrame } = await mountUpdateContext()
    try {
      const deps = depsFor(UP_TO_DATE, () => {
        starts += 1
        return Promise.resolve({ ok: true, command: updateCommandLine() })
      })

      const pending = createUpdateMenu(context, () => resolveMessages("zh"), { deps })()
      const frame = await waitForFrame((rendered) => rendered.includes(text.update.upToDate))
      expect(frame).toContain("esc")
      expect(pressKey(captured, "enter")).toBe(true)
      await expect(pending).resolves.toBe(false)
      expect(starts).toBe(0)
    } finally {
      app.renderer.destroy()
    }
  })

  test("检查函数 reject 时兜底为统一失败提示框", async () => {
    const text = resolveMessages("en")
    const { app, context, captured, waitForFrame } = await mountUpdateContext()
    try {
      const deps = depsFor(() => Promise.reject(new Error("offline")))
      const pending = createUpdateMenu(context, () => resolveMessages("en"), { deps })()
      await waitForFrame((rendered) => rendered.includes(text.update.failed))
      expect(pressKey(captured, "escape")).toBe(true)
      await expect(pending).resolves.toBe(false)
    } finally {
      app.renderer.destroy()
    }
  })
})
