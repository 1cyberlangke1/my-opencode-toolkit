import { testRender } from "@opentui/solid"
import type { Context } from "@opencode/plugin/tui/context"
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { resolveMessages } from "../src/i18n/index.ts"
import { openSessionMenu } from "../src/tui/session-menu.ts"
import { showUnifiedSelect } from "../src/tui/settings/sub-dialogs.tsx"

function makeFakeContext(width = 80, height = 24) {
  let shownFactory: (() => unknown) | undefined
  const ctx = {
    renderer: { width, height },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        accent: "#55aaff",
        formfield: { base: "#ffffff" },
        feedback: {
          success: { base: "#00ff00" },
          warning: { base: "#ffaa00" },
          error: { base: "#ff4444" },
          info: { base: "#55aaff" },
        },
      },
      background: { base: "#111111", raised: { base: "#222222", high: "#333333" } },
      border: { base: "#444444", active: "#55aaff" },
    },
    keymap: {
      layer: () => () => {},
    },
    ui: {
      dialog: {
        show: (factory: () => unknown) => {
          shownFactory = factory
        },
        set: () => {},
        clear: () => {},
      },
      toast: { show: () => {} },
    },
  } as unknown as Context
  return { ctx, getFactory: () => shownFactory }
}

describe("Round 19 TUI regressions (my-opencode-toolkit)", () => {
  test("TK-R19-C-1: provider-model-dialog rejects __proto__/constructor/prototype manual model IDs", () => {
    const src = readFileSync(join(process.cwd(), "..", "src", "tui", "provider-model-dialog.ts"), "utf8")
    expect(src).toMatch(/cleanID === "__proto__"/)
    expect(src).toMatch(/cleanID === "constructor"/)
    expect(src).toMatch(/cleanID === "prototype"/)
  })

  test("TK-R19-C-2: showUnifiedProgress caps dialog width to medium (58 cols) on wide terminals", () => {
    const src = readFileSync(join(process.cwd(), "..", "src", "tui", "settings", "sub-dialogs.tsx"), "utf8")
    const fnIdx = src.indexOf("export function showUnifiedProgress")
    expect(fnIdx).toBeGreaterThan(-1)
    const slice = src.slice(fnIdx)
    expect(slice).toMatch(/resolveDialogWidth\(context,\s*58\)/)
  })

  test("TK-R19-C-3: showUnifiedSelect truncates long title with ellipsis while preserving detail", async () => {
    const { ctx, getFactory } = makeFakeContext(60, 20)
    void showUnifiedSelect(ctx, {
      title: "Select Item",
      options: [
        {
          title: "VeryLongOptionTitleThatExceedsTheEntireDialogWidthByFar1234567890",
          value: "a",
          detail: "2m ago",
        },
      ],
    })
    const factory = getFactory()
    expect(factory).toBeDefined()
    const app = await testRender(() => factory!() as never, { width: 60, height: 20 })
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("…")
      expect(frame).toContain("2m ago")
    } finally {
      app.renderer.destroy()
    }
  })

  test("TK-R19-C-4: openSessionMenu guards NaN/Infinity updatedAt and totalTokens", async () => {
    const { ctx, getFactory } = makeFakeContext(80, 20)
    void openSessionMenu({
      context: ctx,
      client: {
        sessionsList: async () => ({
          ok: true,
          sessions: [
            {
              id: "s1",
              title: "Broken Metrics",
              directory: "/tmp",
              createdAt: 0,
              updatedAt: Number.NaN,
              totalTokens: Number.POSITIVE_INFINITY,
              running: false,
              archived: false,
            },
          ],
        }),
      } as never,
      copy: () => resolveMessages("en"),
      rpcOptions: () => ({}),
      getRetentionDays: () => 30,
      now: () => 1_700_000_000_000,
    })
    await new Promise((r) => setTimeout(r, 20))
    const factory = getFactory()
    expect(factory).toBeDefined()
    const app = await testRender(() => factory!() as never, { width: 80, height: 20 })
    try {
      await app.renderOnce()
      const frame = app.captureCharFrame()
      expect(frame).toContain("Broken Metrics")
      expect(frame).not.toContain("NaN")
      expect(frame).not.toContain("Infinity")
    } finally {
      app.renderer.destroy()
    }
  })
})
