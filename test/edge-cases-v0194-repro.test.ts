import type { Plugin } from "@opencode/plugin"
import { describe, expect, it } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { calculateCostFromPricing } from "../src/commit-attribution/pricing.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import { DEFAULT_QUOTA_ADAPTERS } from "../src/quota/adapters.ts"
import { createQuotaService } from "../src/quota/index.ts"
import {
  DEFAULT_COAUTHOR_EMAIL,
  DEFAULT_COAUTHOR_RULES,
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  buildCoauthorTrailers,
  resolveCoauthorEmail,
  type CommitAttributionSettings,
} from "../src/shared/coauthor.ts"
import {
  filterVisibleQuotaPlans,
  mergeQuotaPlans,
  normalizeUsageLimitsToPlans,
  type QuotaPlanSnapshot,
} from "../src/shared/quota.ts"
import { listSubagents } from "../src/stats.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"

type SessionInfo = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly reasoning?: number
    readonly cache?: { readonly read: number; readonly write: number }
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

async function makeAttributionHarness(options?: {
  readonly settings?: CommitAttributionSettings
  readonly sessions?: Record<string, SessionInfo>
  readonly directory?: string
  readonly readSettings?: () => Promise<CommitAttributionSettings>
}) {
  const beforeHooks: ((event: ToolBeforeEvent) => void | Promise<void>)[] = []
  const afterHooks: ((event: ToolAfterEvent) => void | Promise<void>)[] = []
  const modelHooks: ((event: ModelRequestEvent) => void | Promise<void>)[] = []
  const sessions = new Map<string, SessionInfo>(Object.entries(options?.sessions ?? {}))
  const settings = options?.settings ?? DEFAULT_COMMIT_ATTRIBUTION_SETTINGS

  const ctx = {
    directory: options?.directory,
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
    model: {
      list: () => Promise.resolve([]),
    },
  } as unknown as Plugin.Context

  const attribution = await createCommitAttribution({
    ctx,
    readSettings: options?.readSettings ?? (() => Promise.resolve(settings)),
    readLang: () => Promise.resolve("en"),
    readPricedModels: () => Promise.resolve([]),
  })

  return {
    attribution,
    sessions,
    emitModel: (event: ModelRequestEvent) => {
      for (const hook of modelHooks) void hook(event)
    },
    emitBefore: async (event: ToolBeforeEvent) => {
      for (const hook of beforeHooks) await hook(event)
      return event
    },
    emitAfter: async (event: ToolAfterEvent) => {
      for (const hook of afterHooks) await hook(event)
    },
  }
}

describe("v0.19.4 edge-case reproductions", () => {
  it("EC-01 [P0]: 链式提交部分失败（首条成功、次条失败）不得在下次提交重复计费或二次归因子代理", async () => {
    const h = await makeAttributionHarness({
      sessions: {
        parent: { agent: "build", model: { id: "claude-opus-4-6", providerID: "anthropic" } },
        child1: { parentID: "parent", agent: "explore", model: { id: "gemini-2.5-pro", providerID: "google" } },
      },
    })
    h.emitModel({
      sessionID: "parent",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })
    h.attribution.recordUsage("parent", { input: 10_000, output: 2_000, costUsd: 0.25, steps: 1 })

    await h.emitBefore({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "sub_1",
      input: { agent: "explore" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "sub_1",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "child1" } },
    })
    h.attribution.recordUsage("child1", { input: 5_000, output: 1_000, costUsd: 0.05, steps: 1 })

    const cmd1 = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_1",
      input: { command: 'git commit -m "A" && git commit -m "B"' },
    })
    expect((cmd1.input as { command: string }).command).toContain("AI-Usage:")
    expect((cmd1.input as { command: string }).command).toContain("opencode-subagent-gemini-2.5-pro")

    // A 成功（stdout 有 commit hash 行），B 失败导致整体 status === "error"
    await h.emitAfter({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_1",
      input: cmd1.input,
      status: "error",
      result: { output: "[main 1a2b3c4] A\n 1 file changed\nnothing to commit, working tree clean" },
    })

    // 下一次提交不应再次归因 child1 或重复计费 10K+5K
    const cmd2 = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_2",
      input: { command: 'git commit -m "C"' },
    })
    const rewritten2 = (cmd2.input as { command: string }).command
    expect(rewritten2).not.toContain("opencode-subagent-gemini-2.5-pro")
    expect(rewritten2).not.toContain("AI-Usage:")
  })

  it("EC-02 [P1]: 子代理仍在运行尚未返回 childSessionID 时父会话提交，不得永久丢弃该子代理", async () => {
    const h = await makeAttributionHarness({
      sessions: {
        parent: { agent: "build", model: { id: "claude-opus-4-6", providerID: "anthropic" } },
        child_late: { parentID: "parent", agent: "research", model: { id: "gemini-2.5-pro", providerID: "google" } },
      },
    })
    h.emitModel({
      sessionID: "parent",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })

    // 启动子代理，但尚未触发 execute.after
    await h.emitBefore({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "sub_inflight",
      input: { agent: "research" },
    })

    // 父会话在子代理返回前先提交一次
    const cmd1 = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_early",
      input: { command: 'git commit -m "early"' },
    })
    await h.emitAfter({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_early",
      input: cmd1.input,
      status: "completed",
    })

    // 子代理现在完成并绑定 childSessionID，同时记账真实用量
    await h.emitAfter({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "sub_inflight",
      input: { agent: "research" },
      status: "completed",
      result: { metadata: { sessionID: "child_late" } },
    })
    h.attribution.recordUsage("child_late", { input: 8_000, output: 1_500, costUsd: 0.12, steps: 1 })

    // 父会话下一次提交必须包含这个子代理的真实模型与用量
    const cmd2 = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_next",
      input: { command: 'git commit -m "with subagent"' },
    })
    const rewritten2 = (cmd2.input as { command: string }).command
    expect(rewritten2).toContain("opencode-subagent-gemini-2.5-pro")
    expect(rewritten2).toContain("AI-Usage:")
  })

  it("EC-03 [P1]: 重叠的 fallback 提交不得双重累加 fallbackConsumed", () => {
    const tracker = new AttributionTracker()
    const snap100 = { input: 100, output: 20, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.1, steps: 1 }
    const d1 = tracker.computeFallbackUsage("s1", snap100)
    const d2 = tracker.computeFallbackUsage("s1", snap100)
    expect(d1.input).toBe(100)
    expect(d2.input).toBe(100)

    // 两次并发提交先后完成，均观察到同一快照 100
    tracker.consumeModelUsage("s1", "", d1, true, snap100)
    tracker.consumeModelUsage("s1", "", d2, true, snap100)

    // 后续累计到 150，净增量应为 50 而非 0
    const snap150 = { input: 150, output: 30, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.15, steps: 2 }
    const d3 = tracker.computeFallbackUsage("s1", snap150)
    expect(d3.input).toBe(50)
    expect(d3.output).toBe(10)
  })

  it("EC-04 [P1]: 孙代/嵌套子代理（父 -> 子 -> 孙）在父提交时必须递归归因并在提交后清理", async () => {
    const h = await makeAttributionHarness({
      sessions: {
        parent: { agent: "build", model: { id: "claude-opus-4-6", providerID: "anthropic" } },
        child: { parentID: "parent", agent: "lead", model: { id: "gemini-2.5-pro", providerID: "google" } },
        grandchild: { parentID: "child", agent: "worker", model: { id: "gpt-5", providerID: "openai" } },
      },
    })
    h.emitModel({
      sessionID: "parent",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })

    // parent -> child
    await h.emitBefore({ tool: "subagent", sessionID: "parent", agent: "build", id: "d1", input: { agent: "lead" } })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "d1",
      input: { agent: "lead" },
      status: "completed",
      result: { metadata: { sessionID: "child" } },
    })

    // child -> grandchild
    await h.emitBefore({ tool: "subagent", sessionID: "child", agent: "lead", id: "d2", input: { agent: "worker" } })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "child",
      agent: "lead",
      id: "d2",
      input: { agent: "worker" },
      status: "completed",
      result: { metadata: { sessionID: "grandchild" } },
    })
    h.attribution.recordUsage("grandchild", { input: 6_000, output: 1_000, costUsd: 0.08, steps: 1 })

    const cmd = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_nested",
      input: { command: 'git commit -m "nested"' },
    })
    const rewritten = (cmd.input as { command: string }).command
    expect(rewritten).toContain("opencode-subagent-gemini-2.5-pro")
    expect(rewritten).toContain("opencode-subagent-gpt-5")
    expect(rewritten).toContain("AI-Usage:")

    await h.emitAfter({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_nested",
      input: cmd.input,
      status: "completed",
    })
    expect(h.attribution.tracker.pendingSubagents("child")).toHaveLength(0)
  })

  it("EC-05 [P1]: git -C /other/repo 等跨仓库提交不得改写也不得消耗当前会话归因", async () => {
    const h = await makeAttributionHarness({
      directory: "/work/current-repo",
      sessions: {
        parent: { agent: "build", model: { id: "claude-opus-4-6", providerID: "anthropic" } },
      },
    })
    h.emitModel({
      sessionID: "parent",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })
    h.attribution.recordUsage("parent", { input: 4_000, output: 1_000, costUsd: 0.05, steps: 1 })

    const external = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_ext",
      input: { command: 'git -C /work/other-repo commit -m "external"' },
    })
    expect((external.input as { command: string }).command).toBe('git -C /work/other-repo commit -m "external"')
    await h.emitAfter({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_ext",
      input: external.input,
      status: "completed",
    })

    // 当前仓库的用量仍完整保留
    expect(h.attribution.tracker.getModelUsages("parent")).toHaveLength(1)

    // 同仓库子目录 -C . 仍然正常改写
    const local = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_local",
      input: { command: 'git -C . commit -m "local"' },
    })
    expect((local.input as { command: string }).command).toContain("Co-authored-by:")
  })

  it("EC-06 [P1/P2]: bash -c 与 pwsh -c 包装命令可正确解包改写，且 PowerShell 使用 '' 转义单引号并支持反引号转义", () => {
    const bashWrapped = rewriteGitCommitCommand(`bash -c 'git commit -m "hi"'`, [
      "Co-authored-by: opencode-claude <a@b.c>",
    ])
    expect(bashWrapped.changed).toBe(true)
    expect(bashWrapped.command).toContain("--trailer")

    const pwshWrapped = rewriteGitCommitCommand(`pwsh -c 'git commit -m "line1\`nline2"'`, [
      "Co-authored-by: opencode-o'neil <a@b.c>",
    ])
    expect(pwshWrapped.changed).toBe(true)
    expect(pwshWrapped.command).toContain("--trailer")

    const pwshDirect = rewriteGitCommitCommand(
      `git commit -m "line1\`nline2"`,
      ["Co-authored-by: opencode-o'neil <a@b.c>"],
      [],
      { shell: "powershell" },
    )
    expect(pwshDirect.changed).toBe(true)
    expect(pwshDirect.command).toContain("o''neil")
    expect(pwshDirect.command).not.toContain("'\\''")
  })

  it("EC-07 [P1]: pushEntry 合并已知花费与未知单价桶时不得抹掉已知 USD 花费", async () => {
    const h = await makeAttributionHarness({
      sessions: {
        parent: { agent: "build", model: { id: "claude-opus-4-6", providerID: "anthropic" } },
      },
    })
    // 两个同短名模型的不同 provider：一个带原生 USD 花费，一个价格未知
    h.attribution.recordUsage(
      "parent",
      { input: 10_000, output: 2_000, costUsd: 0.5, steps: 1 },
      { providerID: "anthropic", modelID: "claude-opus-4-6" },
    )
    h.attribution.recordUsage(
      "parent",
      { input: 5_000, output: 1_000, costUsd: 0, steps: 1 },
      { providerID: "custom-relay", modelID: "claude-opus-4-6" },
    )

    const cmd = await h.emitBefore({
      tool: "shell",
      sessionID: "parent",
      agent: "build",
      id: "sh_cost",
      input: { command: 'git commit -m "cost"' },
    })
    const rewritten = (cmd.input as { command: string }).command
    expect(rewritten).toContain("$0.50")
  })

  it("EC-08 [P1]: calculateCostFromPricing 支持无 contextSize 基础档与按每步均摊上下文判定阶梯档", () => {
    const tiers = [
      { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
      { contextSize: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 },
    ]
    // 10K 单步上下文应命中基础档 $3/1M，而不是 $6/1M
    const costSmall = calculateCostFromPricing(
      { input: 10_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      tiers,
    )
    expect(costSmall).toBeCloseTo(0.03, 6)

    // 10 步 × 25K = 250K 累计输入（每步仅 25K <= 200K），应命中基础档 $3/1M = $0.75，而非 $1.50
    const costMultiStep = calculateCostFromPricing(
      { input: 250_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 10 },
      tiers,
    )
    expect(costMultiStep).toBeCloseTo(0.75, 6)
  })

  it("EC-09 [P2]: await 期间触发 forget(sessionID) 后不得写入僵尸 subagent/commit 条目", async () => {
    let releaseSettings!: (s: CommitAttributionSettings) => void
    const h = await makeAttributionHarness({
      readSettings: () =>
        new Promise<CommitAttributionSettings>((resolve) => {
          releaseSettings = resolve
        }),
    })

    const pendingSub = h.emitBefore({
      tool: "subagent",
      sessionID: "s_race",
      agent: "build",
      id: "call_race",
      input: { agent: "explore" },
    })

    // 在 readSettings 返回前删除会话
    h.attribution.forget("s_race")
    releaseSettings(DEFAULT_COMMIT_ATTRIBUTION_SETTINGS)
    await pendingSub

    expect(h.attribution.tracker.pendingSubagents("s_race")).toHaveLength(0)
  })

  it("EC-10 [P2]: 兼容 subagentType/agentId/childSessionID 驼峰字段与顶层 result.sessionID", async () => {
    const h = await makeAttributionHarness({
      sessions: {
        parent: { agent: "build", model: { id: "claude-opus-4-6", providerID: "anthropic" } },
        child_camel: { parentID: "parent", agent: "explorer", model: { id: "gemini-2.5-pro", providerID: "google" } },
      },
    })
    await h.emitBefore({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "call_camel",
      input: { subagentType: "explorer" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "parent",
      agent: "build",
      id: "call_camel",
      input: { subagentType: "explorer" },
      status: "completed",
      result: { sessionID: "child_camel" },
    })
    const pending = h.attribution.tracker.pendingSubagents("parent")
    expect(pending).toHaveLength(1)
    expect(pending[0]?.childSessionID).toBe("child_camel")
  })

  it("EC-11 [P2]: resolveCoauthorEmail 优先模型基名且阻止子串误判；buildCoauthorTrailers 大小写不敏感去重", () => {
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "nvidia/qwen-2.5", DEFAULT_COAUTHOR_EMAIL)).toBe(
      "370771971+qwen-moe[bot]@users.noreply.github.com",
    )
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "ibm/llama-3", DEFAULT_COAUTHOR_EMAIL)).toBe(
      "370981290+llama-moegirl[bot]@users.noreply.github.com",
    )
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "o10-experimental", DEFAULT_COAUTHOR_EMAIL)).toBe(
      DEFAULT_COAUTHOR_EMAIL,
    )
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "sunbeam-1", DEFAULT_COAUTHOR_EMAIL)).toBe(
      DEFAULT_COAUTHOR_EMAIL,
    )

    const trailers = buildCoauthorTrailers(
      DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
      { modelID: "claude-opus-4-6" },
      [],
      [{ modelID: "Claude-Opus-4-6" }],
    )
    expect(trailers).toHaveLength(1)
  })

  it("EC-12 [P2]: computeFallbackUsage 在会话累计用量回落/重置时自动复位基线", () => {
    const tracker = new AttributionTracker()
    const snap200 = { input: 200, output: 50, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.2, steps: 1 }
    tracker.consumeModelUsage("s_reset", "", snap200, true, snap200)

    const snap50 = { input: 50, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0.05, steps: 1 }
    const delta = tracker.computeFallbackUsage("s_reset", snap50)
    expect(delta.input).toBe(50)
    expect(delta.output).toBe(10)
  })

  it("EC-13 [P1]: createQuotaService 在 readAuth 抛错或全空瞬时失败时返回 ok: false 以触发 TUI 重试退避", async () => {
    const svcAuthFail = createQuotaService({
      readAuth: () => Promise.reject(new Error("EACCES")),
      adapters: [],
    })
    const rAuth = await svcAuthFail.getSnapshot()
    expect(rAuth.ok).toBe(false)

    const svcAdapterFail = createQuotaService({
      readAuth: () =>
        Promise.resolve(new Map([["anthropic", { providerID: "anthropic", type: "oauth", token: "t" }]])),
      adapters: [
        {
          id: "anthropic-oauth",
          authKeys: ["anthropic"],
          fetch: () => Promise.reject(new Error("timeout")),
        },
      ],
    })
    const rAdapter = await svcAdapterFail.getSnapshot()
    expect(rAdapter.ok).toBe(false)
    expect(rAdapter.plans).toEqual([])
  })

  it("EC-14 [P1]: mergeQuotaPlans 不得让已过期的原生计划覆盖更新的未过期服务端计划", () => {
    const now = 2_000_000_000_000
    const staleNative: QuotaPlanSnapshot = {
      id: "opencode-go",
      providerIDs: ["opencode-go"],
      label: "OpenCode Go",
      source: "native",
      fetchedAt: now - 600_000,
      windows: [{ id: "rolling", label: "5h", percent: 100, limited: true, resetsAt: now - 60_000 }],
    }
    const freshServer: QuotaPlanSnapshot = {
      id: "opencode-go",
      providerIDs: ["opencode-go"],
      label: "OpenCode Go",
      source: "api",
      fetchedAt: now,
      windows: [{ id: "rolling", label: "5h", percent: 12, limited: false, resetsAt: now + 3_600_000 }],
    }
    const merged = mergeQuotaPlans([staleNative], [freshServer], now)
    expect(merged).toHaveLength(1)
    expect(merged[0]?.windows[0]?.percent).toBe(12)
    expect(merged[0]?.source).toBe("api")
  })

  it("EC-15 [P2]: anthropicAdapter 将 0~1 比例标度下的 utilization: 1 正确归一化为 100%", async () => {
    const adapter = DEFAULT_QUOTA_ADAPTERS.find((a) => a.id === "anthropic-oauth")
    expect(adapter).toBeDefined()
    if (adapter === undefined) throw new Error("missing anthropic-oauth adapter")
    const plan = await adapter.fetch({
      credential: { providerID: "anthropic", type: "oauth", token: "tok" },
      fetchImpl: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              five_hour: { utilization: 1, resets_at: "2027-01-01T00:00:00Z" },
              seven_day: { utilization: 0.45, resets_at: "2027-01-05T00:00:00Z" },
            }),
        }),
      signal: new AbortController().signal,
      now: Date.now(),
    })
    expect(plan?.windows[0]?.percent).toBe(100)
    expect(plan?.windows[0]?.limited).toBe(true)
    expect(plan?.windows[1]?.percent).toBe(45)
  })

  it("EC-16 [P2]: normalizeUsageLimitsToPlans 混合 all 与 models 预算时不得把单模型预算放宽到整个 provider", () => {
    const plans = normalizeUsageLimitsToPlans(
      {
        budgets: [
          {
            id: "b_all",
            limit: 100,
            spent: 10,
            coverage: "all",
            models: [],
            resetsAt: 2_000_000_000_000,
          },
          {
            id: "b_model",
            limit: 20,
            spent: 5,
            coverage: "models",
            models: [{ providerID: "anthropic", modelID: "claude-sonnet-4", name: "Claude Sonnet 4" }],
            resetsAt: 2_000_000_000_000,
          },
        ],
      },
      1_900_000_000_000,
    )
    // 使用未在预算里的 anthropic/claude-opus-4 不应命中预算套餐
    const visibleForOpus = filterVisibleQuotaPlans({
      plans,
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "anthropic", modelID: "claude-opus-4" },
      subagents: [],
    })
    expect(visibleForOpus).toHaveLength(0)

    // 使用预算内的 anthropic/claude-sonnet-4 应命中
    const visibleForSonnet = filterVisibleQuotaPlans({
      plans,
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "anthropic", modelID: "claude-sonnet-4" },
      subagents: [],
    })
    expect(visibleForSonnet.length).toBeGreaterThan(0)
  })

  it("EC-17 [P2]: listSubagents 超过 limit 时优先保留仍在运行中的子代理", async () => {
    const completed = Array.from({ length: 25 }, (_, i) => ({
      id: `done_${String(i)}`,
      title: `Done ${String(i)}`,
      outcome: "succeeded",
      model: { providerID: "openai", id: "gpt-5" },
      time: { updated: 2_000 + i },
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    }))
    const stillRunning = {
      id: "running_early",
      title: "Running Early",
      model: { providerID: "anthropic", id: "claude-opus-4-6" },
      time: { updated: 1_000 },
      tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    const ctx = {
      session: {
        list: () => Promise.resolve({ data: [...completed, stillRunning] }),
      },
    } as unknown as Plugin.Context

    const res = await listSubagents(ctx, "parent", 20)
    expect(res.some((s) => s.id === "running_early")).toBe(true)
  })

  it("EC-18 [P2]: statsForPanel 在内存步数大于重建步数提前返回后也应标记 rebuilt 避免重复重扫", async () => {
    let contextCalls = 0
    const ctx = {
      directory: "/work",
      location: { directory: "/work" },
      storage: {
        get: () => Promise.resolve(null),
        set: () => Promise.resolve(),
        delete: () => Promise.resolve(),
      },
      session: {
        get: () => Promise.resolve({ id: "s_fast", location: { directory: "/work" } }),
        context: () => {
          contextCalls += 1
          return Promise.resolve([
            { type: "assistant", tokens: { input: 100, output: 20, cache: { read: 0, write: 0 } }, content: [] },
          ])
        },
      },
    } as unknown as Plugin.Context

    const tracker = createStatsTracker(ctx)
    await tracker.recordStep("s_fast", { input: 100, output: 20, cached: 0 })
    await tracker.recordStep("s_fast", { input: 200, output: 40, cached: 0 })

    await tracker.statsForPanel("s_fast")
    await tracker.statsForPanel("s_fast")
    await tracker.dispose()

    expect(contextCalls).toBe(1)
  })
})
