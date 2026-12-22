import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import type { Plugin } from "@opencode/plugin"
import { buildCoauthorTrailers, DEFAULT_COMMIT_ATTRIBUTION_SETTINGS } from "../src/shared/coauthor.ts"
import { ownsSession, SESSION_OWNERSHIP_NEGATIVE_TTL_MS } from "../src/shared/session.ts"
import { pruneExpiredSelfSaved } from "../src/shared/settings-watcher.ts"
import { createSubagentListCache } from "../src/stats.ts"

describe("round15 P2 regressions (my-opencode-toolkit)", () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("TK-C-4: createSubagentListCache invalidates when system clock rolls back", async () => {
    let clock = 10_000
    let calls = 0
    const ctx = {
      session: {
        list: () => {
          calls += 1
          return Promise.resolve({ data: [], next: undefined })
        },
      },
    } as unknown as Plugin.Context

    const cache = createSubagentListCache(ctx, { ttlMs: 1_000, now: () => clock })
    await cache.list("s1")
    expect(calls).toBe(1)

    clock = 5_000
    await cache.list("s1")
    expect(calls).toBe(2)
  })

  it("TK-C-4: pruneExpiredSelfSaved removes entries when clock rolls back", () => {
    const map = new Map<string, number>([["/tmp/a.json", 10_000]])
    pruneExpiredSelfSaved(map, 5_000, 1_000)
    expect(map.size).toBe(0)
  })

  it("TK-C-4: ownsSession negative cache expires when clock rolls back", async () => {
    let clock = 20_000
    vi.spyOn(Date, "now").mockImplementation(() => clock)
    let calls = 0
    const ctx = {
      location: { directory: "/repo" },
      session: {
        get: () => {
          calls += 1
          return Promise.resolve(undefined)
        },
      },
    } as unknown as Plugin.Context

    expect(await ownsSession(ctx, "s-neg")).toBe(false)
    expect(calls).toBe(1)

    clock = 20_000 - SESSION_OWNERSHIP_NEGATIVE_TTL_MS
    expect(await ownsSession(ctx, "s-neg")).toBe(false)
    expect(calls).toBe(2)
  })

  it("TK-D-1/TK-D-2: rules-dialog uses loadFailed instead of saveFailed on refresh failure", () => {
    const source = readFileSync(resolve("src/tui/rules-dialog.tsx"), "utf8")
    const refreshCatches = source.match(/await props\.onRefresh\(\)[\s\S]{0,200}catch\s*\{[\s\S]{0,160}r\(\)\.(\w+)/g) ?? []
    expect(refreshCatches.length).toBeGreaterThanOrEqual(2)
    for (const block of refreshCatches) {
      expect(block).toContain("r().loadFailed")
      expect(block).not.toContain("r().saveFailed")
    }
  })

  it("buildCoauthorTrailers also includes main when switchedMains omits it", () => {
    const trailers = buildCoauthorTrailers(
      DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
      { modelID: "gemini-2.5-pro", providerID: "google" },
      [],
      [{ modelID: "claude-sonnet-4", providerID: "anthropic" }],
    )
    expect(trailers).toEqual([
      "Co-authored-by: opencode-claude-sonnet-4 <370742378+claude-moe[bot]@users.noreply.github.com>",
      "Co-authored-by: opencode-gemini-2.5-pro <370713483+gemini-moe[bot]@users.noreply.github.com>",
    ])
  })
})
