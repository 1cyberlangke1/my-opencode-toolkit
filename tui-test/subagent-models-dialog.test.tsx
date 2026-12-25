import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import {
  buildSubagentModelPickerItems,
  clampViewportOffset,
  getModelSelectionState,
  invertFilteredModels,
  showSubagentModelsDialog,
  toggleFilteredModels,
  toggleModelVariant,
  toggleSelectedModel,
} from "../src/tui/settings/subagent-models-dialog.tsx"
import { pruneUnavailableSelectedModels } from "../src/tui/settings/subagent-models-helpers.ts"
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

async function createDialogHarness(height = 24) {
  const layers: (() => LayerSpec)[] = []
  let clears = 0
  const [content, setContent] = createSignal<(() => JSX.Element) | undefined>(undefined)

  const context = {
    renderer: { width: 96, height },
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
    { width: 96, height },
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
  test("merges live models with unavailable saved entries, pinning selected models first", () => {
    const items = buildSubagentModelPickerItems(
      [
        { providerID: "google", id: "gemini-2.5-flash", name: "gemini-2.5-flash" },
        { providerID: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
      ],
      ["OpenAI/GPT-5.4-Mini", "legacy/old-model"],
      "当前不可用",
    )
    expect(items).toEqual([
      { ref: "openai/gpt-5.4-mini", detail: "GPT-5.4 Mini" },
      { ref: "legacy/old-model", detail: "当前不可用", unavailable: true },
      { ref: "google/gemini-2.5-flash", detail: "" },
    ])
  })

  test("prunes unavailable saved models while keeping available variants and skipping empty lists", () => {
    const models = [
      { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4" },
      { providerID: "google", id: "gemini-2.5-flash", name: "Gemini Flash" },
    ]
    const result = pruneUnavailableSelectedModels(
      ["openai/gpt-5.4#high", "OpenAI/GPT-5.4-Mini", "legacy/old-model", "  "],
      models,
    )
    expect(result).toEqual({
      effective: ["openai/gpt-5.4#high"],
      pruned: ["OpenAI/GPT-5.4-Mini", "legacy/old-model", "  "],
    })
    // 可用模型列表为空时原样返回，避免提供商未就绪时误删整个白名单
    expect(pruneUnavailableSelectedModels(["legacy/old-model"], [])).toEqual({
      effective: ["legacy/old-model"],
      pruned: [],
    })
  })

  test("toggles individual and filtered model selections case-insensitively", () => {
    const added = toggleSelectedModel([], "openai/gpt-5.4-mini")
    expect(added).toEqual(["openai/gpt-5.4-mini"])
    const removed = toggleSelectedModel(added, "OpenAI/GPT-5.4-Mini")
    expect(removed).toEqual([])

    const batchAdded = toggleFilteredModels(["anthropic/claude-haiku-4-5"], ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"])
    expect(batchAdded).toEqual(["anthropic/claude-haiku-4-5", "openai/gpt-5.4-mini", "google/gemini-2.5-flash"])
    const batchRemoved = toggleFilteredModels(batchAdded, ["OPENAI/GPT-5.4-MINI", "google/gemini-2.5-flash"])
    expect(batchRemoved).toEqual(["anthropic/claude-haiku-4-5"])
  })


  test("handles reasoning effort variants: default-all normalization, partial toggle, and invert", () => {
    const variants = ["low", "medium", "high"] as const
    const items = buildSubagentModelPickerItems(
      [
        { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants },
        { providerID: "google", id: "gemini-2.5-flash", name: "Gemini Flash" },
      ],
      ["openai/gpt-5.4#high", "legacy/old#low"],
      "当前不可用",
    )
    // openai/gpt-5.4#high 被认领到 openai/gpt-5.4，不产生重复 unavailable 条目；离线变体仍标记 unavailable
    expect(items).toEqual([
      { ref: "openai/gpt-5.4", detail: "GPT-5.4", variants: ["low", "medium", "high"] },
      { ref: "legacy/old#low", detail: "当前不可用", unavailable: true },
      { ref: "google/gemini-2.5-flash", detail: "Gemini Flash" },
    ])

    // 勾选带思考强度的模型默认全选（规范保存为无 #variant 的基础模型）
    const allSelected = toggleSelectedModel([], "openai/gpt-5.4", variants)
    expect(allSelected).toEqual(["openai/gpt-5.4"])
    expect(getModelSelectionState(allSelected, "openai/gpt-5.4", variants)).toEqual({
      status: "all",
      selectedVariants: ["low", "medium", "high"],
    })

    // 取消其中一个思考强度时自动拆解为其余 #variant
    const partial = toggleModelVariant(allSelected, "openai/gpt-5.4", "low", variants)
    expect(partial).toEqual(["openai/gpt-5.4#medium", "openai/gpt-5.4#high"])
    expect(getModelSelectionState(partial, "openai/gpt-5.4", variants)).toEqual({
      status: "partial",
      selectedVariants: ["medium", "high"],
    })

    // 反选：部分选中的模型反选其思考强度（medium/high -> low），未选中的普通模型变为选中
    const inverted = invertFilteredModels(partial, [
      { ref: "openai/gpt-5.4", detail: "GPT-5.4", variants },
      { ref: "google/gemini-2.5-flash", detail: "" },
    ])
    expect(inverted).toEqual(["openai/gpt-5.4#low", "google/gemini-2.5-flash"])

    // 把剩余思考强度全部勾回时，自动归一化回基础模型
    const step1 = toggleModelVariant(partial, "openai/gpt-5.4", "low", variants)
    expect(step1).toEqual(["openai/gpt-5.4"])
  })

  test("clamps viewport offset to keep cursor visible", () => {
    expect(clampViewportOffset(0, 0, 50, 8)).toBe(0)
    expect(clampViewportOffset(9, 0, 50, 8)).toBe(2)
    expect(clampViewportOffset(1, 5, 50, 8)).toBe(1)
    expect(clampViewportOffset(49, 0, 50, 8)).toBe(42)
  })

  test("features tab exposes subagentModelGuard toggle (default OFF), picker row, and prune toggle (default ON)", async () => {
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
  test("supports pinned selection, Tab filter, Ctrl+A toggle all, prune unavailable button, and Ctrl+S save", async () => {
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
      // 初始已选的 offline 模型置顶，且显示一键清理不可用按钮
      expect(frame0).toContain("▸ [●] legacy/offline-model")
      expect(frame0).toContain("[ 清理不可用 (1) ]")
      expect(frame0).toContain("[ 保存 (1) ]")

      // Tab 切到「仅看已选」，只显示 legacy/offline-model
      expect(h.press("tab")).toBe(true)
      await h.app.renderOnce()
      const frameTab = h.app.captureCharFrame()
      expect(frameTab).toContain("[仅看已选]")
      expect(frameTab).toContain("legacy/offline-model")
      expect(frameTab).not.toContain("openai/gpt-5.4-mini")

      // 再按 Tab 切回「全部」
      expect(h.press("tab")).toBe(true)
      await h.app.renderOnce()
      expect(h.app.captureCharFrame()).toContain("[全部]")

      // Ctrl+A 全选当前筛选结果（3 项全选）
      expect(h.press("ctrl+a")).toBe(true)
      await h.app.renderOnce()
      const frameAll = h.app.captureCharFrame()
      expect(frameAll).toContain("[ 保存 (3) ]")

      // 点击「清理不可用 (1)」移除离线模型，保留 2 个在线模型
      const prunePos = findPosition(frameAll, "[ 清理不可用 (1) ]")
      await h.app.mockMouse.click(prunePos.col + 2, prunePos.row)
      await h.app.renderOnce()
      const framePruned = h.app.captureCharFrame()
      expect(framePruned).toContain("[ 保存 (2) ]")
      expect(framePruned).not.toContain("清理不可用")

      // Ctrl+S 保存并返回剩余 2 个在线模型
      expect(h.press("ctrl+s")).toBe(true)
      const result = await promise
      expect(result).toEqual(["openai/gpt-5.4-mini", "google/gemini-2.5-flash"])
    } finally {
      h.app.renderer.destroy()
    }
  })

  test("windowed viewport follows PageDown/PageUp across large model lists", async () => {
    const h = await createDialogHarness(18)
    try {
      const models = Array.from({ length: 40 }, (_, i) => ({
        providerID: "openrouter",
        id: `model-${String(i).padStart(2, "0")}`,
        name: `Model ${String(i)}`,
      }))
      const promise = showSubagentModelsDialog(h.context, {
        copy: resolveMessages("en"),
        availableModels: models,
        selected: [],
      })

      await h.app.renderOnce()
      const frame0 = h.app.captureCharFrame()
      expect(frame0).toContain("openrouter/model-00")
      expect(frame0).not.toContain("openrouter/model-39")

      // 连续 PageDown 翻页，视口自动跟随滚动并显示后续模型
      expect(h.press("pagedown")).toBe(true)
      expect(h.press("pagedown")).toBe(true)
      await h.app.renderOnce()
      const frameDown = h.app.captureCharFrame()
      expect(frameDown).not.toContain("openrouter/model-00")
      expect(frameDown).toContain("openrouter/model-06")

      expect(h.press("escape")).toBe(true)
      expect(await promise).toBeUndefined()
      expect(h.getClears()).toBeGreaterThanOrEqual(1)
    } finally {
      h.app.renderer.destroy()
    }
  })

  test("supports reasoning effort expansion, default-all toggle, partial variant narrowing, and invert/select-all buttons", async () => {
    const h = await createDialogHarness(26)
    try {
      const copy = resolveMessages("zh")
      const promise = showSubagentModelsDialog(h.context, {
        copy,
        availableModels: [
          {
            providerID: "openai",
            id: "gpt-5.4",
            name: "GPT-5.4",
            variants: ["low", "medium", "high"],
          },
          {
            providerID: "google",
            id: "gemini-2.5-flash",
            name: "Gemini Flash",
          },
        ],
        selected: [],
      })

      await h.app.renderOnce()
      const frame0 = h.app.captureCharFrame()
      expect(frame0).toContain("openai/gpt-5.4")
      expect(frame0).toContain("[▸ 思考:0/3]")
      expect(frame0).toContain("[全选]")
      expect(frame0).toContain("[反选]")

      // 勾选第一个带思考强度的模型：默认全选所有思考强度
      expect(h.press("enter")).toBe(true)
      await h.app.renderOnce()
      const frameChecked = h.app.captureCharFrame()
      expect(frameChecked).toContain("[●] openai/gpt-5.4")
      expect(frameChecked).toContain("[▸ 思考:全部(3)]")

      // 按右方向键展开思考强度子行，默认全部为 [●]
      expect(h.press("right")).toBe(true)
      await h.app.renderOnce()
      const frameExpanded = h.app.captureCharFrame()
      expect(frameExpanded).toContain("[▾ 思考:全部(3)]")
      expect(frameExpanded).toContain("├─ [●] #low")
      expect(frameExpanded).toContain("├─ [●] #medium")
      expect(frameExpanded).toContain("└─ [●] #high")

      // 下移到 #low 并按 Enter 取消勾选 -> 父模型变为部分选 [◐] 思考:2/3
      expect(h.press("down")).toBe(true)
      expect(h.press("enter")).toBe(true)
      await h.app.renderOnce()
      const framePartial = h.app.captureCharFrame()
      expect(framePartial).toContain("[◐] openai/gpt-5.4")
      expect(framePartial).toContain("[▾ 思考:2/3]")
      expect(framePartial).toContain("├─ [○] #low")

      // 在子行按左方向键收起并回到父模型行
      expect(h.press("left")).toBe(true)
      await h.app.renderOnce()
      const frameCollapsed = h.app.captureCharFrame()
      expect(frameCollapsed).toContain("[▸ 思考:2/3]")
      expect(frameCollapsed).not.toContain("#low")

      // 鼠标悬浮并点击 [反选] 按钮：gpt-5.4 从 medium/high 反选为 low，gemini-2.5-flash 从未选变为选中
      const invertPos = findPosition(frameCollapsed, "[反选]")
      await h.app.mockMouse.moveTo(invertPos.col + 1, invertPos.row)
      await h.app.renderOnce()
      await h.app.mockMouse.click(invertPos.col + 1, invertPos.row)
      await h.app.renderOnce()
      const frameInverted = h.app.captureCharFrame()
      expect(frameInverted).toContain("[▸ 思考:1/3]")
      expect(frameInverted).toContain("[●] google/gemini-2.5-flash")

      // 鼠标点击思考强度徽章仅展开，不误取消模型勾选
      const badgePos = findPosition(frameInverted, "[▸ 思考:1/3]")
      await h.app.mockMouse.click(badgePos.col + 2, badgePos.row)
      await h.app.renderOnce()
      const frameBadgeExpanded = h.app.captureCharFrame()
      expect(frameBadgeExpanded).toContain("├─ [●] #low")
      expect(frameBadgeExpanded).toContain("├─ [○] #medium")

      // Ctrl+S 保存验证结果
      expect(h.press("ctrl+s")).toBe(true)
      const result = await promise
      expect(result).toEqual(["openai/gpt-5.4#low", "google/gemini-2.5-flash"])
    } finally {
      h.app.renderer.destroy()
    }
  })
})
