import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { parseModelOverride } from "../src/commit-attribution/tracker.ts"
import { fetchRemoteModels } from "../src/provider/fetcher.ts"
import { matchModelCapabilities } from "../src/provider/matcher.ts"
import { registerToolkitRpc } from "../src/rpc-handlers.ts"
import { readRuleFileEntry } from "../src/rules/entry.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { createTimePulse } from "../src/time/index.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"

describe("round-14 regressions (my-opencode-toolkit)", () => {
  it("TK-A-3 & TK-A-4: providerSave rejects whitespace npm and providerDelete trims providerID", async () => {
    let handlers: Record<string, (input: unknown) => Promise<{ ok: boolean }>> = {}
    const ctx = {
      location: { directory: "/repo" },
      session: {
        list: () => Promise.resolve({ data: [] }),
        get: () => Promise.resolve(undefined),
        remove: () => Promise.resolve(true),
      },
      provider: { reload: () => Promise.resolve(undefined) },
      model: { reload: () => Promise.resolve(undefined) },
      rpc: {
        register: (_def: unknown, impl: Record<string, (input: unknown) => Promise<{ ok: boolean }>>) => {
          handlers = impl
          return Promise.resolve({ dispose: () => Promise.resolve() })
        },
      },
    } as never

    await registerToolkitRpc({
      ctx,
      scheduling: {} as never,
      stats: {} as never,
      subagents: {} as never,
      onSettingsSaved: () => Promise.resolve(undefined),
      providerService: {
        getProviders: () => Promise.resolve({ ok: true, providers: [] }),
        saveProvider: () => Promise.resolve({ ok: true }),
        deleteProvider: () => Promise.resolve({ ok: true }),
        fetchAndMatchModels: () => Promise.resolve({ ok: true, models: [] }),
        rematchModel: () => Promise.resolve({ ok: false, error: "not found" }),
      } as never,
    })

    const saveRes = await handlers["providerSave"]?.({
      provider: {
        id: "my-prov",
        npm: "   ",
        options: { baseURL: "https://example.com" },
        models: {},
      },
    })
    expect(saveRes?.ok).toBe(false)

    const delRes = await handlers["providerDelete"]?.({ providerID: " __proto__ " })
    expect(delRes?.ok).toBe(false)
  })

  it("TK-B-1: matchModelCapabilities does not match deepseek-v3 to deepseek-v4", () => {
    const matched = matchModelCapabilities("deepseek-v3", [{ id: "deepseek-v4", name: "DeepSeek V4" }])
    expect(matched.matched).toBe(false)
  })

  it("TK-B-2: rewriteGitCommitCommand preserves explicit user -c trailer.ifExists", () => {
    const rewritten = rewriteGitCommitCommand('git -c trailer.ifExists=replace commit -m "fix"', [
      "Co-authored-by: bot <bot@example.com>",
    ])
    expect(rewritten).not.toContain("trailer.ifExists=addIfDifferentNeighbor")
  })

  it("TK-B-3: fetchRemoteModels does not double /models when baseURL ends with /models/", async () => {
    const requested: string[] = []
    const origFetch = globalThis.fetch
    globalThis.fetch = (url: string | URL | Request) => {
      requested.push(typeof url === "string" ? url : url instanceof URL ? url.href : url.url)
      return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }))
    }
    try {
      await fetchRemoteModels("https://api.example.com/v1/models/")
      expect(requested[0]).toBe("https://api.example.com/v1/models")
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it("TK-B-4: parseModelOverride trims whitespace around slash", () => {
    expect(parseModelOverride("  openai / gpt-5  ")).toEqual({ providerID: "openai", modelID: "gpt-5" })
  })

  it("TK-B-5: readRuleFileEntry backs off cleanly at UTF-8 boundary on truncation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tk-r14-utf8-"))
    const filePath = join(dir, "rule.md")
    try {
      // 262142 ASCII bytes + 3-byte CJK char ("中") straddling 262144 boundary
      const buf = Buffer.concat([Buffer.alloc(262_142, 0x61), Buffer.from("中")])
      writeFileSync(filePath, buf)
      const entry = await readRuleFileEntry({
        path: filePath,
        scope: "project",
        status: "active",
        projectRoot: dir,
        home: dir,
      })
      expect(entry.truncated).toBe(true)
      expect(entry.content.endsWith("\uFFFD")).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("TK-C-1: statsForPanel preserves unpersisted in-memory step/tool stats during initial rebuild", async () => {
    const store = new Map<string, string>()
    const ctx = {
      location: { directory: "/repo" },
      storage: {
        get: (key: string) => Promise.resolve(store.get(key)),
        set: (key: string, val: string) => {
          store.set(key, val)
          return Promise.resolve()
        },
        remove: (key: string) => {
          store.delete(key)
          return Promise.resolve()
        },
      },
      session: {
        get: () => Promise.resolve({ id: "s1", location: { directory: "/repo" } }),
        context: () => Promise.resolve([]),
      },
    } as never
    const tracker = createStatsTracker(ctx)
    await tracker.recordStep("s1", { input: 1000, output: 200, cached: 500 })
    await tracker.recordTool("s1", "bash")
    const snap = await tracker.statsForPanel("s1")
    expect(snap.steps).toBe(1)
    expect(snap.input).toBe(1000)
    expect(snap.output).toBe(200)
    expect(snap.cached).toBe(500)
    expect(snap.tools["bash"]).toBe(1)
  })

  it("TK-C-2: timePulse does not suppress injection after backward clock jump", async () => {
    const injected: string[] = []
    let now = 1_000_000
    const ctx = {
      location: { directory: "/repo" },
      session: {
        get: () => Promise.resolve({ id: "s1", location: { directory: "/repo" } }),
        synthetic: (input: { text?: string }) => {
          injected.push(input.text ?? "")
          return Promise.resolve(undefined)
        },
      },
    } as never
    const roles = {
      isSubagent: () => Promise.resolve(false),
    } as never
    const pulse = createTimePulse(
      ctx,
      roles,
      () =>
        Promise.resolve({
          ...DEFAULT_SETTINGS.time,
          enabled: true,
          mode: "interval" as const,
          intervalSeconds: 300,
        }),
      () => now,
    )
    await pulse.trigger("s1")
    expect(injected).toHaveLength(1)
    now = 500_000
    await pulse.trigger("s1")
    expect(injected).toHaveLength(2)
    pulse.dispose()
  })
})
