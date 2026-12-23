import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import { describe, expect, it } from "vitest"

import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import type { PricedModelEntry } from "../src/commit-attribution/pricing.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import { subtractUsageLedgers, type UsageLedger } from "../src/commit-attribution/usage-trailer.ts"
import {
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  type CommitAttributionSettings,
} from "../src/shared/coauthor.ts"

type SessionInfo = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
  readonly tokens?: {
    readonly input?: number
    readonly output?: number
    readonly reasoning?: number
    readonly cache?: { readonly read?: number; readonly write?: number }
  }
  readonly cost?: number
}

type ToolBeforeEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  input: unknown
}

type ToolAfterEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  readonly input: unknown
  readonly status: "completed" | "error"
  readonly result?: unknown
}

type ModelRequestEvent = {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly model: { readonly id?: string; readonly modelID?: string; readonly providerID: string }
}

async function makeHarness(options?: {
  readonly settings?: CommitAttributionSettings
  readonly sessions?: Record<string, SessionInfo>
  readonly readSettings?: () => Promise<CommitAttributionSettings>
  readonly readPricedModels?: () => Promise<readonly PricedModelEntry[]>
}) {
  const beforeHooks: ((event: ToolBeforeEvent) => void | Promise<void>)[] = []
  const afterHooks: ((event: ToolAfterEvent) => void | Promise<void>)[] = []
  const modelHooks: ((event: ModelRequestEvent) => void | Promise<void>)[] = []
  const sessions = new Map<string, SessionInfo>(Object.entries(options?.sessions ?? {}))
  const settings = { current: options?.settings ?? DEFAULT_COMMIT_ATTRIBUTION_SETTINGS }

  const ctx = {
    session: {
      get: ({ sessionID }: { readonly sessionID: string }) => Promise.resolve(sessions.get(sessionID)),
      hook: (_name: string, callback: (event: ModelRequestEvent) => void | Promise<void>) => {
        modelHooks.push(callback)
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
    tool: {
      hook: (name: string, callback: (event: never) => void | Promise<void>) => {
        if (name === "execute.before") beforeHooks.push(callback as (event: ToolBeforeEvent) => void | Promise<void>)
        else afterHooks.push(callback as (event: ToolAfterEvent) => void | Promise<void>)
        return Promise.resolve({ dispose: () => Promise.resolve() })
      },
    },
  } as unknown as Plugin.Context

  const tracker = new AttributionTracker()
  const attribution = await createCommitAttribution({
    ctx,
    tracker,
    readSettings: options?.readSettings ?? (() => Promise.resolve(settings.current)),
    ...(options?.readPricedModels === undefined ? {} : { readPricedModels: options.readPricedModels }),
  })

  return {
    attribution,
    sessions,
    settings,
    tracker,
    emitModel(event: ModelRequestEvent) {
      for (const hook of modelHooks) void hook(event)
    },
    async emitBefore(event: ToolBeforeEvent) {
      for (const hook of beforeHooks) await hook(event)
      return event
    },
    async emitAfter(event: ToolAfterEvent) {
      for (const hook of afterHooks) await hook(event)
    },
  }
}

describe("Track 2: Hook lifecycle & concurrency edge cases (HK-01..HK-12)", () => {
  it("HK-01: consumes pending usage/subagents when git commit && git push fails on push (rewrittenCommitCount === 1)", async () => {
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        showTokenUsage: true,
        showCost: true,
      },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })
    h.attribution.recordUsage("s1", { input: 1000, output: 200, costUsd: 0.05, steps: 1 })
    await h.emitBefore({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "sub-1",
      input: { agent: "explore" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "sub-1",
      input: { agent: "explore" },
      status: "completed",
      result: { sessionID: "c1" },
    })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-1",
      input: { command: 'git commit -m "feat: x" && git push' },
    }
    await h.emitBefore(cmdEvent)
    expect((cmdEvent.input as { command: string }).command).toContain("--trailer")

    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-1",
      input: cmdEvent.input,
      status: "error",
      result: { stdout: "[master 1a2b3c4] feat: x\n 1 file changed\n", stderr: "failed to push some refs" },
    })

    expect(h.tracker.getModelUsages("s1")).toHaveLength(0)
    expect(h.tracker.pendingSubagents("s1")).toHaveLength(0)
  })

  it("HK-02: does not false-positive commit success from unanchored bracket text in error message", async () => {
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        showTokenUsage: true,
      },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })
    h.attribution.recordUsage("s1", { input: 500, output: 100, steps: 1 })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-2",
      input: { command: 'git commit -m "a" && git commit -m "b"' },
    }
    await h.emitBefore(cmdEvent)

    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-2",
      input: cmdEvent.input,
      status: "error",
      result: { message: "Error: pre-commit hook rejected [master 1a2b3c4] bad format" },
    })

    expect(h.tracker.getModelUsages("s1")).toHaveLength(1)
  })

  it("HK-03: does not consume usage when event.status is completed but result reports non-zero exitCode", async () => {
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        showTokenUsage: true,
      },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })
    h.attribution.recordUsage("s1", { input: 800, output: 200, steps: 1 })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-3",
      input: { command: 'git commit -m "nope"' },
    }
    await h.emitBefore(cmdEvent)

    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-3",
      input: cmdEvent.input,
      status: "completed",
      result: { exitCode: 1, output: "nothing to commit, working tree clean" },
    })

    expect(h.tracker.getModelUsages("s1")).toHaveLength(1)
  })

  it("HK-04: suppresses zombie subagent registration when execute.after fires before execute.before resolves", async () => {
    let releaseSettings!: (v: CommitAttributionSettings) => void
    const settingsPromise = new Promise<CommitAttributionSettings>((resolveFn) => {
      releaseSettings = resolveFn
    })
    const h = await makeHarness({
      readSettings: () => settingsPromise,
    })

    const beforePromise = h.emitBefore({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "race-1",
      input: { agent: "explore" },
    })

    await h.emitAfter({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "race-1",
      input: { agent: "explore" },
      status: "error",
    })

    releaseSettings(DEFAULT_COMMIT_ATTRIBUTION_SETTINGS)
    await beforePromise

    expect(h.tracker.pendingSubagents("s1")).toHaveLength(0)
  })

  it("HK-05: queues pending subagent calls when event.id is reused or empty", async () => {
    const h = await makeHarness()

    await h.emitBefore({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "",
      input: { agent: "explore" },
    })
    await h.emitBefore({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "",
      input: { agent: "review" },
    })

    await h.emitAfter({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "",
      input: { agent: "explore" },
      status: "completed",
      result: { sessionID: "child-explore" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "s1",
      agent: "build",
      id: "",
      input: { agent: "review" },
      status: "completed",
      result: { sessionID: "child-review" },
    })

    const pending = h.tracker.pendingSubagents("s1")
    expect(pending).toHaveLength(2)
    expect(pending[0]?.childSessionID).toBe("child-explore")
    expect(pending[1]?.childSessionID).toBe("child-review")
  })

  it("HK-06: src/index.ts calls commitAttribution.forget on session.archived and session.moved", () => {
    const src = readFileSync(resolve(process.cwd(), "src/index.ts"), "utf8")
    const archivedBlock = src.slice(
      src.indexOf('event.type === "session.archived"'),
      src.indexOf('event.type === "session.deleted"'),
    )
    const movedBlock = src.slice(
      src.indexOf('event.type === "session.moved"'),
      src.indexOf("isIdleEvent(event) || event.type ==="),
    )
    expect(archivedBlock).toContain("commitAttribution.forget(sessionID)")
    expect(movedBlock).toContain("commitAttribution.forget(sessionID)")
  })

  it("HK-07: forgotten session cannot pass generation check after sessionGenerations LRU eviction", async () => {
    let releaseSettings!: (v: CommitAttributionSettings) => void
    const settingsPromise = new Promise<CommitAttributionSettings>((resolveFn) => {
      releaseSettings = resolveFn
    })
    const h = await makeHarness({
      readSettings: () => settingsPromise,
      sessions: {
        "s-old": { model: { id: "claude-sonnet-4", providerID: "anthropic" } },
      },
    })
    h.emitModel({
      sessionID: "s-old",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s-old",
      agent: "build",
      id: "b1",
      input: { command: 'git commit -m "stale"' },
    }
    const beforePromise = h.emitBefore(cmdEvent)

    h.attribution.forget("s-old")
    for (let i = 0; i < 1100; i += 1) {
      h.attribution.forget(`s-evict-${String(i)}`)
    }

    releaseSettings(DEFAULT_COMMIT_ATTRIBUTION_SETTINGS)
    await beforePromise

    expect((cmdEvent.input as { command: string }).command).toBe('git commit -m "stale"')
  })

  it("HK-08: in-flight subagent is not prematurely attributed after pendingSubagentCalls eviction at 512", async () => {
    const h = await makeHarness()
    h.emitModel({
      sessionID: "s-parent",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })

    await h.emitBefore({
      tool: "subagent",
      sessionID: "s-parent",
      agent: "build",
      id: "sub-inflight",
      input: { agent: "explore", model: "openai/gpt-4o" },
    })

    for (let i = 0; i < 520; i += 1) {
      await h.emitBefore({
        tool: "subagent",
        sessionID: `s-other-${String(i)}`,
        agent: "build",
        id: `call-${String(i)}`,
        input: { agent: "explore" },
      })
    }

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s-parent",
      agent: "build",
      id: "commit-1",
      input: { command: 'git commit -m "early"' },
    }
    await h.emitBefore(cmdEvent)
    expect((cmdEvent.input as { command: string }).command).not.toContain("gpt-4o")
  })

  it("HK-09: src/index.ts registers createCommitAttribution after toolBefore (subagentModelGuard)", () => {
    const src = readFileSync(resolve(process.cwd(), "src/index.ts"), "utf8")
    const guardHookIdx = src.indexOf('ctx.tool.hook("execute.before"')
    const commitAttrIdx = src.indexOf("createCommitAttribution({")
    expect(guardHookIdx).toBeGreaterThan(-1)
    expect(commitAttrIdx).toBeGreaterThan(guardHookIdx)
  })

  it("HK-10: chained git commit -q appends --no-quiet so commit success stdout is observable", () => {
    const res = rewriteGitCommitCommand(
      'git commit -q -m "first" && git commit -q -m "second"',
      ["Co-authored-by: Test <test@example.com>"],
    )
    expect(res.changed).toBe(true)
    expect(res.command).toContain("--no-quiet")
  })

  it("HK-11: intercepts powershell/pwsh/Bash/terminal tools and cmd/script input fields", async () => {
    const h = await makeHarness()
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })

    const psEvent: ToolBeforeEvent = {
      tool: "powershell",
      sessionID: "s1",
      agent: "build",
      id: "ps-1",
      input: { command: 'git commit -m "win"' },
    }
    await h.emitBefore(psEvent)
    expect((psEvent.input as { command: string }).command).toContain("--trailer")

    const bashCapEvent: ToolBeforeEvent = {
      tool: "Bash",
      sessionID: "s1",
      agent: "build",
      id: "bash-cap",
      input: { cmd: 'git commit -m "cap"' },
    }
    await h.emitBefore(bashCapEvent)
    expect((bashCapEvent.input as { cmd: string }).cmd).toContain("--trailer")
  })

  it("HK-12: does not attribute models/usage recorded while commit attribution was disabled", async () => {
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        enabled: false,
        showTokenUsage: true,
      },
    })

    // Trigger settings observation while disabled
    await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "pre-1",
      input: { command: 'git commit -m "ignored"' },
    })

    // Record model & usage while disabled
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "deepseek-chat", providerID: "deepseek" },
    })
    h.attribution.recordUsage("s1", { input: 5000, output: 1000, steps: 1 })

    // Re-enable and run new model + usage
    h.settings.current = {
      ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
      enabled: true,
      showTokenUsage: true,
    }
    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "post-1",
      input: { command: 'git commit -m "after enable"' },
    }
    await h.emitBefore(cmdEvent)
    expect((cmdEvent.input as { command: string }).command).not.toContain("deepseek")
    expect((cmdEvent.input as { command: string }).command).not.toContain("6k")
  })
})

describe("Track 3: Usage ledger & fallback accounting edge cases (LG-01..LG-12)", () => {
  it("LG-01: forget(child) preserves child's grandchild subagents while child is still referenced by parent", () => {
    const tracker = new AttributionTracker()
    const parentDispatch = tracker.recordSubagent("parent", { agent: "lead", childSessionID: "child" })
    tracker.recordSubagent("child", { agent: "worker", childSessionID: "grandchild" })
    tracker.recordModel("grandchild", { providerID: "openai", modelID: "gpt-4o" })

    tracker.forget("grandchild")
    tracker.forget("child")

    expect(tracker.pendingSubagents("child")).toHaveLength(1)
    expect(tracker.getModel("grandchild")?.modelID).toBe("gpt-4o")

    tracker.removeSubagents("parent", [parentDispatch])
    expect(tracker.pendingSubagents("child")).toHaveLength(0)
    expect(tracker.getModel("grandchild")).toBeUndefined()
  })

  it("LG-02: sanitizes negative, NaN, and Infinity values in fallback/consume/subtract ledgers", () => {
    const tracker = new AttributionTracker()
    const dirty = {
      input: -50,
      output: Number.NaN,
      reasoning: Number.POSITIVE_INFINITY,
      cacheRead: 10,
      cacheWrite: -5,
      costUsd: -1.5,
      steps: -2,
    } as UsageLedger

    const fallback = tracker.computeFallbackUsage("s1", dirty)
    expect(fallback.input).toBe(0)
    expect(fallback.output).toBe(0)
    expect(fallback.reasoning).toBe(0)
    expect(fallback.cacheRead).toBe(10)
    expect(fallback.costUsd).toBe(0)
    expect(fallback.steps).toBe(0)

    const diff = subtractUsageLedgers(dirty, {
      input: 5,
      output: 5,
      reasoning: 5,
      cacheRead: 2,
      cacheWrite: 0,
      costUsd: 0.1,
      steps: 1,
    })
    expect(diff.input).toBe(0)
    expect(diff.output).toBe(0)
    expect(diff.reasoning).toBe(0)
    expect(diff.cacheRead).toBe(8)
    expect(diff.costUsd).toBe(0)
  })

  it("LG-03: refreshes LRU order on fallbackConsumed reads in computeFallbackUsage", () => {
    const tracker = new AttributionTracker()
    const base: UsageLedger = { input: 100, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.01, steps: 1 }
    tracker.consumeModelUsage("s-active", "", base, true, base)

    for (let i = 0; i < 600; i += 1) {
      tracker.consumeModelUsage(`s-fill-a-${String(i)}`, "", base, true, base)
    }
    // Touch s-active via computeFallbackUsage
    const mid = tracker.computeFallbackUsage("s-active", { ...base, input: 120 })
    expect(mid.input).toBe(20)

    for (let i = 0; i < 600; i += 1) {
      tracker.consumeModelUsage(`s-fill-b-${String(i)}`, "", base, true, base)
    }

    // s-active should still be in fallbackConsumed, so delta is 20 not 120
    const after = tracker.computeFallbackUsage("s-active", { ...base, input: 120 })
    expect(after.input).toBe(20)
  })

  it("LG-04: does not mark merged actor cost as known when combining a priced and an unpriced model", async () => {
    const catalog: PricedModelEntry[] = [
      {
        providerID: "anthropic",
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        tiers: [{ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }],
      },
    ]
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        mainTemplate: "same-actor",
        showTokenUsage: true,
        showCost: true,
        includeSwitchedModels: true,
      },
      readPricedModels: () => Promise.resolve(catalog),
    })

    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })
    h.attribution.recordUsage("s1", { input: 1000, output: 500, costUsd: 0.1, steps: 1 })

    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "unpriced-custom-model", providerID: "local" },
    })
    h.attribution.recordUsage("s1", { input: 2000, output: 1000, costUsd: 0, steps: 1 })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "b1",
      input: { command: 'git commit -m "merge"' },
    }
    await h.emitBefore(cmdEvent)
    const cmd = (cmdEvent.input as { command: string }).command
    // Must mark partial cost as $0.10+ rather than falsely claiming exact $0.10 when second model is unpriced
    expect(cmd).toContain("$0.10+")
  })

  it("LG-05: does not price entire fallback session usage with only the last model when multiple models ran", async () => {
    const catalog: PricedModelEntry[] = [
      {
        providerID: "openai",
        id: "gpt-4o-mini",
        name: "GPT-4o mini",
        tiers: [{ input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 }],
      },
    ]
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        showTokenUsage: true,
        showCost: true,
      },
      sessions: {
        s1: {
          tokens: { input: 100_000, output: 50_000 },
          cost: 0,
        },
      },
      readPricedModels: () => Promise.resolve(catalog),
    })

    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4", providerID: "anthropic" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "gpt-4o-mini", providerID: "openai" },
    })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "b1",
      input: { command: 'git commit -m "fallback multi"' },
    }
    await h.emitBefore(cmdEvent)
    const cmd = (cmdEvent.input as { command: string }).command
    expect(cmd).toContain("AI-Tokens:")
    expect(cmd).not.toContain("$")
  })

  it("LG-06: handles component-wise shrink in computeFallbackUsage without clamping reset component to 0", () => {
    const tracker = new AttributionTracker()
    const prev: UsageLedger = { input: 500, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.05, steps: 1 }
    tracker.consumeModelUsage("s1", "", prev, true, prev)

    // Total increased (600 -> 1200), but input shrank (500 -> 200)
    const next: UsageLedger = { input: 200, output: 1000, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.15, steps: 2 }
    const delta = tracker.computeFallbackUsage("s1", next)
    expect(delta.input).toBe(200)
    expect(delta.output).toBe(900)
  })

  it("LG-07: refreshes LRU order in recordUsage so active model is not evicted at 32 models", () => {
    const tracker = new AttributionTracker()
    for (let i = 0; i < 32; i += 1) {
      tracker.recordUsage("s1", { input: 10, steps: 1 }, { providerID: "p", modelID: `m-${String(i)}` })
    }
    // Touch m-0 again
    tracker.recordUsage("s1", { input: 20, steps: 1 }, { providerID: "p", modelID: "m-0" })
    // Add 33rd model
    tracker.recordUsage("s1", { input: 10, steps: 1 }, { providerID: "p", modelID: "m-32" })

    const keys = tracker.getModelUsages("s1").map((b) => b.key)
    expect(keys).toContain("p/m-0")
    expect(keys).not.toContain("p/m-1")
  })

  it("LG-08: defers forget(child) when a parent has an in-flight unattached subagent dispatch", () => {
    const tracker = new AttributionTracker()
    const dispatchID = tracker.recordSubagent("parent", { agent: "explore", inFlight: true })
    tracker.recordModel("child-unattached", { providerID: "openai", modelID: "gpt-4o" })
    tracker.recordUsage("child-unattached", { input: 500, steps: 1 })

    // Child forgets before tool.after attaches childSessionID
    tracker.forget("child-unattached")

    expect(tracker.getModel("child-unattached")?.modelID).toBe("gpt-4o")
    expect(tracker.getModelUsages("child-unattached")).toHaveLength(1)

    tracker.attachSubagentSession("parent", dispatchID, "child-unattached")
    tracker.removeSubagents("parent", [dispatchID])
    expect(tracker.getModel("child-unattached")).toBeUndefined()
  })

  it("LG-09: does not consume unattributed switched-model usage buckets when includeSwitchedModels is false", async () => {
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        includeSwitchedModels: false,
        showTokenUsage: true,
      },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "model-a", providerID: "p" },
    })
    h.attribution.recordUsage("s1", { input: 1000, steps: 1 })

    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "model-b", providerID: "p" },
    })
    h.attribution.recordUsage("s1", { input: 200, steps: 1 })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "b1",
      input: { command: 'git commit -m "only b"' },
    }
    await h.emitBefore(cmdEvent)
    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "b1",
      input: cmdEvent.input,
      status: "completed",
      result: { stdout: "[master 1234567] only b" },
    })

    const remainingKeys = h.tracker.getModelUsages("s1").map((b) => b.key)
    expect(remainingKeys).toContain("p/model-a")
    expect(remainingKeys).not.toContain("p/model-b")
  })

  it("LG-10: deletes model usage bucket when remaining tokens and cost are zero even if steps > 0", () => {
    const tracker = new AttributionTracker()
    const model = { providerID: "p", modelID: "m1" }
    tracker.recordUsage("s1", { input: 100, output: 50, costUsd: 0, steps: 3 }, model)
    tracker.consumeModelUsage("s1", "p/m1", {
      input: 100,
      output: 50,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0,
      steps: 1,
    })

    expect(tracker.getModelUsages("s1")).toHaveLength(0)
  })

  it("LG-11: adds catalog cost for unpriced steps mixed with natively priced steps in the same model bucket", async () => {
    const catalog: PricedModelEntry[] = [
      {
        providerID: "anthropic",
        id: "claude-sonnet-4",
        name: "Claude Sonnet 4",
        tiers: [{ input: 10, output: 0, cacheRead: 0, cacheWrite: 0 }], // $10 / 1M input = $0.01 per 1k
      },
    ]
    const h = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        showTokenUsage: true,
        showCost: true,
      },
      readPricedModels: () => Promise.resolve(catalog),
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { id: "claude-sonnet-4", providerID: "anthropic" },
    })
    // Step 1: natively priced $0.10
    h.attribution.recordUsage("s1", { input: 1000, costUsd: 0.1, steps: 1 })
    // Step 2: unpriced 10_000 input tokens -> catalog adds $0.10 -> total should be $0.20
    h.attribution.recordUsage("s1", { input: 10_000, costUsd: 0, steps: 1 })

    const cmdEvent: ToolBeforeEvent = {
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "b1",
      input: { command: 'git commit -m "mixed cost"' },
    }
    await h.emitBefore(cmdEvent)
    expect((cmdEvent.input as { command: string }).command).toContain("$0.20")
  })

  it("LG-12: detects cost-only reset in computeFallbackUsage when token counts are zero", () => {
    const tracker = new AttributionTracker()
    const prev: UsageLedger = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 5.0, steps: 1 }
    tracker.consumeModelUsage("s1", "", prev, true, prev)

    const next: UsageLedger = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 1.25, steps: 1 }
    const delta = tracker.computeFallbackUsage("s1", next)
    expect(delta.costUsd).toBe(1.25)
  })
})
