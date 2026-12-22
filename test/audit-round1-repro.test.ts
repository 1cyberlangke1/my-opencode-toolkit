import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { scoreModelPricingMatch } from "../src/commit-attribution/pricing.ts"
import { buildUsageTrailer } from "../src/commit-attribution/usage-trailer.ts"
import { defaultProviderIdFromName, matchModelCapabilities } from "../src/provider/matcher.ts"
import { discoverRules } from "../src/rules/discover.ts"
import { parseIntervalSeconds } from "../src/scheduling/command.ts"
import { createSchedulingStore } from "../src/scheduling/store-create.ts"
import { MAX_JOBS } from "../src/scheduling/types.ts"
import { parseBillingRules } from "../src/shared/billing-rules.ts"
import { displayWidth, fitSingleLine, truncateDisplayWidth } from "../src/shared/display-width.ts"
import type { ScannableStore } from "../src/shared/json.ts"
import { createSessionRoles } from "../src/shared/session-role.ts"
import { checkLatestVersion } from "../src/shared/update.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"
import { toggleSelectedModel } from "../src/tui/settings/subagent-models-helpers.ts"
import { buildDetailLines } from "../src/tui/trace-content.ts"
import { resolveMessages } from "../src/i18n/index.ts"

function createMemoryStore(): ScannableStore {
  const map = new Map<string, unknown>()
  return {
    get: (key) => Promise.resolve(map.has(key) ? (map.get(key) as never) : null),
    set: (key, value) => {
      map.set(key, value)
      return Promise.resolve()
    },
    remove: (key) => {
      map.delete(key)
      return Promise.resolve()
    },
    scan: ({ prefix }) =>
      Promise.resolve({
        entries: [...map.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([key, value]) => ({ key, value })),
      }),
  }
}

describe("Audit Round 1 — Reproducible Security & Logic Bugs", () => {
  it("1. discoverRules rejects project opencode.json instructions pointing outside allowed directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "rules-audit-"))
    try {
      const repo = join(root, "repo")
      const home = join(root, "home")
      mkdirSync(join(repo, ".git"), { recursive: true })
      mkdirSync(home, { recursive: true })
      const secretFile = join(root, "outside-secret.env")
      writeFileSync(secretFile, "API_KEY=super-secret-value\n", "utf8")
      writeFileSync(
        join(repo, "opencode.json"),
        JSON.stringify({ instructions: [secretFile, "../outside-secret.env"] }),
        "utf8",
      )

      const data = await discoverRules(repo, { OPENCODE_TEST_HOME: home, XDG_CONFIG_HOME: join(home, ".config") })
      const leaked = data.entries.find((e) => e.content.includes("super-secret-value"))
      expect(leaked).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("2. scoreModelPricingMatch rejects cross-generation and cross-tier false positives", () => {
    expect(scoreModelPricingMatch("o3-mini", "o4-mini")).toBe(0)
    expect(scoreModelPricingMatch("qwen2.5-72b", "qwen3.5-72b")).toBe(0)
    expect(scoreModelPricingMatch("llama3.1-70b", "llama3.3-70b")).toBe(0)
    expect(scoreModelPricingMatch("deepseek-chat-pro", "deepseek-chat")).toBe(0)
  })

  it("3. buildUsageTrailer does not let interpolated actor containing ': ' spoof the Git trailer key", () => {
    const line = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: false, usageTemplate: "{actor} {total_tokens}" },
      entry: {
        actor: "custom-model: v2",
        model: "v2",
        role: "main",
        input: 1000,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
        steps: 1,
      },
      lang: "en",
      exchange: { currency: "USD", rate: 1, fallbackToUsd: false },
    })
    expect(line).toBe("AI-Tokens: custom-model: v2 1K")
  })

  it("4. rewriteGitCommitCommand matches uppercase GIT binary", () => {
    const res = rewriteGitCommitCommand('GIT commit -m "feat: test"', ["Co-authored-by: bot <bot@example.com>"])
    expect(res.changed).toBe(true)
    expect(res.command).toContain("--trailer")
  })

  it("5. subagent-model-guard blocks non-canonical tool casing and empty top-level model masking args.model", async () => {
    const ctx = {
      session: {
        get: vi.fn(() => Promise.resolve({ model: { providerID: "anthropic", id: "claude-sonnet-4" } })),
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
          allowedModels: ["anthropic/claude-sonnet-4"],
          pruneUnavailableModels: false,
        }),
    })

    await expect(
      guard.handleToolBefore({
        tool: "Subagent",
        sessionID: "ses_1",
        input: { model: "openai/gpt-4o" },
      }),
    ).rejects.toThrow(/not in the allowed/i)

    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_1",
        input: { model: "", args: { model: "openai/disallowed-model" } },
      }),
    ).rejects.toThrow(/not in the allowed/i)
  })

  it("6. provider matcher blocks cross-generation matches, strips date before :free, and rejects __proto__ IDs", () => {
    const resCrossGen = matchModelCapabilities("llama2-70b-instruct", [
      {
        id: "llama3-70b-instruct",
        name: "Llama 3 70B Instruct",
        limit: { context: 131072, output: 8192 },
        capabilities: { tools: true, input: ["text"], output: ["text"] },
      },
    ])
    expect(resCrossGen.matched).toBe(false)

    const resDateFree = matchModelCapabilities("claude-3-5-sonnet-20241022:free", [
      {
        id: "claude-3-5-sonnet",
        name: "Claude 3.5 Sonnet",
        limit: { context: 200000, output: 8192 },
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
      },
    ])
    expect(resDateFree.matched).toBe(true)

    expect(defaultProviderIdFromName("__proto__")).not.toBe("__proto__")
    expect(defaultProviderIdFromName("constructor")).not.toBe("constructor")
    expect(defaultProviderIdFromName("prototype")).not.toBe("prototype")
  })

  it("7. stats-tracker preserves in-memory recordTool counts during initial statsForPanel rebuild", async () => {
    const storage = createMemoryStore()
    const ctx = {
      storage,
      location: { directory: "/repo" },
      session: {
        get: vi.fn(() => Promise.resolve({ id: "s1", location: { directory: "/repo" } })),
        context: vi.fn(() =>
          Promise.resolve([
            {
              type: "assistant",
              tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
              content: [],
            },
          ]),
        ),
      },
    } as unknown as Plugin.Context
    const tracker = createStatsTracker(ctx)
    await tracker.recordTool("s1", "bash")
    const snap = await tracker.statsForPanel("s1")
    expect(snap.tools["bash"]).toBe(1)
    expect(snap.lastTool).toBe("bash")
    await tracker.dispose()
  })

  it("9. scheduling store enforces MAX_JOBS under concurrent addJob and ignores NaN in markFired", async () => {
    const store = createSchedulingStore(createMemoryStore())
    for (let i = 0; i < MAX_JOBS - 1; i += 1) {
      const res = await store.addJob({ sessionID: "s1", cron: "* * * * *", prompt: `p-${String(i)}`, durable: true })
      expect(res.ok).toBe(true)
    }
    const [r1, r2] = await Promise.all([
      store.addJob({ sessionID: "s1", cron: "* * * * *", prompt: "p-50", durable: true }),
      store.addJob({ sessionID: "s1", cron: "* * * * *", prompt: "p-51", durable: true }),
    ])
    expect([r1.ok, r2.ok].filter(Boolean).length).toBe(1)
    expect(store.listJobs("s1").length).toBe(MAX_JOBS)

    const created = await store.addJob({
      sessionID: "s2",
      cron: "* * * * *",
      prompt: "hb",
      recurring: true,
      durable: true,
    })
    expect(created.ok).toBe(true)
    if (created.ok) {
      await store.markFired([created.job.id], Number.NaN)
      expect(store.getJob(created.job.id)).toBeDefined()
    }
    await store.dispose()
  })

  it("10. parseIntervalSeconds returns undefined on numeric overflow instead of Infinity", () => {
    expect(parseIntervalSeconds(`1${"0".repeat(305)}d`)).toBeUndefined()
  })

  it("11. parseBillingRules rejects empty/invalid daysOfWeek and modelKeywords instead of widening scope", () => {
    const rDays = parseBillingRules([
      {
        id: "r1",
        label: "Weekday Peak",
        kind: "time-window",
        windows: [{ startMinuteUtc: 60, endMinuteUtc: 240, daysOfWeek: [], label: "peak" }],
      },
    ])
    expect(rDays).toEqual([])

    const rKw = parseBillingRules([
      { id: "r2", label: "Custom", kind: "context-cliff", thresholdTokens: 100_000, modelKeywords: ["   "] },
    ])
    expect(rKw).toEqual([])
  })

  it("12. display-width ignores ANSI CSI escapes, counts 🚀/🫠 as width 2, and avoids orphaned combining marks", () => {
    expect(displayWidth("\x1b[31mhi\x1b[0m")).toBe(2)
    expect(truncateDisplayWidth("\x1b[31mhi\x1b[0m", 4)).toBe("\x1b[31mhi\x1b[0m")
    expect(displayWidth("🚀")).toBe(2)
    expect(displayWidth("🫠")).toBe(2)
    expect(fitSingleLine("alice@example.a\u0301bcdef", 12)).toBe("alice@…bcdef")
  })

  it("13. session-role forget() during in-flight isSubagent() does not populate stale cache", async () => {
    let resolveGet: ((v: { parentID?: string | undefined }) => void) | undefined
    const get = vi.fn(
      () =>
        new Promise<{ parentID?: string | undefined }>((resolve) => {
          resolveGet = resolve
        }),
    )
    const roles = createSessionRoles({ session: { get } } as unknown as Plugin.Context)
    const p = roles.isSubagent("s1")
    roles.forget("s1")
    resolveGet?.({ parentID: undefined })
    await p

    const p2 = roles.isSubagent("s1")
    expect(get).toHaveBeenCalledTimes(2)
    resolveGet?.({ parentID: "parent1" })
    expect(await p2).toBe(true)
  })

  it("14. update check treats prerelease as older than stable release", async () => {
    const res = await checkLatestVersion({
      currentVersion: "2.0.0-alpha.1",
      fresh: true,
      fetcher: () => Promise.resolve(new Response(JSON.stringify({ version: "2.0.0" }), { status: 200 })),
    })
    expect(res.kind).toBe("update-available")
  })

  it("15. toggleSelectedModel removes #variant entries with whitespace before #", () => {
    expect(toggleSelectedModel(["openai/o3 #low", "openai/o3 #high"], "openai/o3", ["low", "high"])).toEqual([])
    expect(toggleSelectedModel(["openai/o3 #high"], "openai/o3", ["low", "high"])).toEqual(["openai/o3"])
  })

  it("16. trace-content output tab falls back to emptyContent when outputRaw is empty string", () => {
    const copy = resolveMessages("en").trace
    const lines = buildDetailLines({
      entry: {
        id: "e1",
        index: 0,
        role: "tool",
        label: "bash",
        preview: "",
        rawContent: "",
        outputRaw: "",
        timestamp: 0,
        stepIndex: 0,
        tokens: 0,
        hasToolCall: false,
        hasToolResult: true,
      } as never,
      tab: "output",
      copy,
      tools: [],
      contentWidth: 40,
    })
    expect(lines).toEqual([copy.emptyContent])
  })
})
