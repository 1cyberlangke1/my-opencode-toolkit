import { describe, expect, test } from "bun:test"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import {
  buildSubagentModelPickerItems,
  toggleSelectedModel,
} from "../src/tui/settings/subagent-models-dialog.tsx"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"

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
    expect(toggle?.kind).toBe("toggle")
    expect(modelsRow0?.kind).toBe("action")
    if (toggle?.kind === "toggle") {
      expect(toggle.value).toBe(false)
      await toggle.onToggle()
    }
    expect(current.subagentModelGuard.enabled).toBe(true)

    current = {
      ...current,
      subagentModelGuard: { enabled: true, allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"] },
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
