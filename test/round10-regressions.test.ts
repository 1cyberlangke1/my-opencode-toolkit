import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"

import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { listAvailableModels } from "../src/rpc-handlers.ts"
import { createSchedulingStore } from "../src/scheduling/store-create.ts"
import { readStored } from "../src/scheduling/store-persist.ts"
import { similarityScoreLower } from "../src/shared/model-fuzzy.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { writeConfigValues } from "../src/shared/settings-file.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { safeJson } from "../src/trace/extract.ts"
import { resolveRulesLayout } from "../src/tui/rules-model.ts"
import {
  buildSubagentModelPickerItems,
  filterSubagentModelItems,
  getModelSelectionState,
  invertFilteredModels,
  toggleFilteredModels,
} from "../src/tui/settings/subagent-models-helpers.ts"
import { MemoryStore } from "./helpers.ts"

describe("Round 10 regressions", () => {
  it("#1 P1 commit-attribution does not discard unattributed pending subagents when subagentEnabled is false", async () => {
    let subagentEnabled = true
    const hooks = new Map<string, (event: unknown) => unknown>()
    const ctx = {
      location: { directory: "/repo" },
      tool: {
        hook: (name: string, fn: (event: unknown) => unknown) => {
          hooks.set(`tool.${name}`, fn)
          return Promise.resolve({ dispose: () => undefined })
        },
      },
      session: {
        hook: (name: string, fn: (event: unknown) => unknown) => {
          hooks.set(name, fn)
          return Promise.resolve({ dispose: () => undefined })
        },
        get: () => Promise.resolve({ id: "ses_main", location: { directory: "/repo" } }),
        list: () => Promise.resolve({ data: [] }),
        context: () => Promise.resolve([]),
      },
    } as unknown as Plugin.Context

    const handle = await createCommitAttribution({
      ctx,
      readSettings: () => Promise.resolve({
      ...DEFAULT_SETTINGS.commitAttribution,
      enabled: true,
      mainEnabled: true,
      subagentEnabled,
      mainTemplate: "Co-authored-by: {model} <main@example.com>",
      subagentTemplate: "Co-authored-by: {subagent}:{model} <sub@example.com>",
      }),
    })

    hooks.get("model.request")?.({
      sessionID: "ses_main",
      model: { id: "claude-opus-4", providerID: "anthropic" },
      agent: "build",
      kind: "primary",
    })

    await hooks.get("tool.execute.before")?.({
      sessionID: "ses_main",
      id: "call_sub_1",
      tool: "task",
      input: { subagent_type: "explorer", model: "openai/gpt-5.4" },
    })
    hooks.get("tool.execute.after")?.({
      sessionID: "ses_main",
      id: "call_sub_1",
      tool: "task",
      status: "completed",
      result: { sessionID: "ses_child_1" },
    })

    subagentEnabled = false
    const firstEvent: { sessionID: string; id: string; tool: string; input: { command: string } } = {
      sessionID: "ses_main",
      id: "call_git_1",
      tool: "bash",
      input: { command: 'git commit -m "first"' },
    }
    await hooks.get("tool.execute.before")?.(firstEvent)
    expect(firstEvent.input.command).toContain("claude-opus-4")
    expect(firstEvent.input.command).not.toContain("explorer")
    hooks.get("tool.execute.after")?.({
      sessionID: "ses_main",
      id: "call_git_1",
      tool: "bash",
      status: "completed",
    })

    subagentEnabled = true
    const secondEvent: { sessionID: string; id: string; tool: string; input: { command: string } } = {
      sessionID: "ses_main",
      id: "call_git_2",
      tool: "bash",
      input: { command: 'git commit -m "second"' },
    }
    await hooks.get("tool.execute.before")?.(secondEvent)
    expect(secondEvent.input.command).toContain("explorer:gpt-5.4")

    await handle.dispose()
  })

  it("#2 P1 safeJson always returns a string even when JSON.stringify returns undefined", () => {
    expect(typeof safeJson(undefined)).toBe("string")
    expect(typeof safeJson(() => 42)).toBe("string")
    expect(typeof safeJson(Symbol("tok"))).toBe("string")
    expect(typeof safeJson({ toJSON: () => undefined })).toBe("string")
    expect(() => safeJson({ toJSON: () => undefined }).length).not.toThrow()
  })

  it("#3 P2 subagent-models-helpers handles unrecognized #variant without bogus selection state or duplicates", () => {
    const available = [{ providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants: ["low", "high"] }]
    const items = buildSubagentModelPickerItems(available, ["openai/gpt-5.4#legacy"], "Unavailable")
    expect(items.map((i) => i.ref)).toEqual(["openai/gpt-5.4", "openai/gpt-5.4#legacy"])

    expect(getModelSelectionState(["openai/gpt-5.4#legacy"], "openai/gpt-5.4#legacy").status).toBe("all")
    expect(getModelSelectionState(["openai/gpt-5.4"], "openai/gpt-5.4#legacy").status).toBe("all")

    const afterSelectAll = toggleFilteredModels(["openai/gpt-5.4#legacy"], items)
    expect(afterSelectAll).toEqual(["openai/gpt-5.4"])

    const afterInvert = invertFilteredModels(afterSelectAll, items)
    expect(afterInvert).toEqual([])
  })

  it("#4 P2 subagent-models-helpers does not emit duplicate standalone row for trailing # on available model", () => {
    const available = [{ providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants: ["low", "high"] }]
    const items = buildSubagentModelPickerItems(available, ["openai/gpt-5.4#"], "Unavailable")
    expect(items.map((i) => i.ref)).toEqual(["openai/gpt-5.4"])
  })

  it("#6 P2 filterSubagentModelItems matches full provider/model#variant search queries", () => {
    const available = [
      { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants: ["low", "high"] },
      { providerID: "anthropic", id: "claude-opus-4", name: "Claude Opus", variants: ["high"] },
    ]
    const items = buildSubagentModelPickerItems(available, [], "Unavailable")
    const filtered = filterSubagentModelItems(items, [], "openai/gpt-5.4#high", false)
    expect(filtered.map((i) => i.ref)).toEqual(["openai/gpt-5.4"])
  })

  it("#7 P2 listAvailableModels falls back to modelID when id is empty string", async () => {
    const ctx = {
      model: {
        list: () =>
          Promise.resolve({
            data: [{ providerID: "google", id: "", modelID: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }],
          }),
      },
    } as unknown as Plugin.Context

    const models = await listAvailableModels(ctx)
    expect(models).toEqual([{ providerID: "google", id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" }])
  })

  it("#8 P2 scheduling store forget() discards pending debounced postpone before flush", async () => {
    const storage = new MemoryStore()
    const store = createSchedulingStore(storage)
    const now = 1_700_000_000_000
    const added = await store.addJob({
      sessionID: "ses_1",
      cron: "* * * * *",
      prompt: "ping",
      recurring: true,
      durable: true,
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    await store.postpone(added.job.id, now + 120_000)
    store.forget([added.job.id])
    await store.flush()
    const stored = await readStored(storage, "ses_1")
    expect(stored[0]?.retryAt).toBeUndefined()
    await store.dispose()
  })

  it("#9 P2 writeConfigValues returns { ok: false, error } instead of throwing when parent node is null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r10-settings-"))
    try {
      const file = join(dir, "config.jsonc")
      await writeFile(file, '{\n  "section": null\n}\n', "utf8")
      const result = await writeConfigValues(file, { section: { enabled: true } })
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.error.length).toBeGreaterThan(0)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("#10 P2 shell-scan does not emit bogus empty token for backslash-newline before whitespace", () => {
    const cmd = 'git -C \\\n  /repo commit -m "hi"'
    const rewritten = rewriteGitCommitCommand(cmd, ["Co-authored-by: bot <bot@example.com>"])
    expect(rewritten.changed).toBe(true)
    expect(rewritten.command).toContain("Co-authored-by: bot <bot@example.com>")
  })

  it("#11 P2 similarityScoreLower clamps substring match score to <= 1.0", () => {
    const score = similarityScoreLower("gpt-5.4-mini", "gpt-5.4-min")
    expect(score).toBeLessThanOrEqual(1.0)
    expect(score).toBeGreaterThanOrEqual(0.7)
  })

  it("#12 P2 statsForPanel does not resurrect stale in-memory lastInput after completed compaction in history", async () => {
    const storage = new MemoryStore()
    const sessionID = "ses_compact_r10"
    const messages = [
      {
        type: "assistant",
        tokens: { input: 40_000, output: 1_000, reasoning: 0, cache: { read: 10_000, write: 0 } },
        content: [],
      },
      {
        type: "compaction",
        status: "completed",
      },
    ]
    const ctx = {
      location: { directory: "/work" },
      storage,
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" } }),
        context: () => Promise.resolve(messages),
      },
    } as unknown as Plugin.Context

    const tracker = createStatsTracker(ctx)
    await tracker.recordStep(sessionID, { input: 50_000, output: 1_000, cached: 10_000 })
    const stats = await tracker.statsForPanel(sessionID)
    expect(stats.lastInput).toBeUndefined()
    await tracker.dispose()
  })

  it("#14 P2 resolveRulesLayout keeps bodyHeight <= maxBodyHeight on short terminals", () => {
    const layout = resolveRulesLayout(80, 18, 5)
    expect(layout.bodyHeight).toBeLessThanOrEqual(layout.height - 8)
    expect(layout.bodyHeight).toBe(8)
  })
})
