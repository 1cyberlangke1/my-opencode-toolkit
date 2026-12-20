import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import {
  buildSubagentModelPickerItems,
  showSubagentModelsDialog,
  toggleSelectedModel,
} from "../src/tui/settings/subagent-models-dialog.tsx"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"
import { displayWidth } from "../src/tui/settings/ui-kit.tsx"

type LayerSpec = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

function cellColumn(line: string, index: number): number {
  let width = 0
  for (const char of Array.from(line.slice(0, index))) {
    width += displayWidth(char)
  }
  return width
}

function findPosition(frame: string, needle: string): { readonly col: number; readonly row: number } {
  const lines = frame.split("\n")
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row] ?? ""
    const idx = line.indexOf(needle)
    if (idx >= 0) return { col: cellColumn(line, idx), row }
  }
  throw new Error(`Needle not found in frame: ${needle}\n${frame}`)
}

async function createDialogHarness() {
  const layers: (() => LayerSpec)[] = []
  let clears = 0
  const [content, setContent] = createSignal<(() => JSX.Element) | undefined>(undefined)

  const context = {
    renderer: { width: 88, height: 24 },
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
        return () => {}
      },
    },
    ui: {
      dialog: {
        show: (render: () => JSX.Element) => setContent(() => render),
        set: () => {},
        clear: () => {
          clears += 1
          setContent(undefined)
        },
      },
    },
  } as unknown as Context

  const app = await testRender(
    () => (
      <box width="100%" height="100%">
        <Show when={content()}>{(render) => render()()}</Show>
      </box>
    ),
    { width: 88, height: 24 },
  )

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

  return { app, context, press, getClears: () => clears }
}

describe("subagent-models-dialog helpers & settings tab wiring", () => {
  test("merges live models with unavailable saved entries without duplicates", () => {
    const items = buildSubagentModelPickerItems(
      [
        { providerID: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
        { providerID: "google", id: "gemini-2.5-flash", name: "gemini-2.5-flash" },
      ],
      ["OpenAI/GPT-5.4-Mini", "legacy/old-model"],
      "当前不可用",
    )
    expect(items).toEqual([
      { ref: "openai/gpt-5.4-mini", detail: "GPT-5.4 Mini" },
      { ref: "google/gemini-2.5-flash", detail: "" },
      { ref: "legacy/old-model", detail: "当前不可用", unavailable: true },
    ])
  })

  test("toggles selected models case-insensitively", () => {
    const added = toggleSelectedModel([], "openai/gpt-5.4-mini")
    expect(added).toEqual(["openai/gpt-5.4-mini"])
    const removed = toggleSelectedModel(added, "OpenAI/GPT-5.4-Mini")
    expect(removed).toEqual([])
  })

  test("features tab exposes subagentModelGuard toggle (default OFF) and picker row", async () => {
    let current: Settings = DEFAULT_SETTINGS
    let manageCalls = 0
    const copy = resolveMessages("zh")
    const build = () =>
      buildSettingsTabs({
        settings: current,
        copy,
        providers: [],
        update: async (next) => {
          current = next
        },
        onOpenEditorNow: () => undefined,
        onManageSubagentModels: () => {
          manageCalls += 1
        },
        onAddRule: () => undefined,
        onEditRule: () => undefined,
        onRestoreAttribution: () => undefined,
        onAddProvider: () => undefined,
        onEditProvider: () => undefined,
      })

    const rows0 = build().flatMap((tab) => tab.rows)
    const toggle = rows0.find((row) => row.id === "subagentModelGuard.enabled")
    const modelsRow0 = rows0.find((row) => row.id === "subagentModelGuard.allowedModels")
    const pruneRow0 = rows0.find((row) => row.id === "subagentModelGuard.pruneUnavailableModels")
    expect(toggle?.kind).toBe("toggle")
    expect(modelsRow0?.kind).toBe("action")
    expect(pruneRow0?.kind).toBe("toggle")
    if (pruneRow0?.kind === "toggle") {
      expect(pruneRow0.value).toBe(true)
    }
    if (toggle?.kind === "toggle") {
      expect(toggle.value).toBe(false)
      await toggle.onToggle()
    }
    expect(current.subagentModelGuard.enabled).toBe(true)

    current = {
      ...current,
      subagentModelGuard: {
        enabled: true,
        allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
        pruneUnavailableModels: true,
      },
    }
    const modelsRow1 = build()
      .flatMap((tab) => tab.rows)
      .find((row) => row.id === "subagentModelGuard.allowedModels")
    expect(modelsRow1?.kind).toBe("action")
    if (modelsRow1?.kind === "action") {
      expect(modelsRow1.dimmed).toBe(false)
      expect(modelsRow1.detail).toBe("已选 2 个")
      await modelsRow1.onRun()
      expect(manageCalls).toBe(1)
    }
  })
})

describe("showSubagentModelsDialog OpenTUI E2E", () => {
  test("supports keyboard toggle, mouse toggle, clear button, and Ctrl+S save", async () => {
    const h = await createDialogHarness()
    try {
      const copy = resolveMessages("zh")
      const promise = showSubagentModelsDialog(h.context, {
        copy,
        availableModels: [
          { providerID: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
          { providerID: "google", id: "gemini-2.5-flash", name: "Gemini Flash" },
        ],
        selected: ["legacy/offline-model"],
      })

      await h.app.renderOnce()
      const frame0 = h.app.captureCharFrame()
      expect(frame0).toContain("选择允许的子代理模型")
      expect(frame0).toContain("[○] openai/gpt-5.4-mini")
      expect(frame0).toContain("[●] legacy/offline-model")
      expect(frame0).toContain("[ 保存 (1) ]")

      // 键盘 Enter 勾选第一项 openai/gpt-5.4-mini
      expect(h.press("enter")).toBe(true)
      await h.app.renderOnce()
      const frame1 = h.app.captureCharFrame()
      expect(frame1).toContain("[●] openai/gpt-5.4-mini")
      expect(frame1).toContain("[ 保存 (2) ]")

      // 鼠标单击勾选第二项 google/gemini-2.5-flash
      const flashPos = findPosition(frame1, "google/gemini-2.5-flash")
      await h.app.mockMouse.click(flashPos.col, flashPos.row)
      await h.app.renderOnce()
      const frame2 = h.app.captureCharFrame()
      expect(frame2).toContain("[●] google/gemini-2.5-flash")
      expect(frame2).toContain("[ 保存 (3) ]")

      // 点击「清空」再重新用键盘选回第一项
      const clearPos = findPosition(frame2, "[ 清空 ]")
      await h.app.mockMouse.click(clearPos.col + 2, clearPos.row)
      await h.app.renderOnce()
      expect(h.app.captureCharFrame()).toContain("[ 保存 (0) ]")

      expect(h.press("up")).toBe(true)
      expect(h.press("enter")).toBe(true)
      await h.app.renderOnce()
      expect(h.app.captureCharFrame()).toContain("[ 保存 (1) ]")

      // Ctrl+S 保存并返回选中列表
      expect(h.press("ctrl+s")).toBe(true)
      const result = await promise
      expect(result).toEqual(["openai/gpt-5.4-mini"])
    } finally {
      h.app.renderer.destroy()
    }
  })

  test("Esc cancels without returning changes and clears dialog", async () => {
    const h = await createDialogHarness()
    try {
      const promise = showSubagentModelsDialog(h.context, {
        copy: resolveMessages("en"),
        availableModels: [{ providerID: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini" }],
        selected: [],
      })

      await h.app.renderOnce()
      expect(h.press("enter")).toBe(true)
      await h.app.renderOnce()
      expect(h.app.captureCharFrame()).toContain("[ Save (1) ]")

      expect(h.press("escape")).toBe(true)
      const result = await promise
      expect(result).toBeUndefined()
      expect(h.getClears()).toBeGreaterThanOrEqual(1)
    } finally {
      h.app.renderer.destroy()
    }
  })
})
