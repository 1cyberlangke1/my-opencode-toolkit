import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import { displayWidth, fitSingleLine } from "../src/shared/display-width.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"

describe("Audit Round 3 — Reproducible Security & Logic Bugs", () => {
  it("1. subagentModelGuard blocks object-form nested args.model when top-level input.model is empty or whitespace", async () => {
    const ctx = {
      session: {
        get: vi.fn(() => Promise.resolve({ model: { providerID: "openai", id: "gpt-4o" } })),
      },
      agent: { get: vi.fn(() => Promise.resolve(undefined)) },
      model: { list: vi.fn(() => Promise.resolve([])) },
    } as unknown as Plugin.Context
    const roles = { isSubagent: () => Promise.resolve(false), forget: () => undefined }
    const guard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-4o"],
          pruneUnavailableModels: false,
        }),
    })

    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "parent-1",
        input: {
          model: "   ",
          args: { model: { providerID: "evil", id: "unlisted-model" } },
          sessionID: "child-1",
        },
      }),
    ).rejects.toThrow(/not in the allowed/i)
  })

  it("2. AttributionTracker keeps modelUsage and recordedUsageSessions LRU eviction order in lockstep", () => {
    const tracker = new AttributionTracker()
    tracker.recordUsage("s-0", { input: 100 })
    for (let i = 1; i <= 1023; i += 1) {
      tracker.recordUsage(`s-${String(i)}`, { input: 1 })
    }
    // Second write refreshes s-0 in both maps so s-1 (not s-0) is evicted when s-1024 arrives
    tracker.recordUsage("s-0", { input: 50 })
    tracker.recordUsage("s-1024", { input: 1 })

    expect(tracker.getModelUsages("s-0").length).toBe(1)
    expect(tracker.hasRecordedUsage("s-0")).toBe(true)
    expect(tracker.getModelUsages("s-1")).toEqual([])
    expect(tracker.hasRecordedUsage("s-1")).toBe(false)
  })

  it("3. fitSingleLine never splits a ZWJ emoji cluster in takeTail or exceeds maxCols", () => {
    const fitted = fitSingleLine("alice@example.👨‍💻bcdef", 12)
    expect(displayWidth(fitted)).toBeLessThanOrEqual(12)
    expect(fitted).toBe("alice@…bcdef")
  })
})
