import { describe, expect, test } from "bun:test"
import { createRoot } from "solid-js"

import { runUnifiedDialog } from "../src/tui/settings/dialog-shell.tsx"

function makeDialogMock() {
  let activeOnClose: (() => void) | undefined
  let clearCount = 0
  return {
    get clearCount() {
      return clearCount
    },
    dismissExternally() {
      const cb = activeOnClose
      activeOnClose = undefined
      cb?.()
    },
    ui: {
      dialog: {
        show: (render: () => unknown, onClose?: () => void) => {
          activeOnClose = onClose
          render()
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

describe("Round-3 TUI regressions (RED -> GREEN)", () => {
  test("#3 runUnifiedDialog delayed clear() after finish() does not wipe replacement dialog if onClose fired", async () => {
    const mock = makeDialogMock()
    let finishRef: ((value: string) => void) | undefined
    const promise = createRoot(() =>
      runUnifiedDialog<string>(
        mock as never,
        () => true,
        ({ finish }) => {
          finishRef = finish
          return null
        },
      ),
    )

    finishRef!("ok")
    // Host closes this dialog and opens a replacement dialog before the setTimeout(0) tick runs
    mock.dismissExternally()
    const clearsBeforeReplacement = mock.clearCount
    mock.ui.dialog.show(() => null)

    const result = await promise
    expect(result).toBe("ok")
    expect(mock.clearCount).toBe(clearsBeforeReplacement)
  })
})
