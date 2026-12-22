import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import type { CustomProviderConfig } from "../src/provider/types.ts"
import { editProviderDialog } from "../src/tui/provider-edit-dialog.ts"
import { setActiveDialogLocale } from "../src/tui/settings/dialog-shell.tsx"
import { showUnifiedAlert } from "../src/tui/settings/sub-dialogs.tsx"
import { createUpdateMenu } from "../src/tui/update-menu.tsx"

type LayerSpec = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly {
    readonly id?: string
    readonly bind?: string
    readonly run: () => void
  }[]
}

async function createDialogHarness(height = 24) {
  const layers: (() => LayerSpec)[] = []
  const [content, setContent] = createSignal<(() => JSX.Element) | undefined>(undefined)
  const toasts: { readonly message: string; readonly variant?: string }[] = []
  let showCount = 0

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
        show: (render: () => JSX.Element) => {
          showCount += 1
          setContent(() => render)
        },
        set: () => {},
        clear: () => setContent(undefined),
      },
      toast: {
        show: (item: { readonly message: string; readonly variant?: string }) => {
          toasts.push(item)
        },
      },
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
    toasts,
    getShowCount: () => showCount,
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

describe("Round 12 TUI regressions", () => {
  test("TK-4: createUpdateMenu skips opening alert/confirm dialogs when cancelled during async check", async () => {
    const harness = await createDialogHarness(20)
    let cancelled = false
    let resolveCheck!: () => void
    const checkGate = new Promise<void>((resolve) => {
      resolveCheck = resolve
    })

    const chooseUpdates = createUpdateMenu(harness.context, () => resolveMessages("en"), {
      deps: {
        check: async () => {
          await checkGate
          return { kind: "up-to-date", currentVersion: "1.0.0", latestVersion: "1.0.0" }
        },
        run: () => Promise.resolve({ ok: true, command: "noop" }),
      },
    })

    const runPromise = chooseUpdates(() => cancelled)
    cancelled = true
    resolveCheck()
    const updated = await runPromise

    expect(updated).toBe(false)
    expect(harness.getShowCount()).toBe(0)
    harness.rendered.renderer.destroy()
  })

  test("TK-6: setActiveDialogLocale overrides unified dialog button language", async () => {
    const harness = await createDialogHarness(20)
    const zhOk = resolveMessages("zh").dialog.ok
    const enOk = resolveMessages("en").dialog.ok
    try {
      setActiveDialogLocale("zh")
      const zhPromise = showUnifiedAlert(harness.context, { title: "Title", message: "Body" })
      await harness.rendered.renderOnce()
      expect(harness.rendered.captureCharFrame()).toContain(zhOk)
      expect(harness.runBind("escape")).toBe(true)
      await zhPromise

      setActiveDialogLocale("en")
      const enPromise = showUnifiedAlert(harness.context, { title: "Title", message: "Body" })
      await harness.rendered.renderOnce()
      expect(harness.rendered.captureCharFrame()).toContain(enOk)
      expect(harness.runBind("escape")).toBe(true)
      await enPromise
    } finally {
      setActiveDialogLocale(undefined)
      harness.rendered.renderer.destroy()
    }
  })

  test("TK-7: editProviderDialog rolls back draft.name when providerSave fails", async () => {
    const harness = await createDialogHarness(24)
    setActiveDialogLocale("en")
    const provider: CustomProviderConfig = {
      id: "demo",
      name: "Original Name",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: "https://api.example.com/v1" },
      models: {},
    }

    const saveCalls: CustomProviderConfig[] = []
    const client = {
      providerSave: (input: { readonly provider: CustomProviderConfig }) => {
        saveCalls.push({ ...input.provider })
        return Promise.resolve({ ok: false, error: "disk full" })
      },
      providerDelete: () => Promise.resolve({ ok: true }),
      providerModelsFetch: () => Promise.resolve({ ok: true, models: [] }),
    } as never

    const dialogPromise = editProviderDialog(
      {
        context: harness.context,
        client,
        copy: () => resolveMessages("en"),
        rpcOptions: () => ({}),
      },
      provider,
      false,
    )

    try {
      await harness.rendered.renderOnce()
      // Move down twice: models (0) -> refetch (1) -> name (2)
      expect(harness.runBind("down")).toBe(true)
      expect(harness.runBind("down")).toBe(true)
      expect(harness.runBind("enter")).toBe(true)
      await new Promise((r) => setTimeout(r, 25))
      await harness.rendered.renderOnce()

      // Type a character into the prompt and submit with enter
      harness.rendered.mockInput.pressKey("X")
      expect(harness.runBind("enter")).toBe(true)
      await new Promise((r) => setTimeout(r, 25))
      await harness.rendered.renderOnce()

      // Save failed: menu should still display "Original Name" (rolled back)
      const frame = harness.rendered.captureCharFrame()
      expect(saveCalls.length).toBe(1)
      expect(frame).toContain("Original Name")
      expect(harness.toasts.some((t) => t.variant === "error")).toBe(true)

      // Exit editProviderDialog cleanly
      harness.runBind("escape")
      await dialogPromise
    } finally {
      setActiveDialogLocale(undefined)
      harness.rendered.renderer.destroy()
    }
  })
})
