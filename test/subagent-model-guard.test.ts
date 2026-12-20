import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { listAvailableModels } from "../src/rpc-handlers.ts"
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  subagentModelGuardSettingsFor,
  type SubagentModelGuardSettings,
} from "../src/shared/settings.ts"
import {
  buildDisallowedModelError,
  createSubagentModelGuard,
  formatAllowedModelsNotice,
  isModelAllowed,
} from "../src/subagent-model-guard/index.ts"

function createMockContext(opts?: {
  readonly agentModels?: Record<string, { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined>
  readonly sessionModels?: Record<string, { readonly providerID: string; readonly id: string } | undefined>
  readonly ownedSessionIDs?: ReadonlySet<string>
  readonly listedModels?: readonly unknown[]
}) {
  const synthetic = vi.fn().mockResolvedValue(undefined)
  const ctx = {
    location: { directory: "/repo" },
    session: {
      synthetic,
      get: vi.fn().mockImplementation(({ sessionID }: { readonly sessionID: string }) => {
        if (opts?.ownedSessionIDs !== undefined && !opts.ownedSessionIDs.has(sessionID)) {
          return Promise.reject(new Error("not owned"))
        }
        const model = opts?.sessionModels?.[sessionID]
        return Promise.resolve({
          location: { directory: "/repo" },
          data: {
            id: sessionID,
            directory: "/repo",
            ...(model !== undefined ? { model } : {}),
          },
        })
      }),
    },
    agent: {
      get: vi.fn().mockImplementation(({ agentID }: { readonly agentID: string }) => {
        const model = opts?.agentModels?.[agentID]
        return Promise.resolve({
          data: {
            id: agentID,
            ...(model !== undefined ? { model } : {}),
          },
        })
      }),
    },
    model: {
      list: vi.fn().mockResolvedValue({ data: opts?.listedModels ?? [] }),
    },
  } as unknown as Plugin.Context

  return { ctx, synthetic }
}

describe("subagent-model-guard pure helpers", () => {
  it("matches exact models, case-insensitively, and covers #variant when base model is allowed", () => {
    const allowed = ["openai/gpt-5.4-mini", "anthropic/claude-haiku-4-5#low"]
    expect(isModelAllowed("openai/gpt-5.4-mini", allowed)).toBe(true)
    expect(isModelAllowed("OpenAI/GPT-5.4-Mini", allowed)).toBe(true)
    expect(isModelAllowed("openai/gpt-5.4-mini#high", allowed)).toBe(true)
    expect(isModelAllowed("anthropic/claude-haiku-4-5#low", allowed)).toBe(true)
    expect(isModelAllowed("anthropic/claude-haiku-4-5#high", allowed)).toBe(false)
    expect(isModelAllowed("anthropic/claude-haiku-4-5", allowed)).toBe(false)
    expect(isModelAllowed("anthropic/claude-opus-4-6", allowed)).toBe(false)
    expect(isModelAllowed("", allowed)).toBe(false)
  })

  it("formats initial vs updated notice and error messages clearly", () => {
    const allowed = ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"]
    expect(formatAllowedModelsNotice(allowed, false)).toContain("[Subagent Model Policy]")
    expect(formatAllowedModelsNotice(allowed, true)).toContain("[Subagent Model Policy Updated]")
    expect(buildDisallowedModelError("anthropic/claude-opus-4-6", allowed)).toContain("anthropic/claude-opus-4-6")
    expect(buildDisallowedModelError("anthropic/claude-opus-4-6", allowed)).toContain("- openai/gpt-5.4-mini")
    expect(buildDisallowedModelError(undefined, allowed)).toContain("no `model` was specified")
  })

  it("normalizes settings with default OFF and deduplicates allowedModels", () => {
    expect(DEFAULT_SETTINGS.subagentModelGuard).toEqual({ enabled: false, allowedModels: [] })
    const normalized = normalizeSettings({
      subagentModelGuard: {
        enabled: true,
        allowedModels: [" openai/gpt-5.4-mini ", "", "OPENAI/GPT-5.4-MINI", "google/gemini-2.5-flash", 123],
      },
    })
    expect(normalized.subagentModelGuard).toEqual({
      enabled: true,
      allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
    })
    expect(subagentModelGuardSettingsFor({ ...normalized, enabled: false }).enabled).toBe(false)
  })
})

describe("createSubagentModelGuard", () => {
  it("is a complete no-op when disabled or when allowlist is empty", async () => {
    const { ctx, synthetic } = createMockContext()
    const roles = { isSubagent: vi.fn().mockResolvedValue(false), forget: vi.fn() }
    let config: SubagentModelGuardSettings = { enabled: false, allowedModels: ["openai/gpt-5.4-mini"] }
    const guard = createSubagentModelGuard({ ctx, roles, readSettings: () => Promise.resolve(config) })

    await guard.triggerPrompt("ses_main")
    expect(synthetic).not.toHaveBeenCalled()
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_main",
        input: { agent: "general", model: "anthropic/claude-opus-4-6" },
      }),
    ).resolves.toBeUndefined()

    config = { enabled: true, allowedModels: [] }
    await guard.triggerPrompt("ses_main")
    expect(synthetic).not.toHaveBeenCalled()
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_main",
        input: { agent: "general", model: "anthropic/claude-opus-4-6" },
      }),
    ).resolves.toBeUndefined()
  })

  it("injects append-only tail notice once per allowlist version on main sessions only", async () => {
    const { ctx, synthetic } = createMockContext()
    const roles = {
      isSubagent: vi.fn().mockImplementation((id: string) => Promise.resolve(id === "ses_sub")),
      forget: vi.fn(),
    }
    let config: SubagentModelGuardSettings = {
      enabled: true,
      allowedModels: ["openai/gpt-5.4-mini"],
    }
    const guard = createSubagentModelGuard({ ctx, roles, readSettings: () => Promise.resolve(config) })

    // Subagent session is never notified
    await guard.triggerPrompt("ses_sub")
    expect(synthetic).not.toHaveBeenCalled()

    // First main prompt injects initial notice
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(1)
    expect(synthetic.mock.calls[0]?.[0]).toMatchObject({
      sessionID: "ses_main",
      delivery: "steer",
      resume: false,
      metadata: { subagentModelGuard: true },
    })
    expect(String((synthetic.mock.calls[0]?.[0] as { text?: string } | undefined)?.text)).toContain("[Subagent Model Policy]")

    // Subsequent prompt with unchanged allowlist does NOT re-inject (preserves prompt cache)
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(1)

    // Updating allowlist mid-session injects ONE updated tail notice
    config = { enabled: true, allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"] }
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(2)
    expect(String((synthetic.mock.calls[1]?.[0] as { text?: string } | undefined)?.text)).toContain("[Subagent Model Policy Updated]")

    // Forgetting session resets tracking
    guard.forget("ses_main")
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(3)
    expect(String((synthetic.mock.calls[2]?.[0] as { text?: string } | undefined)?.text)).toContain("[Subagent Model Policy]")
  })

  it("enforces allowlist in execute.before without mutating input", async () => {
    const { ctx } = createMockContext({
      agentModels: {
        fast: { providerID: "google", id: "gemini-2.5-flash" },
        expensive: { providerID: "anthropic", id: "claude-opus-4-6" },
      },
      sessionModels: {
        ses_allowed_parent: { providerID: "openai", id: "gpt-5.4-mini" },
        ses_blocked_parent: { providerID: "anthropic", id: "claude-opus-4-6" },
      },
    })
    const roles = { isSubagent: vi.fn().mockResolvedValue(false), forget: vi.fn() }
    const guard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () => Promise.resolve({
        enabled: true,
        allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
      }),
    })

    // Non-subagent tools are ignored
    await expect(
      guard.handleToolBefore({ tool: "bash", sessionID: "ses_blocked_parent", input: { command: "ls" } }),
    ).resolves.toBeUndefined()

    // Explicit allowed model (with variant) passes
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_blocked_parent",
        input: { agent: "general", model: "openai/gpt-5.4-mini#high" },
      }),
    ).resolves.toBeUndefined()

    // Explicit disallowed model is rejected and input is NOT mutated
    const badInput = { agent: "general", model: "anthropic/claude-opus-4-6" }
    await expect(
      guard.handleToolBefore({ tool: "subagent", sessionID: "ses_allowed_parent", input: badInput }),
    ).rejects.toThrow(/claude-opus-4-6[\s\S]*openai\/gpt-5\.4-mini[\s\S]*google\/gemini-2\.5-flash/)
    expect(badInput.model).toBe("anthropic/claude-opus-4-6")

    // Resuming an existing child session without overriding model passes
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_blocked_parent",
        input: { sessionID: "ses_child_1", prompt: "continue" },
      }),
    ).resolves.toBeUndefined()

    // Omitting model checks agent.model first
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_blocked_parent",
        input: { agent: "fast", prompt: "go" },
      }),
    ).resolves.toBeUndefined()
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_allowed_parent",
        input: { agent: "expensive", prompt: "go" },
      }),
    ).rejects.toThrow(/claude-opus-4-6/)

    // Agent without configured model falls back to parent session model
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_allowed_parent",
        input: { agent: "general", prompt: "go" },
      }),
    ).resolves.toBeUndefined()
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_blocked_parent",
        input: { agent: "general", prompt: "go" },
      }),
    ).rejects.toThrow(/claude-opus-4-6/)
  })
})

describe("listAvailableModels", () => {
  it("normalizes, filters disabled, deduplicates, and sorts connected models", async () => {
    const { ctx } = createMockContext({
      listedModels: [
        { providerID: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini", enabled: true },
        { providerID: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5", enabled: true },
        { providerID: "openai", id: "gpt-5.4-mini", name: "Duplicate", enabled: true },
        { providerID: "google", id: "gemini-disabled", name: "Disabled", enabled: false },
        { providerID: "google", modelID: "gemini-2.5-flash", name: "" },
      ],
    })
    const models = await listAvailableModels(ctx)
    expect(models).toEqual([
      { providerID: "anthropic", id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
      { providerID: "google", id: "gemini-2.5-flash", name: "gemini-2.5-flash" },
      { providerID: "openai", id: "gpt-5.4-mini", name: "GPT-5.4 Mini" },
    ])
  })
})
