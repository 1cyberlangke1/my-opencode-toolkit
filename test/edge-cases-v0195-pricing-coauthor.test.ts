import { describe, expect, it, vi } from "vitest"

import {
  clearExchangeRateCache,
  formatCurrencyAmount,
  resolveExchangeRate,
} from "../src/commit-attribution/currency.ts"
import {
  calculateCostFromPricing,
  matchModelPricing,
  parseModelPricingTiers,
  scoreModelPricingMatch,
  type ModelPricingTier,
  type PricedModelEntry,
} from "../src/commit-attribution/pricing.ts"
import {
  EMPTY_USAGE_LEDGER,
  buildUsageTrailer,
  formatUsageTrailerLine,
  subtractUsageLedgers,
  totalTokenCount,
} from "../src/commit-attribution/usage-trailer.ts"
import {
  DEFAULT_COAUTHOR_EMAIL,
  DEFAULT_COAUTHOR_RULES,
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  buildCoauthorTrailers,
  formatCoauthorTrailer,
  normalizeCoauthorRules,
  renderCoauthorTemplate,
  resolveCoauthorEmail,
} from "../src/shared/coauthor.ts"
import { normalizeSettings } from "../src/shared/settings.ts"

describe("v0.19.5 Pricing, Currency & UsageTrailer edge-case reproductions (PR/CU/UT)", () => {
  it("PR-01 [P1]: 阶梯加价档省略 cacheRead/cacheWrite 时应继承基础档单价而非静默按 0 计费", () => {
    const tiers = parseModelPricingTiers([
      { input: 3, output: 15, cache: { read: 0.3, write: 3.75 } },
      { tier: { type: "context", size: 200_000 }, input: 6, output: 22.5 },
    ])
    const cost = calculateCostFromPricing(
      { input: 100_000, output: 1_000, reasoning: 0, cacheRead: 150_000, cacheWrite: 0, steps: 1 },
      tiers,
    )
    expect(cost).toBeCloseTo(0.6675, 6)
  })

  it("PR-02 [P1]: 参数规模词 (7b vs 72b, 8b vs 70b, 7b vs 32b) 不得通过模糊匹配互相误配", () => {
    expect(scoreModelPricingMatch("qwen-2-7b", "qwen-2-72b")).toBe(0)
    expect(scoreModelPricingMatch("llama-3.1-8b", "llama-3.1-70b")).toBe(0)
    expect(scoreModelPricingMatch("deepseek-coder-7b", "deepseek-coder-67b")).toBe(0)
    expect(scoreModelPricingMatch("qwen2.5-coder-7b", "qwen2.5-coder-32b")).toBe(0)
  })

  it("PR-03 [P1]: parseSingleTier 遇到 contextSize <= 0 时不得将其伪装为无阶梯基础档覆盖真实基础档", () => {
    const tiers = parseModelPricingTiers([
      { contextSize: 0, input: 10, output: 20 },
      { input: 2, output: 8 },
    ])
    const cost = calculateCostFromPricing(
      { input: 1_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 1 },
      tiers,
    )
    expect(cost).toBeCloseTo(0.002, 6)
  })

  it("PR-04 [P2]: matchModelPricing 完整 id 精确匹配应优先于排在前面的跨厂商 tail 匹配", () => {
    const catalog: PricedModelEntry[] = [
      {
        providerID: "p1",
        id: "azure/gpt-4o",
        name: "GPT-4o",
        tiers: [{ input: 5, output: 15, cacheRead: 0, cacheWrite: 0 }],
      },
      {
        providerID: "p2",
        id: "openai/gpt-4o",
        name: "GPT-4o",
        tiers: [{ input: 2.5, output: 10, cacheRead: 0, cacheWrite: 0 }],
      },
    ]
    const matched = matchModelPricing({ modelID: "openai/gpt-4o" }, catalog)
    expect(matched?.matchedModelID).toBe("openai/gpt-4o")
  })

  it("PR-05 [P2]: calculateCostFromPricing 钳制负 token，避免负 output 抵消正 input 花费", () => {
    const cost = calculateCostFromPricing(
      { input: 10_000, output: -1_000, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 1 },
      [{ input: 1, output: 10, cacheRead: 0, cacheWrite: 0 }],
    )
    expect(cost).toBeCloseTo(0.01, 6)
  })

  it("PR-06 [P2]: 重复 contextSize 档位在纯阶梯与基础+阶梯两分支下应一致采用确定性去重规则", () => {
    const dupTiers: ModelPricingTier[] = [
      { contextSize: 200_000, input: 4, output: 20, cacheRead: 0, cacheWrite: 0 },
      { contextSize: 200_000, input: 8, output: 40, cacheRead: 0, cacheWrite: 0 },
    ]
    const baseTier: ModelPricingTier = { input: 2, output: 10, cacheRead: 0, cacheWrite: 0 }
    const costOnlyTiered = calculateCostFromPricing(
      { input: 100_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 1 },
      dupTiers,
    )
    const costWithBase = calculateCostFromPricing(
      { input: 250_000, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, steps: 1 },
      [baseTier, ...dupTiers],
    )
    // 两者均应选中第一条重复档位 ($4/1M): 100k*4/1M=0.4, 250k*4/1M=1.0
    expect(costOnlyTiered).toBeCloseTo(0.4, 6)
    expect(costWithBase).toBeCloseTo(1.0, 6)
  })

  it("CU-01 [P1]: formatCurrencyAmount 尊重 JPY/KRW 零小数货币习惯", () => {
    expect(formatCurrencyAmount(150, "JPY", "en-US")).toBe("¥150")
    expect(formatCurrencyAmount(1200, "KRW", "en-US")).toBe("₩1,200")
    expect(formatCurrencyAmount(0, "JPY", "en-US")).toBe("¥0")
  })

  it("CU-02 [P2]: 极小正金额 (< $0.00005) 不应四舍五入成 $0.0000 抹掉非零信号", () => {
    expect(formatCurrencyAmount(0.00004, "USD", "en-US")).toBe("<$0.0001")
    expect(formatCurrencyAmount(0.00001, "USD", "en-US")).toBe("<$0.0001")
  })

  it("CU-03 [P2]: resolveExchangeRate 并发冷缓存请求应合并在途 Promise，只抓取一次", async () => {
    clearExchangeRateCache()
    const fetchRate = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 15))
      return 7.2
    })
    const results = await Promise.all([
      resolveExchangeRate("CNY", { fetchRate }),
      resolveExchangeRate("CNY", { fetchRate }),
      resolveExchangeRate("CNY", { fetchRate }),
    ])
    expect(fetchRate).toHaveBeenCalledTimes(1)
    expect(results.every((r) => r.rate === 7.2)).toBe(true)
  })

  it("CU-04 [P2]: 系统时钟回拨时应视缓存为过期并重新拉取汇率", async () => {
    clearExchangeRateCache()
    const fetchRate = vi.fn(() => Promise.resolve(7.2))
    await resolveExchangeRate("CNY", { now: () => 10_000_000, fetchRate })
    await resolveExchangeRate("CNY", { now: () => 1_000, fetchRate })
    expect(fetchRate).toHaveBeenCalledTimes(2)
  })

  it("UT-01 [P1]: 多行自定义 usageTemplate 带显式 Key 时不得双前缀 AI-Usage:，并清洗控制字符", () => {
    const line = buildUsageTrailer({
      settings: {
        showTokenUsage: true,
        showCost: true,
        usageTemplate: "My-Usage: {total_tokens}\n({cost})\x1b[31m\u2028",
      },
      entry: {
        actor: "opencode-gpt-4o",
        model: "gpt-4o",
        role: "main",
        input: 1000,
        output: 500,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.1,
        steps: 1,
        costKnown: true,
      },
      lang: "en",
      exchange: { currency: "USD", rate: 1, fallbackToUsd: false },
    })
    expect(line).toBeDefined()
    expect(line?.startsWith("My-Usage: ")).toBe(true)
    expect(line).not.toContain("AI-Usage:")
    expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u)
  })

  it("UT-02 [P1]: 自定义模板应遵守 showCost: false / showTokenUsage: false 开关", () => {
    const line = buildUsageTrailer({
      settings: {
        showTokenUsage: true,
        showCost: false,
        usageTemplate: "{actor} {total_tokens} {cost}",
      },
      entry: {
        actor: "opencode-gpt-4o",
        model: "gpt-4o",
        role: "main",
        input: 1000,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0.1,
        steps: 1,
        costKnown: true,
      },
      lang: "en",
      exchange: { currency: "USD", rate: 1, fallbackToUsd: false },
    })
    expect(line).not.toContain("$0.10")
  })

  it("UT-03 [P2]: formatUsageTrailerLine 拒绝连字符开头的非法 trailer key (-bad / ---)", () => {
    expect(formatUsageTrailerLine("-bad: 100", "AI-Usage")).toBe("AI-Usage: -bad: 100")
    expect(formatUsageTrailerLine("---: 100", "AI-Usage")).toBe("AI-Usage: ---: 100")
  })

  it("UT-04 [P2]: totalTokenCount 与 subtractUsageLedgers 清洗负数和 NaN，避免正负抵消或传播 NaN", () => {
    expect(
      totalTokenCount({ input: -100, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 }),
    ).toBe(100)
    const sub = subtractUsageLedgers(
      { ...EMPTY_USAGE_LEDGER, input: Number.NaN, costUsd: Number.NaN },
      EMPTY_USAGE_LEDGER,
    )
    expect(sub.input).toBe(0)
    expect(sub.costUsd).toBe(0)
  })
})

describe("v0.19.5 Coauthor & Settings edge-case reproductions (CA-01..CA-11)", () => {
  it("CA-01 [P1]: 4 字母纯字母关键词带尾边界，不误判 stepwise/seedling/linguist/beamer/museum", () => {
    for (const modelID of ["stepwise-llm", "seedling-v1", "linguist-7b", "beamer-v2", "museum-7b"]) {
      expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, modelID, DEFAULT_COAUTHOR_EMAIL)).toBe(
        DEFAULT_COAUTHOR_EMAIL,
      )
    }
  })

  it("CA-02 [P1]: 4 字母首边界排除数字，不误判 v2beam/0seed/4step/9ling", () => {
    for (const modelID of ["v2beam", "0seed", "4step", "9ling"]) {
      expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, modelID, DEFAULT_COAUTHOR_EMAIL)).toBe(
        DEFAULT_COAUTHOR_EMAIL,
      )
    }
  })

  it("CA-03 [P1]: o1/o3/o4 尾边界仅阻止紧随数字，允许无连字符后缀 o3mini/o1pro/o4mini", () => {
    const gptEmail = "370745680+gpt-moe[bot]@users.noreply.github.com"
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "openai/o3mini", DEFAULT_COAUTHOR_EMAIL)).toBe(
      gptEmail,
    )
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "o1pro", DEFAULT_COAUTHOR_EMAIL)).toBe(gptEmail)
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "o4mini", DEFAULT_COAUTHOR_EMAIL)).toBe(gptEmail)
  })

  it("CA-04 [P1]: >=5 字符与含数字 4 字符关键词应带词边界，不误判 northern-lights/sparkle/my-glm40-model", () => {
    expect(
      resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "northern-lights-7b", DEFAULT_COAUTHOR_EMAIL),
    ).toBe(DEFAULT_COAUTHOR_EMAIL)
    expect(resolveCoauthorEmail(DEFAULT_COAUTHOR_RULES, "sparkle-7b", DEFAULT_COAUTHOR_EMAIL)).toBe(
      DEFAULT_COAUTHOR_EMAIL,
    )
    const rules = [{ keywords: ["glm4"], email: "glm4@example.com" }]
    expect(resolveCoauthorEmail(rules, "my-glm40-model", DEFAULT_COAUTHOR_EMAIL)).toBe(
      DEFAULT_COAUTHOR_EMAIL,
    )
  })

  it("CA-05 [P1]: DEFAULT_COAUTHOR_RULES 更具体的 nemotron 优先于 llama，Reflection-Llama 归属 llama", () => {
    expect(
      resolveCoauthorEmail(
        DEFAULT_COAUTHOR_RULES,
        "nvidia/llama-3.1-nemotron-70b-instruct",
        DEFAULT_COAUTHOR_EMAIL,
      ),
    ).toBe("370973269+nemotron-moe[bot]@users.noreply.github.com")
    expect(
      resolveCoauthorEmail(
        DEFAULT_COAUTHOR_RULES,
        "mattshumer/Reflection-Llama-3.1-70B",
        DEFAULT_COAUTHOR_EMAIL,
      ),
    ).toBe("370981290+llama-moegirl[bot]@users.noreply.github.com")
  })

  it("CA-06 [P1]: normalizeCoauthorRules 过滤清洗后为空或无效的 email，不遮蔽后续规则", () => {
    const rules = normalizeCoauthorRules(
      [
        { keywords: ["claude"], email: "<>" },
        { keywords: ["claude"], email: "real@example.com" },
      ],
      [],
    )
    expect(rules).toHaveLength(1)
    expect(rules[0]?.email).toBe("real@example.com")
  })

  it("CA-07 [P1]: formatCoauthorTrailer 清洗控制字符/Unicode 换行、解包 Name <email> 并校验 @", () => {
    const clean = formatCoauthorTrailer("bot\x1b[31m\u2028X: y", "a@b.com")
    expect(clean).toBeDefined()
    expect(clean).not.toMatch(/[\p{Cc}\u2028\u2029]/u)

    expect(formatCoauthorTrailer("opencode-gpt-5", "Bot <bot@example.com>")).toBe(
      "Co-authored-by: opencode-gpt-5 <bot@example.com>",
    )
    expect(formatCoauthorTrailer("opencode-gpt-5", "not-an-email")).toBeUndefined()
  })

  it("CA-08 [P2]: 末尾带斜杠的 modelID (openai/gpt-5/) 不产生空 {model}", () => {
    expect(renderCoauthorTemplate("opencode-{model}", { modelID: "openai/gpt-5/" })).toBe(
      "opencode-gpt-5",
    )
  })

  it("CA-09 [P2]: formatCoauthorTrailer 将换行替换为空格而非直接黏连相邻词", () => {
    expect(formatCoauthorTrailer("opencode-foo\nbar", "a@b.com")).toBe(
      "Co-authored-by: opencode-foo bar <a@b.com>",
    )
  })

  it("CA-10 [P2]: buildCoauthorTrailers 去重应归一化 Unicode NFC 并折叠多余空白", () => {
    const trailers = buildCoauthorTrailers(
      DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
      { modelID: "caf\u00e9" },
      [],
      [{ modelID: "cafe\u0301" }],
    )
    expect(trailers).toHaveLength(1)
  })

  it("CA-11 [P2]: normalizeSettings 拒绝清洗后变空的 mainTemplate/subagentTemplate 并回退默认值", () => {
    const s = normalizeSettings({ commitAttribution: { mainTemplate: "<>", subagentTemplate: "\0" } })
    expect(buildCoauthorTrailers(s.commitAttribution, { modelID: "gpt-5" }, [])).toHaveLength(1)
  })
})
