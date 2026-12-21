import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"

import { runUnifiedDialog } from "../src/tui/settings/dialog-shell.tsx"
import { showUnifiedProgress } from "../src/tui/settings/sub-dialogs.tsx"

function makeDialogMock() {
  let activeOnClose: (() => void) | undefined
  let clearCount = 0
  let showCount = 0
  return {
    get clearCount() {
      return clearCount
    },
    get showCount() {
      return showCount
    },
    dismissExternally() {
      const cb = activeOnClose
      activeOnClose = undefined
      cb?.()
    },
    ui: {
      dialog: {
        show: (_render: () => unknown, onClose?: () => void) => {
          showCount += 1
          activeOnClose = onClose
        },
        clear: () => {
          clearCount += 1
          activeOnClose = undefined
        },
        set: () => {},
      },
      toast: { show: () => {} },
    },
    keymap: {
      layer: () => () => {},
    },
    renderer: { width: 100, height: 30, currentFocusedRenderable: undefined },
    theme: {
      text: {
        base: "#fff",
        muted: "#888",
        feedback: {
          info: { base: "#0ff" },
          success: { base: "#0f0" },
          warning: { base: "#ff0" },
          error: { base: "#f00" },
        },
      },
      background: { base: "#000", raised: { high: "#222" } },
      border: { base: "#444" },
    },
  }
}

describe("Round-2 TUI regressions (RED -> GREEN)", () => {
  test("#3 runUnifiedDialog resolves when host dismisses dialog externally via onClose", async () => {
    const mock = makeDialogMock()
    const promise = createRoot(() =>
      runUnifiedDialog<string | undefined>(
        mock as never,
        () => true,
        () => null,
      ),
    )
    mock.dismissExternally()
    const result = await Promise.race([
      promise.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        setTimeout(() => resolve({ done: false }), 150)
      }),
    ])
    expect(result.done).toBe(true)
  })

  test("#4 showUnifiedProgress late close() after external dismiss does not clear newly opened dialog", () => {
    const mock = makeDialogMock()
    const handle = createRoot(() =>
      showUnifiedProgress(mock as never, "Updating", "Working..."),
    )
    // User dismisses progress dialog externally
    mock.dismissExternally()
    const clearsBeforeNew = mock.clearCount
    // Another dialog is opened right after
    mock.ui.dialog.show(() => null)
    // Late async close from the finished operation fires
    handle.close()
    expect(mock.clearCount).toBe(clearsBeforeNew)
  })
})
