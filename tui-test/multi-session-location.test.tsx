import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"

import { readNativeUsagePlans } from "../src/tui/quota-section.tsx"

describe("TUI location workspaceID 透传回归", () => {
  test("readNativeUsagePlans 透传 workspaceID 而不丢失上下文工作区", () => {
    const calls: unknown[] = []
    const context = {
      location: { directory: "C:/Users/35317/Desktop/YSM", workspaceID: "ws_ysm" },
      data: {
        location: {
          usage: {
            limits: (loc?: unknown) => {
              calls.push(loc)
              return undefined
            },
          },
        },
      },
    } as unknown as Context

    readNativeUsagePlans(context, Date.now())
    expect(calls).toEqual([
      {
        directory: "C:/Users/35317/Desktop/YSM",
        workspaceID: "ws_ysm",
      },
    ])
  })
})
