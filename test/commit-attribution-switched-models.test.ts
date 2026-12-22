import type { Plugin } from "@opencode/plugin"
import { describe, expect, it } from "vitest"

import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import {
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  type CommitAttributionSettings,
} from "../src/shared/coauthor.ts"
import { normalizeSettings } from "../src/shared/settings.ts"

type SessionInfo = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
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

async function makeHarness(settings: CommitAttributionSettings = DEFAULT_COMMIT_ATTRIBUTION_SETTINGS) {
  const beforeHooks: ((event: ToolBeforeEvent) => void | Promise<void>)[] = []
  const afterHooks: ((event: ToolAfterEvent) => void | Promise<void>)[] = []
  const modelHooks: ((event: ModelRequestEvent) => void | Promise<void>)[] = []
  const sessions = new Map<string, SessionInfo>()
  const state = { current: settings }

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
    readSettings: () => Promise.resolve(state.current),
  })

  return {
    attribution,
    tracker,
    settings: state,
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

describe("commit-attribution switched models", () => {
  it("defaults includeSwitchedModels to true in defaults and normalizeSettings", () => {
    expect(DEFAULT_COMMIT_ATTRIBUTION_SETTINGS.includeSwitchedModels).toBe(true)
    const normalized = normalizeSettings({})
    expect(normalized.commitAttribution.includeSwitchedModels).toBe(true)
    const disabled = normalizeSettings({ commitAttribution: { includeSwitchedModels: false } })
    expect(disabled.commitAttribution.includeSwitchedModels).toBe(false)
  })

  it("emits trailers for all models used since the last successful commit", async () => {
    const h = await makeHarness()
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "google", modelID: "gemini-2.5-pro" },
    })

    const commit1 = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: { command: 'git commit -m "feat: switch"' },
    })
    const cmd1 = (commit1.input as { command: string }).command
    expect(cmd1).toContain("Co-authored-by: opencode-claude-sonnet-4 <370742378+claude-moe[bot]@users.noreply.github.com>")
    expect(cmd1).toContain("Co-authored-by: opencode-gemini-2.5-pro <370713483+gemini-moe[bot]@users.noreply.github.com>")

    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: commit1.input,
      status: "completed",
    })

    const commit2 = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-2",
      input: { command: 'git commit -m "feat: follow-up"' },
    })
    const cmd2 = (commit2.input as { command: string }).command
    expect(cmd2).not.toContain("opencode-claude-sonnet-4")
    expect(cmd2).toContain("Co-authored-by: opencode-gemini-2.5-pro <370713483+gemini-moe[bot]@users.noreply.github.com>")
  })

  it("preserves switched model history when a commit fails", async () => {
    const h = await makeHarness()
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "google", modelID: "gemini-2.5-pro" },
    })

    const failed = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: { command: 'git commit -m "feat: fail"' },
    })
    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: failed.input,
      status: "error",
    })

    const retry = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-2",
      input: { command: 'git commit -m "feat: retry"' },
    })
    const cmd = (retry.input as { command: string }).command
    expect(cmd).toContain("opencode-claude-sonnet-4")
    expect(cmd).toContain("opencode-gemini-2.5-pro")
  })

  it("emits only the current model when includeSwitchedModels is false", async () => {
    const h = await makeHarness({
      ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
      includeSwitchedModels: false,
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "google", modelID: "gemini-2.5-pro" },
    })

    const commit = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: { command: 'git commit -m "feat: single"' },
    })
    const cmd = (commit.input as { command: string }).command
    expect(cmd).not.toContain("opencode-claude-sonnet-4")
    expect(cmd).toContain("opencode-gemini-2.5-pro")
  })

  it("retains a model switched during an in-flight commit for the next commit", async () => {
    const h = await makeHarness()
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "google", modelID: "gemini-2.5-pro" },
    })

    const commit1 = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: { command: 'git commit -m "feat: first"' },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "openai", modelID: "gpt-5" },
    })

    await h.emitAfter({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: commit1.input,
      status: "completed",
    })

    const commit2 = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-2",
      input: { command: 'git commit -m "feat: next"' },
    })
    const cmd2 = (commit2.input as { command: string }).command
    expect(cmd2).not.toContain("opencode-claude-sonnet-4")
    expect(cmd2).not.toContain("opencode-gemini-2.5-pro")
    expect(cmd2).toContain("opencode-gpt-5")
  })

  it("deduplicates repeated model switches within the same commit window", async () => {
    const h = await makeHarness()
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "google", modelID: "gemini-2.5-pro" },
    })
    h.emitModel({
      sessionID: "s1",
      agent: "build",
      kind: "primary",
      model: { providerID: "anthropic", modelID: "claude-sonnet-4" },
    })

    const commit = await h.emitBefore({
      tool: "bash",
      sessionID: "s1",
      agent: "build",
      id: "call-1",
      input: { command: 'git commit -m "feat: dedupe"' },
    })
    const cmd = (commit.input as { command: string }).command
    const claudeMatches = cmd.match(/opencode-claude-sonnet-4/g) ?? []
    const geminiMatches = cmd.match(/opencode-gemini-2.5-pro/g) ?? []
    expect(claudeMatches).toHaveLength(1)
    expect(geminiMatches).toHaveLength(1)
  })
})
