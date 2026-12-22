import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { ContextStats } from "../src/tui/context-stats.tsx"
import { resolveDialogWidth, runUnifiedDialog } from "../src/tui/settings/dialog-shell.tsx"
import { showUnifiedSelect } from "../src/tui/settings/sub-dialogs.tsx"
import { showSubagentModelsDialog } from "../src/tui/settings/subagent-models-dialog.tsx"
import { Sidebar } from "../src/tui/sidebar.tsx"
import { SettingsPanel } from "../src/tui/settings/ui-kit.tsx"
import { fakeTheme } from "./helpers.ts"

type LayerSpec = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

async function createHarness(width = 96, height = 24) {
  const layers: (() => LayerSpec)[] = []
  const dialogSets: Record<string, unknown>[] = []
  let clears = 0
  const [content, setContent] = createSignal<(() => JSX.Element) | undefined>(undefined)

  const context = {
    renderer: { width, height },
    theme: {
      ...fakeTheme(),
      text: {
        ...fakeTheme().text,
        formfield: { base: "#ffffff" },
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
        set: (opts: Record<string, unknown>) => {
          dialogSets.push(opts)
        },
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
    { width: Number.isFinite(width) && width > 0 ? width : 80, height: Number.isFinite(height) && height > 0 ? height : 24 },
  )

  return {
    context,
    app,
    dialogSets,
    getClears: () => clears,
    press(bind: string) {
      const active = layers
        .map((f) => f())
        .filter((l) => l.enabled !== false)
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

describe("Round 18 TUI regressions (my-opencode-toolkit)", () => {
  test("Screenshot bug: showSubagentModelsDialog requests large dialog size and truncates long rows with ellipsis on narrow width", async () => {
    const h = await createHarness(56, 24)
    try {
      const p = showSubagentModelsDialog(h.context, {
        title: "子代理模型白名单",
        selected: ["opencode-go/iceman-contributor-free"],
        availableModels: [
          {
            providerID: "opencode-go",
            id: "iceman-contributor-free",
            name: "Iceman Contributor Free Very Long Display Name",
          },
          {
            providerID: "commandcode",
            id: "claude-haiku-4-5-20251001",
            name: "Claude Haiku",
            variants: ["low", "high"],
          },
        ],
        copy: resolveMessages("zh"),
      })
      await h.app.renderOnce()
      const frame = h.app.captureCharFrame()
      // Must request size: "large" instead of "medium"
      expect(h.dialogSets.some((s) => s["size"] === "large")).toBe(true)
      // On 56-col width, long model ID / detail must truncate with ellipsis rather than hard-clipping
      expect(frame).toContain("…")
      expect(frame).not.toContain("Iceman Contri\n")

      h.press("escape")
      await new Promise((r) => setTimeout(r, 20))
      await p
    } finally {
      h.app.renderer.destroy()
    }
  })

  test("Screenshot bug: runUnifiedDialog medium size caps width to <= 58 cols on wide terminal", async () => {
    const h = await createHarness(120, 30)
    try {
      let seenWidth = 0
      const p = runUnifiedDialog<undefined>(
        h.context,
        () => true,
        ({ finish, width }) => {
          seenWidth = width()
          setTimeout(() => finish(undefined), 0)
          return <text>ok</text>
        },
      )
      await h.app.renderOnce()
      await p
      expect(seenWidth).toBeLessThanOrEqual(58)
      expect(resolveDialogWidth(h.context)).toBe(84)
    } finally {
      h.app.renderer.destroy()
    }
  })

  test("TK-R18-E-1: SettingsView clears pending Esc close timer on unmount", async () => {
    const layers: (() => LayerSpec)[] = []
    let clears = 0
    const [mounted, setMounted] = createSignal(true)
    const context = {
      renderer: { width: 96, height: 24 },
      theme: {
        ...fakeTheme(),
        text: { ...fakeTheme().text, formfield: { base: "#ffffff" } },
        background: { base: "#111111", raised: { high: "#222222" } },
      },
      keymap: {
        layer: (factory: () => LayerSpec) => {
          layers.push(factory)
          return () => {}
        },
      },
      ui: {
        dialog: {
          clear: () => {
            clears += 1
          },
        },
      },
    } as unknown as Context

    const app = await testRender(
      () => (
        <Show when={mounted()}>
          <SettingsPanel
            context={context}
            title="Settings"
            tabs={() => [{ id: "t1", label: "Tab", rows: [] }]}
          />
        </Show>
      ),
      { width: 96, height: 24 },
    )
    try {
      await app.renderOnce()
      // Trigger escape (schedules setTimeout(..., 0)) then immediately unmount
      for (const f of layers) {
        const cmd = f().commands?.find((c) => c.bind === "escape")
        if (cmd !== undefined) cmd.run()
      }
      setMounted(false)
      await app.renderOnce()
      await new Promise((r) => setTimeout(r, 20))
      expect(clears).toBe(0)
    } finally {
      app.renderer.destroy()
    }
  })

  test("TK-R18-E-4: showUnifiedSelect handles NaN renderer.height without NaN layout", async () => {
    const h = await createHarness(80, Number.NaN)
    try {
      const p = showUnifiedSelect(h.context, {
        title: "Pick",
        options: [{ title: "Alpha", value: "a" }],
      })
      await h.app.renderOnce()
      expect(h.app.captureCharFrame()).toContain("Alpha")
      h.press("escape")
      await new Promise((r) => setTimeout(r, 20))
      await p
    } finally {
      h.app.renderer.destroy()
    }
  })

  test("TK-R18-E-5 & E-9: ContextStats and Sidebar guard NaN hitRate and prototype subagent id", async () => {
    const ctx = {
      renderer: { width: 60, height: 24 },
      theme: {
        ...fakeTheme(),
        background: { base: "#111111", raised: { high: "#222222" } },
      },
      event: { on: () => () => {} },
      client: { rpc: () => ({}) },
    } as unknown as Context

    const app = await testRender(
      () => (
        <ContextStats
          context={ctx}
          sessionID="s1"
          settings={() => DEFAULT_SETTINGS}
          copy={() => resolveMessages("en")}
          readPanel={() =>
            Promise.resolve({
              stats: {
                steps: 1,
                input: 100,
                output: 50,
                cached: 10,
                hitRate: Number.NaN,
                tools: [],
                lastTool: null,
              },
              jobs: [],
              subagents: [],
            })
          }
        />
      ),
      { width: 60, height: 10 },
    )
    try {
      await new Promise((r) => setTimeout(r, 20))
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).not.toContain("NaN")
    } finally {
      app.renderer.destroy()
    }

    // Sidebar with subagent id = "toString" should not crash or mistake Object.prototype.toString for detail
    const sbPanel = {
      stats: { steps: 1, input: 10, output: 5, cached: 0, hitRate: 0, tools: [], lastTool: null },
      jobs: [],
      loops: [],
      subagents: [{ id: "toString", title: "ProtoSub", updatedAt: Date.now(), input: 1, output: 1, cached: 0 }],
    }
    const sbCtx = {
      ...ctx,
      client: {
        rpc: () => ({
          panelGet: () => Promise.resolve(sbPanel),
          subagentGet: () => Promise.resolve({ steps: 1, input: 1, output: 1, cached: 0, hitRate: 0, tools: [] }),
          events: { on: () => () => {} },
        }),
      },
      data: { listen: () => () => {} },
    } as never
    const sb = await testRender(
      () => (
        <Sidebar
          context={sbCtx}
          sessionID="s1"
          settings={() => ({
            ...DEFAULT_SETTINGS,
            sidebar: { ...DEFAULT_SETTINGS.sidebar, showSubagents: true },
          })}
          copy={() => resolveMessages("en")}
          section="subagents"
        />
      ),
      { width: 60, height: 20 },
    )
    try {
      await new Promise((r) => setTimeout(r, 20))
      await sb.renderOnce()
      expect(sb.captureCharFrame()).toContain("ProtoSub")
    } finally {
      sb.renderer.destroy()
    }
  })
})
