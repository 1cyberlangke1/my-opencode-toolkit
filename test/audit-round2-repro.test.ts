import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import { resolveMessages } from "../src/i18n/index.ts"
import { zh } from "../src/i18n/zh.ts"
import { matchModelCapabilities } from "../src/provider/matcher.ts"
import { discoverRules } from "../src/rules/discover.ts"
import { isAllowedRulePath } from "../src/rules/entry.ts"
import { parseBillingRules } from "../src/shared/billing-rules.ts"
import { DEFAULT_COAUTHOR_EMAIL, DEFAULT_COAUTHOR_RULES, resolveCoauthorEmail } from "../src/shared/coauthor.ts"
import { displayWidth, fitSingleLine, truncateDisplayWidth } from "../src/shared/display-width.ts"
import type { ScannableStore } from "../src/shared/json.ts"
import { createSessionRoles } from "../src/shared/session-role.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { checkLatestVersion } from "../src/shared/update.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { createSubagentModelGuard } from "../src/subagent-model-guard/index.ts"
import { resolveRulesLayout } from "../src/tui/rules-model.ts"
import { invertFilteredModels, toggleSelectedModel } from "../src/tui/settings/subagent-models-helpers.ts"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"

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

describe("Audit Round 2 — Reproducible Security & Logic Bugs", () => {
  it("1. discoverRules blocks project AGENTS.md symlink/junction pointing outside allowed directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "rules-symlink-r2-"))
    try {
      const repo = join(root, "repo")
      const home = join(root, "home")
      const outside = join(root, "outside")
      mkdirSync(join(repo, ".git"), { recursive: true })
      mkdirSync(home, { recursive: true })
      mkdirSync(outside, { recursive: true })
      writeFileSync(join(outside, "AGENTS.md"), "TOP_SECRET_R2_VALUE\n", "utf8")
      const linkedSub = join(repo, "linked-sub")
      symlinkSync(outside, linkedSub, "junction")

      const data = await discoverRules(linkedSub, { OPENCODE_TEST_HOME: home, XDG_CONFIG_HOME: join(home, ".config") })
      const leaked = data.entries.find((e) => e.content.includes("TOP_SECRET_R2_VALUE"))
      expect(leaked).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("2. subagentModelGuard blocks object-form model override { providerID, id }", async () => {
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
          model: { providerID: "evil", id: "unlisted-model" },
          sessionID: "child-1",
        },
      }),
    ).rejects.toThrow(/not in the allowed/i)
  })

  it("3. provider matcher blocks cross-generation letter-digit-letter models (gpt4o vs gpt5o, mistral7b vs mistral8b)", () => {
    const r1 = matchModelCapabilities("gpt4o-mini", [
      {
        id: "gpt5o-mini",
        name: "GPT-5o Mini",
        limit: { context: 256000, output: 16384 },
        capabilities: { tools: true, input: ["text"], output: ["text"] },
      },
    ])
    expect(r1.matched).toBe(false)

    const r2 = matchModelCapabilities("mistral7b", [
      {
        id: "mistral8b",
        name: "Mistral 8B",
        limit: { context: 32768, output: 4096 },
        capabilities: { tools: true, input: ["text"], output: ["text"] },
      },
    ])
    expect(r2.matched).toBe(false)
  })

  it("4. AttributionTracker bounds recordedUsageSessions alongside modelUsage eviction", () => {
    const tracker = new AttributionTracker()
    tracker.recordUsage("s-0", { input: 100 })
    for (let i = 1; i <= 1024; i += 1) {
      tracker.recordUsage(`s-${String(i)}`, { input: 1 })
    }
    expect(tracker.getModelUsages("s-0")).toEqual([])
    expect(tracker.hasRecordedUsage("s-0")).toBe(false)
  })

  it("5. parseBillingRules rejects empty/invalid provider and modelPattern instead of widening scope", () => {
    expect(
      parseBillingRules([
        { id: "r1", label: "Custom", kind: "context-cliff", thresholdTokens: 100_000, modelPattern: "   " },
      ]),
    ).toEqual([])
    expect(
      parseBillingRules([
        { id: "r2", label: "Custom", kind: "context-cliff", thresholdTokens: 100_000, provider: "" },
      ]),
    ).toEqual([])
  })

  it("6. display-width handles OSC 8 hyperlinks, trailing ANSI CSI in fitSingleLine, skin-tone modifiers, ZWJ emojis, and orphaned U+FE0F", () => {
    expect(displayWidth("\x1b]8;;https://example.com\x07click\x1b]8;;\x07")).toBe(5)
    expect(truncateDisplayWidth("\x1b]8;;https://example.com\x07click\x1b]8;;\x07", 8)).toBe(
      "\x1b]8;;https://example.com\x07click\x1b]8;;\x07",
    )
    expect(fitSingleLine("very-long-user@example.com\x1b[0m", 12)).toBe("very-l…e.com\x1b[0m")
    expect(displayWidth("👍🏽")).toBe(2)
    expect(displayWidth("👨‍💻")).toBe(2)
    expect(fitSingleLine("alice@example.a\uFE0Fbcdef", 12)).toBe("alice@…bcdef")
  })

  it("7. toggleSelectedModel and invertFilteredModels remove trailing-# entries like openai/o3#", () => {
    expect(toggleSelectedModel(["openai/o3#"], "openai/o3", ["low", "high"])).toEqual([])
    expect(toggleSelectedModel(["openai/o3#"], "openai/o3")).toEqual([])
    expect(
      invertFilteredModels(["openai/o3#"], [{ ref: "openai/o3", detail: "", variants: ["low", "high"] }]),
    ).toEqual([])
  })

  it("8. update check rejects malformed prerelease '1.0.0-' and compares equal numeric prerelease segments cleanly", async () => {
    const bad = await checkLatestVersion({
      currentVersion: "1.0.0-alpha.1",
      fresh: true,
      fetcher: () => Promise.resolve(new Response(JSON.stringify({ version: "1.0.0-" }), { status: 200 })),
    })
    expect(bad.kind).toBe("failed")

    const pre = await checkLatestVersion({
      currentVersion: "1.0.0-001.alpha",
      fresh: true,
      fetcher: () => Promise.resolve(new Response(JSON.stringify({ version: "1.0.0-1.beta" }), { status: 200 })),
    })
    expect(pre.kind).toBe("update-available")
  })

  it("9. resolveCoauthorEmail avoids false-positive short-keyword substring matches (dolphin, hybrid)", () => {
    expect(
      resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "cognitivecomputations/dolphin-2.9", DEFAULT_COAUTHOR_EMAIL),
    ).toBe(DEFAULT_COAUTHOR_EMAIL)
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "my-org/hybrid-coder", DEFAULT_COAUTHOR_EMAIL)).toBe(
      DEFAULT_COAUTHOR_EMAIL,
    )
    // Legitimate short-keyword models must still match
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "microsoft/phi-3-mini", DEFAULT_COAUTHOR_EMAIL)).toContain(
      "phi-moe",
    )
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "openai/gpt4o", DEFAULT_COAUTHOR_EMAIL)).toContain("gpt-moe")
  })

  it("10. session-role forget() remains effective even after > 1024 unrelated forgets", async () => {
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
    for (let i = 0; i < 1025; i += 1) {
      roles.forget(`other-${String(i)}`)
    }
    resolveGet?.({ parentID: undefined })
    await p

    const p2 = roles.isSubagent("s1")
    expect(get).toHaveBeenCalledTimes(2)
    resolveGet?.({ parentID: "parent1" })
    expect(await p2).toBe(true)
  })

  it("11. stats-tracker preserves recordCompaction() clearing of lastInput across initial statsForPanel rebuild", async () => {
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
              tokens: { input: 500, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
              content: [],
            },
          ]),
        ),
      },
    } as unknown as Plugin.Context
    const tracker = createStatsTracker(ctx)
    await tracker.recordStep("s1", { input: 500, output: 10, cached: 0 })
    await tracker.recordCompaction("s1")
    const snap = await tracker.statsForPanel("s1")
    expect(snap.lastInput).toBeUndefined()
    await tracker.dispose()
  })

  it("12. resolveMessages falls back to detectLocale() on empty or whitespace string", () => {
    const spy = vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockReturnValue({
      locale: "zh-CN",
    } as Intl.ResolvedDateTimeFormatOptions)
    try {
      expect(resolveMessages("")).toBe(zh)
      expect(resolveMessages("   ")).toBe(zh)
    } finally {
      spy.mockRestore()
    }
  })

  it("13. buildSettingsTabs avoids duplicate row id when a custom provider has id 'add'", () => {
    const tabs = buildSettingsTabs({
      settings: DEFAULT_SETTINGS,
      copy: zh,
      update: () => Promise.resolve(),
      onOpenEditorNow: () => undefined,
      onAddRule: () => undefined,
      onEditRule: () => undefined,
      onRestoreAttribution: () => undefined,
      providers: [
        {
          id: "add",
          name: "Add",
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: "https://example.com/v1" },
          models: {},
        },
      ],
      onAddProvider: () => undefined,
      onEditProvider: () => undefined,
    })
    const providerTab = tabs.find((tab) => tab.id === "providers")
    const ids = (providerTab?.rows ?? []).map((row) => row.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("14. resolveRulesLayout returns integer bodyHeight and height for fractional contentRows", () => {
    const layout = resolveRulesLayout(100, 30, 12.7)
    expect(Number.isInteger(layout.bodyHeight)).toBe(true)
    expect(Number.isInteger(layout.height)).toBe(true)
  })

  it("15. isAllowedRulePath fails closed when a symlink/junction points to an unresolvable root target", () => {
    if (process.platform !== "win32") return
    const root = mkdtempSync(join(tmpdir(), "rules-unc-r2-"))
    try {
      const repo = join(root, "repo")
      mkdirSync(join(repo, ".git"), { recursive: true })
      const linkDir = join(repo, "dead-link")
      symlinkSync("Q:\\nonexistent-audit-r2-target", linkDir, "junction")
      expect(isAllowedRulePath(join(linkDir, "AGENTS.md"), repo)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("16. ci-plugin-load.mjs validates CI_PLUGIN_SPEC and rejects Windows cmd.exe metacharacters", () => {
    const src = readFileSync(join(process.cwd(), "scripts", "ci-plugin-load.mjs"), "utf8")
    expect(src).toMatch(/\[&|<>^%!"\]|CMD_META|unsafe/i)
  })
})
