import type { Plugin } from "@opencode/plugin"
import { describe, expect, it, vi } from "vitest"

import { extractModelVariants, listAvailableModels } from "../src/rpc-handlers.ts"
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  subagentModelGuardSettingsFor,
  type SubagentModelGuardSettings,
} from "../src/shared/settings.ts"
import {
  buildDisallowedModelError,
  createSubagentModelGuard,
  diffModelLists,
  formatAllowedModelsNotice,
  isModelAllowed,
  parseAllowedModelsFromPolicyText,
} from "../src/subagent-model-guard/index.ts"

function createMockContext(opts?: {
  readonly agentModels?: Record<string, { readonly providerID: string; readonly id: string; readonly variant?: string } | undefined>
  readonly sessionModels?: Record<string, { readonly providerID: string; readonly id: string } | undefined>
  readonly ownedSessionIDs?: ReadonlySet<string>
  readonly listedModels?: readonly unknown[]
  readonly contextMessages?: Record<string, readonly unknown[] | undefined>
}) {
  const synthetic = vi.fn().mockResolvedValue(undefined)
  const ctx = {
    location: { directory: "/repo" },
    session: {
      synthetic,
      context: vi.fn().mockImplementation(({ sessionID }: { readonly sessionID: string }) =>
        Promise.resolve(opts?.contextMessages?.[sessionID] ?? []),
      ),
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

  it("diffs added and removed models and formats removal/update notices clearly", () => {
    const diff = diffModelLists(["openai/gpt-5.4-mini", "google/gemini-2.5-flash"], ["openai/gpt-5.4-mini", "anthropic/claude-haiku-4-5"])
    expect(diff).toEqual({
      added: ["anthropic/claude-haiku-4-5"],
      removed: ["google/gemini-2.5-flash"],
    })

    const initial = formatAllowedModelsNotice(["openai/gpt-5.4-mini"], false, {
      removedUnavailable: ["google/delisted-model"],
    })
    expect(initial).toContain("[Subagent Model Policy]")
    expect(initial).toContain("Removed unavailable models: `google/delisted-model` (unavailable in provider)")

    const updated = formatAllowedModelsNotice(["anthropic/claude-haiku-4-5"], true, {
      added: ["anthropic/claude-haiku-4-5"],
      removed: ["openai/gpt-5.4-mini"],
      removedUnavailable: ["google/delisted-model"],
    })
    expect(updated).toContain("[Subagent Model Policy Updated]")
    expect(updated).toContain("Removed: `openai/gpt-5.4-mini`, `google/delisted-model` (unavailable in provider)")
    expect(updated).toContain("Added: `anthropic/claude-haiku-4-5`")

    expect(buildDisallowedModelError("anthropic/claude-opus-4-6", ["openai/gpt-5.4-mini"])).toContain("anthropic/claude-opus-4-6")
    expect(buildDisallowedModelError(undefined, ["openai/gpt-5.4-mini"])).toContain("no `model` was specified")
    expect(buildDisallowedModelError("google/delisted-model", [], ["google/delisted-model"])).toContain(
      "no allowed subagent models are currently available",
    )
  })

  it("normalizes settings with default OFF guard, default ON pruneUnavailableModels, and deduplicates allowedModels", () => {
    expect(DEFAULT_SETTINGS.subagentModelGuard).toEqual({
      enabled: false,
      allowedModels: [],
      pruneUnavailableModels: true,
    })
    const normalized = normalizeSettings({
      subagentModelGuard: {
        enabled: true,
        allowedModels: [" openai/gpt-5.4-mini ", "", "OPENAI/GPT-5.4-MINI", "google/gemini-2.5-flash", 123],
        pruneUnavailableModels: false,
      },
    })
    expect(normalized.subagentModelGuard).toEqual({
      enabled: true,
      allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
      pruneUnavailableModels: false,
    })
    expect(subagentModelGuardSettingsFor({ ...normalized, enabled: false }).enabled).toBe(false)
  })
})

describe("createSubagentModelGuard", () => {
  it("is a complete no-op when disabled or when allowlist is empty", async () => {
    const { ctx, synthetic } = createMockContext()
    const roles = { isSubagent: vi.fn().mockResolvedValue(false), forget: vi.fn() }
    let config: SubagentModelGuardSettings = {
      enabled: false,
      allowedModels: ["openai/gpt-5.4-mini"],
      pruneUnavailableModels: true,
    }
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

    config = { enabled: true, allowedModels: [], pruneUnavailableModels: true }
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

  it("injects append-only tail notice once per allowlist version and explicitly reports additions, removals, and disabling", async () => {
    const { ctx, synthetic } = createMockContext()
    const roles = {
      isSubagent: vi.fn().mockImplementation((id: string) => Promise.resolve(id === "ses_sub")),
      forget: vi.fn(),
    }
    let config: SubagentModelGuardSettings = {
      enabled: true,
      allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
      pruneUnavailableModels: true,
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

    // Removing one model and adding another mid-session explicitly reports both Removed and Added
    config = {
      enabled: true,
      allowedModels: ["openai/gpt-5.4-mini", "anthropic/claude-haiku-4-5"],
      pruneUnavailableModels: true,
    }
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(2)
    const updateText = String((synthetic.mock.calls[1]?.[0] as { text?: string } | undefined)?.text)
    expect(updateText).toContain("[Subagent Model Policy Updated]")
    expect(updateText).toContain("Removed: `google/gemini-2.5-flash`")
    expect(updateText).toContain("Added: `anthropic/claude-haiku-4-5`")

    // Disabling guard mid-session appends a single disabled notice
    config = { ...config, enabled: false }
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(3)
    expect(String((synthetic.mock.calls[2]?.[0] as { text?: string } | undefined)?.text)).toContain("has been disabled")

    // Re-enabling starts fresh
    config = { ...config, enabled: true }
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(4)
    expect(String((synthetic.mock.calls[3]?.[0] as { text?: string } | undefined)?.text)).toContain("[Subagent Model Policy]")
  })

  it("auto-prunes delisted provider models by default and announces removal in tail notice", async () => {
    let available = ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"]
    const { ctx, synthetic } = createMockContext()
    const roles = { isSubagent: vi.fn().mockResolvedValue(false), forget: vi.fn() }
    let config: SubagentModelGuardSettings = {
      enabled: true,
      allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
      pruneUnavailableModels: true,
    }
    const guard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () => Promise.resolve(config),
      listAvailableModelRefs: () => Promise.resolve(available),
    })

    // Initially both models are available
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(1)
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_main",
        input: { agent: "general", model: "google/gemini-2.5-flash" },
      }),
    ).resolves.toBeUndefined()

    // Repeated checks within TTL reuse cached available models without re-fetching
    const listSpy = vi.fn().mockImplementation(() => Promise.resolve(available))
    const cachedGuard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () => Promise.resolve(config),
      listAvailableModelRefs: listSpy,
      availableModelsTtlMs: 10_000,
    })
    await cachedGuard.handleToolBefore({
      tool: "subagent",
      sessionID: "ses_main",
      input: { agent: "general", model: "openai/gpt-5.4-mini" },
    })
    await cachedGuard.handleToolBefore({
      tool: "subagent",
      sessionID: "ses_main",
      input: { agent: "general", model: "google/gemini-2.5-flash" },
    })
    expect(listSpy).toHaveBeenCalledTimes(1)

    // Provider delists google/gemini-2.5-flash mid-session and event invalidates cache
    available = ["openai/gpt-5.4-mini"]
    guard.invalidateAvailableModels()
    await guard.triggerPrompt("ses_main")
    expect(synthetic).toHaveBeenCalledTimes(2)
    const prunedNotice = String((synthetic.mock.calls[1]?.[0] as { text?: string } | undefined)?.text)
    expect(prunedNotice).toContain("[Subagent Model Policy Updated]")
    expect(prunedNotice).toContain("Removed: `google/gemini-2.5-flash` (unavailable in provider)")

    // execute.before now rejects the delisted model
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_main",
        input: { agent: "general", model: "google/gemini-2.5-flash" },
      }),
    ).rejects.toThrow(/gemini-2\.5-flash/)

    // When pruneUnavailableModels is disabled, the delisted model is kept in allowlist
    config = { ...config, pruneUnavailableModels: false }
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_main",
        input: { agent: "general", model: "google/gemini-2.5-flash" },
      }),
    ).resolves.toBeUndefined()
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
        pruneUnavailableModels: true,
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
  it("re-emits fresh policy notice on next prompt after forget (e.g. session.compaction.ended)", async () => {
    const { ctx, synthetic } = createMockContext()
    const roles = {
      isSubagent: vi.fn().mockResolvedValue(false),
      forget: vi.fn(),
    }
    const guard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5.4-mini"],
          pruneUnavailableModels: false,
        }),
    })

    await guard.triggerPrompt("ses_compact")
    expect(synthetic).toHaveBeenCalledTimes(1)
    const firstArg = synthetic.mock.calls[0]?.[0] as { text?: string } | undefined
    expect(firstArg?.text).toContain("[Subagent Model Policy]")

    await guard.triggerPrompt("ses_compact")
    expect(synthetic).toHaveBeenCalledTimes(1)

    guard.forget("ses_compact")
    await guard.triggerPrompt("ses_compact")
    expect(synthetic).toHaveBeenCalledTimes(2)
    const secondArg = synthetic.mock.calls[1]?.[0] as { text?: string } | undefined
    expect(secondArg?.text).toContain("[Subagent Model Policy]")
    expect(secondArg?.text).not.toContain("[Subagent Model Policy Updated]")
  })

  it("invalidateAvailableModels 期间在途的旧 RPC 结果不会回填缓存", async () => {
    let call = 0
    let resolveFirst!: (refs: readonly string[]) => void
    let markFirstStarted!: () => void
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve
    })
    const firstRefs = new Promise<readonly string[]>((resolve) => {
      resolveFirst = resolve
    })
    const { ctx } = createMockContext({})
    const guard = createSubagentModelGuard({
      ctx,
      roles: { isSubagent: () => Promise.resolve(false), forget: () => undefined },
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5.4-mini", "anthropic/claude-haiku-4-5"],
          pruneUnavailableModels: true,
        }),
      availableModelsTtlMs: 10_000,
      listAvailableModelRefs: () => {
        call += 1
        if (call === 1) {
          markFirstStarted()
          return firstRefs
        }
        return Promise.resolve(["anthropic/claude-haiku-4-5"])
      },
    })

    const first = guard.handleToolBefore({
      tool: "subagent",
      sessionID: "ses_race",
      input: { model: "openai/gpt-5.4-mini" },
    })
    await firstStarted
    guard.invalidateAvailableModels()
    resolveFirst(["openai/gpt-5.4-mini"])
    await first

    // 第二次必须重新查询而不是命中被旧 RPC 回填的缓存
    await expect(
      guard.handleToolBefore({
        tool: "subagent",
        sessionID: "ses_race",
        input: { model: "openai/gpt-5.4-mini" },
      }),
    ).rejects.toThrow("not in the allowed")
    expect(call).toBe(2)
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

  it("extracts reasoning effort variants from OpenCode v2 arrays, string arrays, and maps", async () => {
    expect(
      extractModelVariants([
        { id: "low" },
        { id: "medium" },
        { id: "LOW" },
        { id: "disabled-one", disabled: true },
        { id: "bad#hash" },
        { id: "high" },
      ]),
    ).toEqual(["low", "medium", "high"])
    expect(extractModelVariants(["minimal", "max", "MAX"])).toEqual(["minimal", "max"])
    expect(
      extractModelVariants({
        low: { reasoningEffort: "low" },
        skip: { disabled: true },
        high: { reasoningEffort: "high" },
      }),
    ).toEqual(["low", "high"])

    const { ctx } = createMockContext({
      listedModels: [
        {
          providerID: "openai",
          id: "gpt-5.4",
          name: "GPT-5.4",
          enabled: true,
          variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        },
        {
          providerID: "google",
          id: "gemini-2.5-flash",
          name: "Gemini Flash",
          enabled: true,
          variants: [],
        },
      ],
    })
    const models = await listAvailableModels(ctx)
    expect(models).toEqual([
      { providerID: "google", id: "gemini-2.5-flash", name: "Gemini Flash" },
      { providerID: "openai", id: "gpt-5.4", name: "GPT-5.4", variants: ["low", "medium", "high"] },
    ])
  })

  it("exposes the raw injected prompt text as description via unified sendSyntheticPrompt (never an opaque label)", async () => {
    const { ctx, synthetic } = createMockContext()
    const guard = createSubagentModelGuard({
      ctx,
      roles: { isSubagent: () => Promise.resolve(false), forget: vi.fn() },
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5.4-mini"],
          pruneUnavailableModels: false,
        }),
    })
    await guard.triggerPrompt("ses_raw_desc")
    expect(synthetic).toHaveBeenCalledTimes(1)
    const call = synthetic.mock.calls[0]?.[0] as { readonly text?: string; readonly description?: string } | undefined
    expect(call?.text).toContain("[Subagent Model Policy]")
    expect(call?.description).toBe(call?.text?.trimEnd())
    expect(call?.description).not.toBe("subagent-model-guard")
  })

  it("hydrates previously sent policy from session context after plugin restart (structured and legacy) without re-sending", async () => {
    const legacyText = formatAllowedModelsNotice(["openai/gpt-5.4-mini", "google/gemini-2.5-flash"], false)
    expect(parseAllowedModelsFromPolicyText(legacyText)).toEqual(["openai/gpt-5.4-mini", "google/gemini-2.5-flash"])

    const { ctx, synthetic } = createMockContext({
      contextMessages: {
        ses_structured: [
          {
            type: "synthetic",
            text: formatAllowedModelsNotice(["openai/gpt-5.4-mini"], false),
            metadata: {
              subagentModelGuard: true,
              subagentModelGuardHash: "openai/gpt-5.4-mini",
              subagentModelGuardAllowed: ["openai/gpt-5.4-mini"],
            },
          },
        ],
        ses_legacy: [
          {
            type: "synthetic",
            text: legacyText,
            metadata: { subagentModelGuard: true },
          },
        ],
        ses_after_compaction: [
          {
            type: "synthetic",
            text: legacyText,
            metadata: { subagentModelGuard: true },
          },
          { type: "compaction", status: "completed" },
        ],
      },
    })
    const roles = { isSubagent: () => Promise.resolve(false), forget: vi.fn() }

    const guardStructured = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () =>
        Promise.resolve({ enabled: true, allowedModels: ["openai/gpt-5.4-mini"], pruneUnavailableModels: false }),
    })
    await guardStructured.triggerPrompt("ses_structured")
    expect(synthetic).toHaveBeenCalledTimes(0)

    const guardLegacy = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5.4-mini", "google/gemini-2.5-flash"],
          pruneUnavailableModels: false,
        }),
    })
    await guardLegacy.triggerPrompt("ses_legacy")
    expect(synthetic).toHaveBeenCalledTimes(0)

    // 压缩之后旧策略已失效，重启后仍需补发一次
    await guardLegacy.triggerPrompt("ses_after_compaction")
    expect(synthetic).toHaveBeenCalledTimes(1)
  })

  it("keeps lastKnownBaseSet on transient model.list failure after invalidateAvailableModels instead of re-sending policy", async () => {
    const { ctx, synthetic } = createMockContext()
    let call = 0
    const guard = createSubagentModelGuard({
      ctx,
      roles: { isSubagent: () => Promise.resolve(false), forget: vi.fn() },
      readSettings: () =>
        Promise.resolve({
          enabled: true,
          allowedModels: ["openai/gpt-5.4-mini", "fake/delisted"],
          pruneUnavailableModels: true,
        }),
      listAvailableModelRefs: () => {
        call += 1
        if (call === 1) return Promise.resolve(["openai/gpt-5.4-mini"])
        return Promise.resolve(undefined)
      },
    })

    await guard.triggerPrompt("ses_flaky_models")
    expect(synthetic).toHaveBeenCalledTimes(1)

    guard.invalidateAvailableModels()
    await guard.triggerPrompt("ses_flaky_models")
    expect(synthetic).toHaveBeenCalledTimes(1)
  })
})
