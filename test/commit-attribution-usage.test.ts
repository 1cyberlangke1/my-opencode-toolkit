import type { Plugin } from "@opencode/plugin"
import { beforeEach, describe, expect, it } from "vitest"

import {
  clearExchangeRateCache,
  formatCurrencyAmount,
  normalizeCurrencyCode,
  resolveExchangeRate,
} from "../src/commit-attribution/currency.ts"
import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import {
  buildUsageTrailer,
  extractUsageDeltaFromStepData,
  formatUsageTrailerLine,
  renderUsageTemplate,
  type CommitUsageSummary,
} from "../src/commit-attribution/usage-trailer.ts"
import {
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  type CommitAttributionSettings,
} from "../src/shared/coauthor.ts"
import { DEFAULT_SETTINGS, normalizeSettings, type Lang } from "../src/shared/settings.ts"

type SessionRecord = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
  readonly cost?: number
  readonly tokens?: {
    readonly input: number
    readonly output: number
    readonly reasoning: number
    readonly cache: { readonly read: number; readonly write: number }
  }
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

async function makeUsageHarness(options?: {
  readonly settings?: Partial<CommitAttributionSettings>
  readonly lang?: Lang
  readonly sessions?: Record<string, SessionRecord>
  readonly rateMap?: Record<string, number>
}) {
  const beforeHooks: ((event: ToolBeforeEvent) => void | Promise<void>)[] = []
  const afterHooks: ((event: ToolAfterEvent) => void | Promise<void>)[] = []
  const modelHooks: ((event: ModelRequestEvent) => void | Promise<void>)[] = []
  const sessions = new Map<string, SessionRecord>(Object.entries(options?.sessions ?? {}))
  const settings = {
    current: { ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, ...options?.settings },
  }
  const langState: { current: Lang } = { current: options?.lang ?? "en" }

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
    readSettings: () => Promise.resolve(settings.current),
    readLang: () => Promise.resolve(langState.current),
    resolveRate: (currency: string) => {
      const code = normalizeCurrencyCode(currency)
      if (code === "USD") return Promise.resolve({ currency: "USD", rate: 1, fallbackToUsd: false })
      const rate = options?.rateMap?.[code]
      if (rate !== undefined) return Promise.resolve({ currency: code, rate, fallbackToUsd: false })
      return Promise.resolve({ currency: "USD", rate: 1, fallbackToUsd: true })
    },
  })

  return {
    attribution,
    tracker,
    sessions,
    settings,
    langState,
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

describe("提交前 Token 与花费统计设置规范化", () => {
  it("默认开启 token 与花费统计、默认币种 USD、自定义模板默认空（走 i18n）", () => {
    const attr = DEFAULT_SETTINGS.commitAttribution
    expect(attr.showTokenUsage).toBe(true)
    expect(attr.showCost).toBe(true)
    expect(attr.costCurrency).toBe("USD")
    expect(attr.usageTemplate).toBe("")
  })

  it("normalizeSettings 正确规范币种代码并回落非法值", () => {
    const normalized = normalizeSettings({
      commitAttribution: {
        showTokenUsage: false,
        showCost: true,
        costCurrency: " cny ",
        usageTemplate: "  Tokens: {total_tokens}  ",
      },
    })
    expect(normalized.commitAttribution.showTokenUsage).toBe(false)
    expect(normalized.commitAttribution.showCost).toBe(true)
    expect(normalized.commitAttribution.costCurrency).toBe("CNY")
    expect(normalized.commitAttribution.usageTemplate).toBe("Tokens: {total_tokens}")

    const invalid = normalizeSettings({
      commitAttribution: {
        costCurrency: "US1",
        showTokenUsage: "yes",
        showCost: 1,
      },
    })
    expect(invalid.commitAttribution.costCurrency).toBe("USD")
    expect(invalid.commitAttribution.showTokenUsage).toBe(true)
    expect(invalid.commitAttribution.showCost).toBe(true)
  })
})

describe("多币种汇率缓存与金额格式化", () => {
  beforeEach(() => {
    clearExchangeRateCache()
  })

  it("USD 零网络请求直接返回 1", async () => {
    let calls = 0
    const res = await resolveExchangeRate("usd", {
      fetchRate: () => {
        calls += 1
        return Promise.resolve(7.2)
      },
    })
    expect(res).toEqual({ currency: "USD", rate: 1, fallbackToUsd: false })
    expect(calls).toBe(0)
  })

  it("非 USD 币种走 12 小时内存缓存，超时离线优先复用过期缓存，无缓存回落 USD", async () => {
    let nowMs = 1_000_000
    let calls = 0
    const r1 = await resolveExchangeRate("CNY", {
      now: () => nowMs,
      fetchRate: () => {
        calls += 1
        return Promise.resolve(7.25)
      },
    })
    expect(r1).toEqual({ currency: "CNY", rate: 7.25, fallbackToUsd: false })
    expect(calls).toBe(1)

    // TTL 内命中缓存
    nowMs += 60_000
    const r2 = await resolveExchangeRate("cny", {
      now: () => nowMs,
      fetchRate: () => {
        calls += 1
        return Promise.resolve(9.99)
      },
    })
    expect(r2).toEqual({ currency: "CNY", rate: 7.25, fallbackToUsd: false })
    expect(calls).toBe(1)

    // 超过 12 小时且拉取失败：复用过期缓存
    nowMs += 13 * 60 * 60 * 1000
    const r3 = await resolveExchangeRate("CNY", {
      now: () => nowMs,
      fetchRate: () => Promise.resolve(undefined),
    })
    expect(r3).toEqual({ currency: "CNY", rate: 7.25, fallbackToUsd: false })

    // 从未缓存过的币种离线失败：回落 USD
    const r4 = await resolveExchangeRate("EUR", {
      now: () => nowMs,
      fetchRate: () => Promise.resolve(undefined),
    })
    expect(r4).toEqual({ currency: "USD", rate: 1, fallbackToUsd: true })
  })

  it("小额花费保留 4 位小数避免显示成 $0.00", () => {
    expect(formatCurrencyAmount(0.0042, "USD", "en-US")).toBe("$0.0042")
    expect(formatCurrencyAmount(0.18, "USD", "en-US")).toBe("$0.18")
    expect(formatCurrencyAmount(12.345, "USD", "en-US")).toBe("$12.35")
    expect(formatCurrencyAmount(1.31, "CNY", "zh-CN")).toContain("1.31")
  })
})

describe("用量 Trailer 构造：独立开关、i18n 与自定义模板", () => {
  const sampleSummary: CommitUsageSummary = {
    input: 10_200,
    output: 3_600,
    reasoning: 1_200,
    cacheRead: 108_000,
    cacheWrite: 2_400,
    costUsd: 0.18,
    steps: 4,
    subagentCount: 2,
    subagentTokens: 32_100,
    subagentCostUsd: 0.05,
    models: ["claude-opus-4-6", "gemini-2.5-pro"],
  }

  it("英文内置格式支持：token+cost / 仅 token / 仅 cost / 全关", () => {
    const usd = { currency: "USD", rate: 1, fallbackToUsd: false }
    const both = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: true, usageTemplate: "" },
      summary: sampleSummary,
      lang: "en",
      exchange: usd,
    })
    expect(both).toBe(
      "AI-Usage: 125.4K tokens (in 10.2K, out 4.8K, reason 1.2K, cache r:108K/w:2.4K; incl. 2 subagents: 32.1K), $0.18",
    )

    const tokensOnly = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: false, usageTemplate: "" },
      summary: sampleSummary,
      lang: "en",
      exchange: usd,
    })
    expect(tokensOnly).toBe(
      "AI-Tokens: 125.4K tokens (in 10.2K, out 4.8K, reason 1.2K, cache r:108K/w:2.4K; incl. 2 subagents: 32.1K)",
    )

    const costOnly = buildUsageTrailer({
      settings: { showTokenUsage: false, showCost: true, usageTemplate: "" },
      summary: sampleSummary,
      lang: "en",
      exchange: usd,
    })
    expect(costOnly).toBe("AI-Cost: $0.18 (incl. 2 subagents: $0.05)")

    const neither = buildUsageTrailer({
      settings: { showTokenUsage: false, showCost: false, usageTemplate: "" },
      summary: sampleSummary,
      lang: "en",
      exchange: usd,
    })
    expect(neither).toBeUndefined()
  })

  it("中文内置格式与多币种换算正常渲染", () => {
    const cny = { currency: "CNY", rate: 7.2, fallbackToUsd: false }
    const line = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: true, usageTemplate: "" },
      summary: sampleSummary,
      lang: "zh",
      exchange: cny,
    })
    expect(line).toBeDefined()
    expect(line).toContain("AI-Usage: 125.4K tokens（输入 10.2K、输出 4.8K、推理 1.2K、缓存 读108K/写2.4K；含 2 个子代理 32.1K），")
    expect(line).toContain("1.30")
  })

  it("自定义模板支持全部占位符、转义花括号、自定义 ASCII key 与换行符净化", () => {
    const cny = { currency: "CNY", rate: 7.2, fallbackToUsd: false }
    const rendered = renderUsageTemplate(
      "Spend: {{ok}} {total_tokens} ({total_tokens_raw}) in={input_tokens} out={output_tokens} r={cache_read_tokens} w={cache_write_tokens} c={cache_tokens} sub={subagent_count}/{subagent_tokens}/{subagent_cost} {cost} ({cost_usd} {currency}) [{models}] #{steps} {unknown}",
      sampleSummary,
      cny,
      "zh",
    )
    expect(rendered).toContain("Spend: {ok} 125.4K (125400)")
    expect(rendered).toContain("in=10.2K out=4.8K r=108K w=2.4K c=110.4K")
    expect(rendered).toContain("sub=2/32.1K/")
    expect(rendered).toContain("($0.18 CNY) [claude-opus-4-6, gemini-2.5-pro] #4 {unknown}")

    // 自带合法 ASCII key 时保留
    expect(formatUsageTrailerLine("Model-Spend: 10K tokens\nline2", "AI-Usage")).toBe("Model-Spend: 10K tokens line2")
    // 不带合法 ASCII key（如中文开头）时自动补默认 key，保证 git --trailer 合法
    expect(formatUsageTrailerLine("模型消耗: 10K", "AI-Usage")).toBe("AI-Usage: 模型消耗: 10K")
  })

  it("extractUsageDeltaFromStepData 正确解析输入、输出、推理、缓存与美元花费", () => {
    const delta = extractUsageDeltaFromStepData({
      cost: 0.025,
      tokens: {
        input: 1000,
        output: 500,
        reasoning: 200,
        cache: { read: 8000, write: 300 },
      },
    })
    expect(delta).toEqual({
      input: 1000,
      output: 500,
      reasoning: 200,
      cacheRead: 8000,
      cacheWrite: 300,
      costUsd: 0.025,
      steps: 1,
    })
    expect(extractUsageDeltaFromStepData({})).toBeUndefined()
  })
})

describe("提交钩子端到端：主代理 + 子代理用量统计与提交后扣减", () => {
  it("聚合主代理与子代理 token 与花费，保留 Co-authored-by，失败不扣减，成功后清零", async () => {
    const h = await makeUsageHarness({
      lang: "zh",
      settings: { costCurrency: "CNY" },
      rateMap: { CNY: 7.2 },
    })

    h.emitModel({
      sessionID: "ses_main",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })
    h.attribution.recordUsage("ses_main", {
      input: 4_000,
      output: 1_000,
      reasoning: 0,
      cacheRead: 20_000,
      cacheWrite: 1_000,
      costUsd: 0.1,
      steps: 2,
    })

    // 派发子代理并累计子代理用量
    await h.emitBefore({
      tool: "subagent",
      sessionID: "ses_main",
      agent: "build",
      id: "call_sub_1",
      input: { agent: "explore", model: "google/gemini-2.5-pro" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "ses_main",
      agent: "build",
      id: "call_sub_1",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "ses_child_1" } },
    })
    h.emitModel({
      sessionID: "ses_child_1",
      agent: "explore",
      kind: "primary",
      model: { id: "gemini-2.5-pro", providerID: "google" },
    })
    h.attribution.recordUsage("ses_child_1", {
      input: 2_000,
      output: 500,
      reasoning: 500,
      cacheRead: 10_000,
      cacheWrite: 0,
      costUsd: 0.05,
      steps: 1,
    })

    // 其他会话的用量不能串线
    h.attribution.recordUsage("ses_other", {
      input: 999_000,
      output: 999_000,
      costUsd: 99,
      steps: 10,
    })

    // 第一次提交失败：用量不能被扣减
    const failedCommit = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_1",
      input: { command: 'git commit -m "feat: add usage"' },
    })
    const cmd1 = (failedCommit.input as { command: string }).command
    expect(cmd1).toContain("Co-authored-by: opencode-claude-opus-4-6 <370742378+claude-moe[bot]@users.noreply.github.com>")
    expect(cmd1).toContain("Co-authored-by: opencode-subagent-gemini-2.5-pro <370713483+gemini-moe[bot]@users.noreply.github.com>")
    expect(cmd1).toContain("AI-Usage: 39K tokens（输入 6K、输出 2K、推理 500、缓存 读30K/写1K；含 1 个子代理 13K）")
    expect(cmd1).toContain("1.08")

    await h.emitAfter({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_1",
      input: failedCommit.input,
      status: "error",
    })

    // 第二次提交成功：仍包含完整 39K tokens 与 1.08 CNY
    const okCommit = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_2",
      input: { command: 'git commit -m "feat: add usage"' },
    })
    const cmd2 = (okCommit.input as { command: string }).command
    expect(cmd2).toContain("AI-Usage: 39K tokens")
    await h.emitAfter({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_2",
      input: okCommit.input,
      status: "completed",
    })

    // 第三次提交前仅新增少量用量：只统计新增部分，不重复计入前一次
    h.attribution.recordUsage("ses_main", {
      input: 500,
      output: 200,
      reasoning: 0,
      cacheRead: 0,
      cacheWrite: 0,
      costUsd: 0.002,
      steps: 1,
    })
    const nextCommit = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_3",
      input: { command: 'git commit -m "fix: follow up"' },
    })
    const cmd3 = (nextCommit.input as { command: string }).command
    expect(cmd3).toContain("AI-Usage: 700 tokens（输入 500、输出 200）")
    expect(cmd3).not.toContain("39K")
    expect(cmd3).not.toContain("子代理")
  })

  it("关闭子代理 Co-authored-by 时，子代理消耗仍计入提交前统计", async () => {
    const h = await makeUsageHarness({
      lang: "en",
      settings: { subagentEnabled: false, showTokenUsage: true, showCost: false },
    })
    h.emitModel({
      sessionID: "ses_main",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })
    h.attribution.recordUsage("ses_main", { input: 1000, output: 500, costUsd: 0.01, steps: 1 })

    await h.emitBefore({
      tool: "subagent",
      sessionID: "ses_main",
      agent: "build",
      id: "call_sub_x",
      input: { agent: "explore" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "ses_main",
      agent: "build",
      id: "call_sub_x",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "ses_child_x" } },
    })
    h.attribution.recordUsage("ses_child_x", { input: 2000, output: 500, costUsd: 0.02, steps: 1 })

    const commitEv = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_c",
      input: { command: 'git commit -m "test"' },
    })
    const cmd = (commitEv.input as { command: string }).command
    expect(cmd).not.toContain("opencode-subagent")
    expect(cmd).toContain("AI-Tokens: 4K tokens (in 3K, out 1K; incl. 1 subagent: 2.5K)")
  })

  it("无实时 step 事件时可从 session.get 兜底读取，且连续提交不重复计算", async () => {
    const h = await makeUsageHarness({
      lang: "en",
      sessions: {
        ses_main: {
          agent: "build",
          model: { id: "gpt-4o", providerID: "openai" },
          cost: 0.04,
          tokens: { input: 2000, output: 1000, reasoning: 0, cache: { read: 5000, write: 0 } },
        },
      },
    })

    const c1 = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "c1",
      input: { command: 'git commit -m "first"' },
    })
    expect((c1.input as { command: string }).command).toContain("AI-Usage: 8K tokens (in 2K, out 1K, cache r:5K/w:0), $0.04")
    await h.emitAfter({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "c1",
      input: c1.input,
      status: "completed",
    })

    // 会话累计量再增加 2K tokens 与 $0.01
    h.sessions.set("ses_main", {
      agent: "build",
      model: { id: "gpt-4o", providerID: "openai" },
      cost: 0.05,
      tokens: { input: 3500, output: 1500, reasoning: 0, cache: { read: 5000, write: 0 } },
    })
    const c2 = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "c2",
      input: { command: 'git commit -m "second"' },
    })
    expect((c2.input as { command: string }).command).toContain("AI-Usage: 2K tokens (in 1.5K, out 500), $0.01")
  })
})
