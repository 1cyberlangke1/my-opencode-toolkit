import type { Plugin } from "@opencode/plugin"
import { beforeEach, describe, expect, it } from "vitest"

import {
  clearExchangeRateCache,
  formatCurrencyAmount,
  normalizeCurrencyCode,
  resolveExchangeRate,
} from "../src/commit-attribution/currency.ts"
import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import {
  calculateCostFromPricing,
  extractPricedModelCatalog,
  matchModelPricing,
  scoreModelPricingMatch,
  type PricedModelEntry,
} from "../src/commit-attribution/pricing.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import {
  buildUsageTrailer,
  extractUsageDeltaFromStepData,
  formatUsageTrailerLine,
  renderUsageTemplate,
  type ActorUsageSummary,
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
  readonly pricedModels?: readonly PricedModelEntry[]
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
    ...(options?.pricedModels !== undefined
      ? { readPricedModels: () => Promise.resolve(options.pricedModels ?? []) }
      : {}),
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
  const sampleEntry: ActorUsageSummary = {
    actor: "opencode-claude-opus-4-6",
    model: "claude-opus-4-6",
    role: "main",
    input: 10_200,
    output: 3_600,
    reasoning: 1_200,
    cacheRead: 108_000,
    cacheWrite: 2_400,
    costUsd: 0.18,
    steps: 4,
    costKnown: true,
  }

  it("英文内置格式支持：token+cost / 仅 token / 仅 cost / 全关", () => {
    const usd = { currency: "USD", rate: 1, fallbackToUsd: false }
    const both = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: true, usageTemplate: "" },
      entry: sampleEntry,
      lang: "en",
      exchange: usd,
    })
    expect(both).toBe(
      "AI-Usage: opencode-claude-opus-4-6 | 125.4K tokens (in 10.2K, out 4.8K, reason 1.2K, cache r:108K/w:2.4K), $0.18",
    )

    const tokensOnly = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: false, usageTemplate: "" },
      entry: sampleEntry,
      lang: "en",
      exchange: usd,
    })
    expect(tokensOnly).toBe(
      "AI-Tokens: opencode-claude-opus-4-6 | 125.4K tokens (in 10.2K, out 4.8K, reason 1.2K, cache r:108K/w:2.4K)",
    )

    const costOnly = buildUsageTrailer({
      settings: { showTokenUsage: false, showCost: true, usageTemplate: "" },
      entry: sampleEntry,
      lang: "en",
      exchange: usd,
    })
    expect(costOnly).toBe("AI-Cost: opencode-claude-opus-4-6 | $0.18")

    const neither = buildUsageTrailer({
      settings: { showTokenUsage: false, showCost: false, usageTemplate: "" },
      entry: sampleEntry,
      lang: "en",
      exchange: usd,
    })
    expect(neither).toBeUndefined()
  })

  it("中文内置格式与多币种换算正常渲染", () => {
    const cny = { currency: "CNY", rate: 7.2, fallbackToUsd: false }
    const line = buildUsageTrailer({
      settings: { showTokenUsage: true, showCost: true, usageTemplate: "" },
      entry: sampleEntry,
      lang: "zh",
      exchange: cny,
    })
    expect(line).toBeDefined()
    expect(line).toContain(
      "AI-Usage: opencode-claude-opus-4-6 | 125.4K tokens（输入 10.2K、输出 4.8K、推理 1.2K、缓存 读108K/写2.4K），",
    )
    expect(line).toContain("1.30")
  })

  it("自定义模板支持全部占位符、转义花括号、自定义 ASCII key 与换行符净化", () => {
    const cny = { currency: "CNY", rate: 7.2, fallbackToUsd: false }
    const rendered = renderUsageTemplate(
      "Spend: {{ok}} {actor} ({role}/{model}) {total_tokens} ({total_tokens_raw}) in={input_tokens} out={output_tokens} r={cache_read_tokens} w={cache_write_tokens} c={cache_tokens} {cost} ({cost_usd} {currency}) #{steps} {unknown}",
      sampleEntry,
      cny,
      "zh",
    )
    expect(rendered).toContain("Spend: {ok} opencode-claude-opus-4-6 (main/claude-opus-4-6) 125.4K (125400)")
    expect(rendered).toContain("in=10.2K out=4.8K r=108K w=2.4K c=110.4K")
    expect(rendered).toContain("($0.18 CNY) #4 {unknown}")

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
    expect(cmd1).toContain("AI-Usage: opencode-claude-opus-4-6 | 26K tokens（输入 4K、输出 1K、缓存 读20K/写1K），¥0.72")
    expect(cmd1).toContain("AI-Usage: opencode-subagent-gemini-2.5-pro | 13K tokens（输入 2K、输出 1K、推理 500、缓存 读10K/写0），¥0.36")

    await h.emitAfter({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_1",
      input: failedCommit.input,
      status: "error",
    })

    // 第二次提交成功：仍包含完整两条 per-AI 用量
    const okCommit = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_2",
      input: { command: 'git commit -m "feat: add usage"' },
    })
    const cmd2 = (okCommit.input as { command: string }).command
    expect(cmd2).toContain("AI-Usage: opencode-claude-opus-4-6 | 26K tokens")
    expect(cmd2).toContain("AI-Usage: opencode-subagent-gemini-2.5-pro | 13K tokens")
    await h.emitAfter({
      tool: "shell",
      sessionID: "ses_main",
      agent: "build",
      id: "call_commit_2",
      input: okCommit.input,
      status: "completed",
    })

    // 第三次提交前仅新增少量用量：只统计新增部分，不重复计入前一次或已清空的子代理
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
    expect(cmd3).toContain("AI-Usage: opencode-claude-opus-4-6 | 700 tokens（输入 500、输出 200）")
    expect(cmd3).not.toContain("26K")
    expect(cmd3).not.toContain("opencode-subagent-gemini-2.5-pro")
  })

  it("主代理提交前切换多个模型时，按切换顺序为每个模型及子代理分别输出独立用量行", async () => {
    const h = await makeUsageHarness({
      lang: "zh",
      settings: { costCurrency: "CNY" },
      rateMap: { CNY: 7.2 },
    })

    // 第一段：主代理使用 claude-opus-4-6
    h.emitModel({
      sessionID: "ses_switch",
      agent: "build",
      kind: "primary",
      model: { id: "claude-opus-4-6", providerID: "anthropic" },
    })
    h.attribution.recordUsage("ses_switch", { input: 5_000, output: 1_000, costUsd: 0.1, steps: 1 })

    // 第二段：中途切换主代理到 gpt-5
    h.emitModel({
      sessionID: "ses_switch",
      agent: "build",
      kind: "primary",
      model: { id: "gpt-5", providerID: "openai" },
    })
    h.attribution.recordUsage("ses_switch", { input: 3_000, output: 500, costUsd: 0.05, steps: 1 })

    // 第三段：派发子代理使用 gemini-2.5-pro
    await h.emitBefore({
      tool: "subagent",
      sessionID: "ses_switch",
      agent: "build",
      id: "call_sub_s",
      input: { agent: "explore", model: "google/gemini-2.5-pro" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "ses_switch",
      agent: "build",
      id: "call_sub_s",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "ses_switch_child" } },
    })
    h.emitModel({
      sessionID: "ses_switch_child",
      agent: "explore",
      kind: "primary",
      model: { id: "gemini-2.5-pro", providerID: "google" },
    })
    h.attribution.recordUsage("ses_switch_child", { input: 2_000, output: 500, costUsd: 0.02, steps: 1 })

    const ev = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_switch",
      agent: "build",
      id: "call_commit_switch",
      input: { command: 'git commit -m "feat: multi model"' },
    })
    const cmd = (ev.input as { command: string }).command
    const idx1 = cmd.indexOf("AI-Usage: opencode-claude-opus-4-6 | 6K tokens（输入 5K、输出 1K），¥0.72")
    const idx2 = cmd.indexOf("AI-Usage: opencode-gpt-5 | 3.5K tokens（输入 3K、输出 500），¥0.36")
    const idx3 = cmd.indexOf("AI-Usage: opencode-subagent-gemini-2.5-pro | 2.5K tokens（输入 2K、输出 500），¥0.144")
    expect(idx1).toBeGreaterThan(-1)
    expect(idx2).toBeGreaterThan(idx1)
    expect(idx3).toBeGreaterThan(idx2)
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
    expect(cmd).not.toContain("Co-authored-by: opencode-subagent")
    expect(cmd).toContain("AI-Tokens: opencode-claude-opus-4-6 | 1.5K tokens (in 1K, out 500)")
    expect(cmd).toContain("AI-Tokens: opencode-subagent-claude-opus-4-6 | 2.5K tokens (in 2K, out 500)")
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
    expect((c1.input as { command: string }).command).toContain(
      "AI-Usage: opencode-gpt-4o | 8K tokens (in 2K, out 1K, cache r:5K/w:0), $0.04",
    )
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
    expect((c2.input as { command: string }).command).toContain(
      "AI-Usage: opencode-gpt-4o | 2K tokens (in 1.5K, out 500), $0.01",
    )
  })
})

describe("模型价格模糊匹配、已知免费 0 元与未知价格隐藏", () => {
  const sampleCatalog = extractPricedModelCatalog([
    {
      providerID: "google",
      id: "gemini-neon",
      name: "Gemini Neon",
      cost: [{ input: 2, output: 10, cache: { read: 0.5, write: 0 } }],
    },
    {
      providerID: "google",
      id: "gemini-4-pro",
      name: "Gemini 4 Pro",
      cost: [{ input: 3, output: 15, cache: { read: 0.75, write: 0 } }],
    },
    {
      providerID: "deepseek",
      id: "deepseek-v4",
      name: "DeepSeek V4",
      cost: [{ input: 0.5, output: 2, cache: { read: 0.1, write: 0 } }],
    },
    {
      providerID: "local",
      id: "ollama-free-model",
      name: "Local Free",
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    },
  ])

  it("支持 gemini 4 neon ↔ gemini neon 双向模糊匹配，且代际护栏阻止跨代误匹配", () => {
    expect(scoreModelPricingMatch("gemini 4 neon", "gemini-neon")).toBeGreaterThanOrEqual(0.9)
    expect(scoreModelPricingMatch("gemini neon", "gemini-4-neon")).toBeGreaterThanOrEqual(0.9)
    expect(scoreModelPricingMatch("my-relay/gemini-4-neon-preview", "google/gemini-neon")).toBeGreaterThanOrEqual(0.9)
    // 跨代必须被护栏拦截
    expect(scoreModelPricingMatch("gemini-3-pro", "gemini-4-pro")).toBe(0)
    expect(scoreModelPricingMatch("deepseek-v3", "deepseek-v4")).toBe(0)

    const matched = matchModelPricing({ providerID: "my-relay", modelID: "gemini 4 neon" }, sampleCatalog)
    expect(matched?.matchedBy).toBe("fuzzy")
    expect(matched?.matchedModelID).toBe("gemini-neon")

    // 按命中单价计算花费（含缓存读与推理按 output 计价）
    const usd = calculateCostFromPricing(
      { input: 100_000, output: 10_000, reasoning: 10_000, cacheRead: 200_000, cacheWrite: 0 },
      matched?.tiers ?? [],
    )
    // 0.1M * 2 + 0.02M * 10 + 0.2M * 0.5 = 0.2 + 0.2 + 0.1 = 0.5 USD
    expect(usd).toBeCloseTo(0.5, 6)

    // 跨代不命中，返回 undefined（价格未知）
    expect(matchModelPricing({ providerID: "my-relay", modelID: "gemini-3-pro" }, sampleCatalog)).toBeUndefined()
  })

  it("未知价格直接不显示花费；仅开花费开关且未知价格时不注入空 trailer", async () => {
    const h = await makeUsageHarness({
      lang: "zh",
      settings: { costCurrency: "CNY" },
      rateMap: { CNY: 7.2 },
      pricedModels: sampleCatalog,
    })
    h.emitModel({
      sessionID: "ses_unknown",
      agent: "build",
      kind: "primary",
      model: { id: "my-custom-mystery-model", providerID: "custom" },
    })
    h.attribution.recordUsage("ses_unknown", { input: 2000, output: 500, costUsd: 0, steps: 1 })

    const ev = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_unknown",
      agent: "build",
      id: "c_unk",
      input: { command: 'git commit -m "unknown price"' },
    })
    const cmd = (ev.input as { command: string }).command
    // 只展示 token，不出现 0.00 或费用字段
    expect(cmd).toContain("AI-Tokens: opencode-my-custom-mystery-model | 2.5K tokens（输入 2K、输出 500）")
    expect(cmd).not.toContain("0.00")

    // 只开花费开关时，未知价格应彻底不注入用量 trailer
    h.settings.current = { ...h.settings.current, showTokenUsage: false, showCost: true }
    const evCostOnly = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_unknown",
      agent: "build",
      id: "c_unk_cost_only",
      input: { command: 'git commit -m "unknown cost only"' },
    })
    const cmdCostOnly = (evCostOnly.input as { command: string }).command
    expect(cmdCostOnly).not.toContain("AI-Cost")
    expect(cmdCostOnly).not.toContain("AI-Usage")
  })

  it("已知免费模型（显式 0 单价或 :free 标签）显示 0 元，且 :free 不会被误匹配到付费版", async () => {
    const h = await makeUsageHarness({
      lang: "zh",
      settings: { costCurrency: "CNY" },
      rateMap: { CNY: 7.2 },
      pricedModels: sampleCatalog,
    })

    // 1. 显式 0 单价目录模型
    h.emitModel({
      sessionID: "ses_free_catalog",
      agent: "build",
      kind: "primary",
      model: { id: "ollama-free-model", providerID: "local" },
    })
    h.attribution.recordUsage("ses_free_catalog", { input: 1000, output: 500, costUsd: 0, steps: 1 })
    const ev1 = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_free_catalog",
      agent: "build",
      id: "c_free1",
      input: { command: 'git commit -m "free catalog"' },
    })
    expect((ev1.input as { command: string }).command).toContain(
      "AI-Usage: opencode-ollama-free-model | 1.5K tokens（输入 1K、输出 500），¥0.00",
    )

    // 2. 带 :free 后缀的免费渠道模型（即使目录里有付费 gemini-neon，也必须判为免费 0 元）
    h.emitModel({
      sessionID: "ses_free_tag",
      agent: "build",
      kind: "primary",
      model: { id: "google/gemini-4-neon:free", providerID: "openrouter" },
    })
    h.attribution.recordUsage("ses_free_tag", { input: 100_000, output: 10_000, costUsd: 0, steps: 1 })
    const ev2 = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_free_tag",
      agent: "build",
      id: "c_free2",
      input: { command: 'git commit -m "free tag"' },
    })
    expect((ev2.input as { command: string }).command).toContain(
      "AI-Usage: opencode-gemini-4-neon:free | 110K tokens（输入 100K、输出 10K），¥0.00",
    )
  })

  it("中转站模型无原生 cost 时，通过模糊匹配（gemini 4 neon → gemini-neon）自动计算多币种花费", async () => {
    const h = await makeUsageHarness({
      lang: "zh",
      settings: { costCurrency: "CNY" },
      rateMap: { CNY: 7.2 },
      pricedModels: sampleCatalog,
    })
    h.emitModel({
      sessionID: "ses_fuzzy",
      agent: "build",
      kind: "primary",
      model: { id: "gemini 4 neon", providerID: "my-relay" },
    })
    // 100K input ($0.20) + 10K output ($0.10) = $0.30 * 7.2 = ¥2.16
    h.attribution.recordUsage("ses_fuzzy", { input: 100_000, output: 10_000, costUsd: 0, steps: 1 })
    const ev = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_fuzzy",
      agent: "build",
      id: "c_fuzzy",
      input: { command: 'git commit -m "fuzzy price"' },
    })
    expect((ev.input as { command: string }).command).toContain(
      "AI-Usage: opencode-gemini 4 neon | 110K tokens（输入 100K、输出 10K），¥2.16",
    )
  })

  it("同一条 shell 命令串行多个 git commit 时，AI-Usage 只记在首个改写提交上，不重复记账", async () => {
    const h = await makeUsageHarness({
      lang: "en",
      settings: { showTokenUsage: true, showCost: true, costCurrency: "USD" },
    })
    h.emitModel({
      sessionID: "ses_chain",
      agent: "build",
      kind: "primary",
      model: { id: "gemini-4-neon", providerID: "google" },
    })
    h.attribution.recordUsage("ses_chain", { input: 50_000, output: 5_000, costUsd: 0.25, steps: 1 })

    const ev = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_chain",
      agent: "build",
      id: "call_chain",
      input: {
        command: 'git add a && git commit -m "feat: a" && git add b && git commit -m "feat: b" && git commit -m "feat: c"',
      },
    })
    const cmd = (ev.input as { command: string }).command
    // Co-authored-by 应该出现在全部 3 个 git commit 上
    const coauthorMatches = cmd.match(/Co-authored-by: opencode-gemini-4-neon/g) ?? []
    expect(coauthorMatches).toHaveLength(3)
    // AI-Usage 只能出现 1 次（首个 commit），避免串行提交把同一笔消耗重复计入 3 次
    const usageMatches = cmd.match(/AI-Usage: opencode-gemini-4-neon/g) ?? []
    expect(usageMatches).toHaveLength(1)
  })

  it("子代理在父会话 git commit 之前就被删除（forget）时，仍保留其 Co-authored-by 与 AI-Usage，提交完成后再释放", async () => {
    const h = await makeUsageHarness({
      lang: "en",
      settings: { subagentEnabled: true, showTokenUsage: true, showCost: true, costCurrency: "USD" },
    })
    h.emitModel({
      sessionID: "ses_parent",
      agent: "build",
      kind: "primary",
      model: { id: "gemini-4-neon", providerID: "google" },
    })
    h.attribution.recordUsage("ses_parent", { input: 10_000, output: 1_000, costUsd: 0.05, steps: 1 })

    // 派发子代理并记录其模型与用量
    await h.emitBefore({
      tool: "subagent",
      sessionID: "ses_parent",
      agent: "build",
      id: "call_sub_del",
      input: { agent: "explore" },
    })
    await h.emitAfter({
      tool: "subagent",
      sessionID: "ses_parent",
      agent: "build",
      id: "call_sub_del",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "ses_child_deleted" } },
    })
    h.emitModel({
      sessionID: "ses_child_deleted",
      agent: "explore",
      kind: "primary",
      model: { id: "deepseek-v4.1-flash", providerID: "opencode-go" },
    })
    h.attribution.recordUsage("ses_child_deleted", { input: 200_000, output: 20_000, costUsd: 0.12, steps: 3 })

    // 子代理先于父会话 git commit 被注销/删除（触发 session.deleted -> forget）
    h.attribution.forget("ses_child_deleted")

    // 父会话随后执行 git commit：必须仍能写出子代理 Co-authored-by 与 AI-Usage
    const commitEv = await h.emitBefore({
      tool: "shell",
      sessionID: "ses_parent",
      agent: "build",
      id: "call_commit_after_del",
      input: { command: 'git commit -m "feat: after subagent cleanup"' },
    })
    const cmd = (commitEv.input as { command: string }).command
    expect(cmd).toContain("Co-authored-by: opencode-subagent-deepseek-v4.1-flash")
    expect(cmd).toContain("AI-Usage: opencode-subagent-deepseek-v4.1-flash | 220K tokens (in 200K, out 20K), $0.12")

    // 提交完成后，延迟释放的子代理模型与用量缓存应被彻底清理（无内存泄漏）
    await h.emitAfter({
      tool: "shell",
      sessionID: "ses_parent",
      agent: "build",
      id: "call_commit_after_del",
      input: commitEv.input,
      status: "completed",
    })
    expect(h.attribution.tracker.getModel("ses_child_deleted")).toBeUndefined()
    expect(h.attribution.tracker.hasRecordedUsage("ses_child_deleted")).toBe(false)
  })
})
