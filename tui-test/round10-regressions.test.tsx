import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import plugin from "../src/tui/main.tsx"
import { showSubagentModelsDialog } from "../src/tui/settings/subagent-models-dialog.tsx"
import { displayWidth } from "../src/tui/settings/ui-kit.tsx"

type LayerSpec = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly {
    readonly id?: string
    readonly bind?: string
    readonly slash?: { readonly name: string }
    readonly run: () => void
  }[]
}

async function createDialogHarness(height = 24) {
  const layers: (() => LayerSpec)[] = []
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
        clear: () => setContent(undefined),
      },
      toast: { show: () => {} },
    },
  } as unknown as Context

  const rendered = await testRender(
    () => (
      <box width="100%" height="100%">
        <Show when={content()} keyed>
          {(render) => render()}
        </Show>
      </box>
    ),
    { width: 96, height },
  )

  return {
    context,
    rendered,
    runBind(bind: string) {
      const active = layers
        .map((factory) => factory())
        .filter((layer) => layer.enabled !== false)
        .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
      for (const layer of active) {
        const cmd = layer.commands?.find((c) => c.bind === bind)
        if (cmd !== undefined) {
          cmd.run()
          return true
        }
      }
      return false
    },
  }
}

describe("Round 10 TUI regressions", () => {
  test("#5 P2 subagent-models-dialog counts and prunes whitespace-padded unavailable entries", async () => {
    const harness = await createDialogHarness(24)
    const copy = resolveMessages("zh")
    const resultPromise = showSubagentModelsDialog(harness.context, {
      copy,
      availableModels: [{ providerID: "openai", id: "gpt-5.4", name: "GPT-5.4" }],
      selected: ["  old/deleted-model  ", "openai/gpt-5.4"],
    })

    await harness.rendered.renderOnce()
    const frameBefore = harness.rendered.captureCharFrame()
    expect(frameBefore).toContain("清理不可用 (1)")

    const lines = frameBefore.split("\n")
    let clickPos: { col: number; row: number } | undefined
    for (let row = 0; row < lines.length; row += 1) {
      const line = lines[row] ?? ""
      const idx = line.indexOf("清理不可用 (1)")
      if (idx >= 0) {
        let col = 0
        for (const ch of Array.from(line.slice(0, idx))) col += displayWidth(ch)
        clickPos = { col: col + 1, row }
        break
      }
    }
    expect(clickPos).toBeDefined()
    if (clickPos !== undefined) {
      await harness.rendered.mockMouse.click(clickPos.col, clickPos.row)
    }
    await harness.rendered.renderOnce()
    expect(harness.runBind("ctrl+s")).toBe(true)

    const result = await resultPromise
    expect(result).toEqual(["openai/gpt-5.4"])
    harness.rendered.renderer.destroy()
  })

  test("#13 P2 tui/main.tsx resolves effective zh locale for Rules dialog when settings.lang is auto", async () => {
    const originalDateTimeFormat = Intl.DateTimeFormat
    ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = function () {
      return { resolvedOptions: () => ({ locale: "zh-CN" }) } as Intl.DateTimeFormat
    } as unknown as typeof Intl.DateTimeFormat

    const layers: (() => LayerSpec)[] = []
    const [content, setContent] = createSignal<(() => JSX.Element) | undefined>(undefined)

    try {
      const settings: Settings = { ...DEFAULT_SETTINGS, lang: "auto" }
      const context = {
        renderer: { width: 100, height: 30 },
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
          border: {
            base: "#444444",
            focused: "#66aaff",
          },
        },
        client: {
          rpc: () => ({
            settingsGet: () => Promise.resolve(settings),
            settingsSet: (next: Settings) => Promise.resolve(next),
            providersGet: () => Promise.resolve({ ok: true, providers: [] }),
            panelGet: () =>
              Promise.resolve({
                loops: [],
                jobs: [],
                stats: { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, subagents: 0, lastTool: null, tools: [] },
                subagents: [],
              }),
            rulesList: () =>
              Promise.resolve({
                entries: [
                  {
                    id: "/home/user/.config/opencode/AGENTS.md",
                    scope: "global",
                    status: "missing",
                    path: "/home/user/.config/opencode/AGENTS.md",
                    displayPath: "~/.config/opencode/AGENTS.md",
                    content: "",
                    lines: 1,
                    bytes: 6,
                    estimatedTokens: 3,
                    exists: false,
                    truncated: false,
                    updatedAt: 1_700_000_000_000,
                  },
                ],
                totalActive: 1,
                totalLazy: 0,
                totalBytes: 6,
                totalEstimatedTokens: 3,
                projectRoot: "/work",
              }),
            events: {
              on: () => () => undefined,
            },
          }),
        },
        ui: {
          dialog: {
            show: (render: () => JSX.Element) => setContent(() => render),
            set: () => {},
            clear: () => setContent(undefined),
          },
          toast: { show: () => {} },
          slot: (claim: { readonly append?: string; readonly render?: () => JSX.Element }) => {
            if (claim.append === "app" && claim.render !== undefined) {
              setContent(() => claim.render)
              return () => setContent(undefined)
            }
            return () => undefined
          },
        },
        keymap: {
          layer: (factory: () => LayerSpec) => {
            layers.push(factory)
            return () => {}
          },
        },
        data: {
          listen: () => () => undefined,
          session: { get: () => undefined },
        },
      } as unknown as Context

      const rendered = await testRender(
        () => (
          <box width="100%" height="100%">
            <Show when={content()} keyed>
              {(render) => render()}
            </Show>
          </box>
        ),
        { width: 100, height: 30 },
      )

      const cleanup = await plugin.setup(context)
      let rulesCmd: { readonly run: () => void } | undefined
      for (const layerFn of layers) {
        const found = layerFn().commands?.find((c) => c.id === "my-opencode-toolkit.rules")
        if (found !== undefined) {
          rulesCmd = found
          break
        }
      }
      expect(rulesCmd).toBeDefined()
      rulesCmd?.run()

      await new Promise((r) => setTimeout(r, 40))
      await rendered.renderOnce()
      // Press "e" (edit/create missing rule) to trigger defaultRuleTemplate(scope, locale())
      let editRan = false
      for (const layerFn of [...layers].reverse()) {
        const layer = layerFn()
        if (layer.enabled === false) continue
        const cmd = layer.commands?.find((c) => c.bind === "e")
        if (cmd !== undefined) {
          cmd.run()
          editRan = true
          break
        }
      }
      expect(editRan).toBe(true)
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      // Chinese defaultRuleTemplate starts with "# 全局规则", English starts with "# Global Rules"
      expect(frame).toContain("# 全局 AGENTS 规则")
      expect(frame).not.toContain("# Global AGENTS Instructions")

      await cleanup?.()
      rendered.renderer.destroy()
    } finally {
      ;(Intl as unknown as { DateTimeFormat: typeof Intl.DateTimeFormat }).DateTimeFormat = originalDateTimeFormat
    }
  })
})
