/**
 * 计费守护纯逻辑测试：规则声明/校验/合并、官方 5 分钟 TTL 表与跨渠道模糊匹配、
 * 时间窗倒计时、悬崖判定、缓存丢失警告、响应式布局决议、设置归一化与显示宽度。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterEach, describe, expect, it } from "vitest"

import {
  evaluateBillingGuard,
  formatBillingClock,
  formatBillingDuration,
  isInBillingWindow,
  resolveBillingLayout,
} from "../src/shared/billing-guard.ts"
import {
  BUILTIN_BILLING_RULES,
  OFFICIAL_5M_CACHE_TTL_RULES,
  billingRulesPath,
  defineBillingRule,
  loadBillingRules,
  mergeBillingRules,
  parseBillingRules,
  parseBillingRulesJson,
  type BillingRule,
} from "../src/shared/billing-rules.ts"
import { displayWidth, padEndDisplayWidth, truncateDisplayWidth } from "../src/shared/display-width.ts"
import { fuzzyMatchCanonicalModel } from "../src/shared/model-fuzzy.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"

const tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "billing-guard-"))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const CROSS_MIDNIGHT_WINDOW = { startMinuteUtc: 16 * 60 + 30, endMinuteUtc: 30, label: "off-peak" as const }

describe("时间窗判定（UTC 跨午夜 + 工作日峰谷）", () => {
  it("跨午夜窗口含起止边界：16:30 算窗内、00:29 算窗内、00:30 不算", () => {
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 16, 30), CROSS_MIDNIGHT_WINDOW)).toBe(true)
    expect(isInBillingWindow(Date.UTC(2026, 0, 2, 0, 29), CROSS_MIDNIGHT_WINDOW)).toBe(true)
    expect(isInBillingWindow(Date.UTC(2026, 0, 2, 0, 30), CROSS_MIDNIGHT_WINDOW)).toBe(false)
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 12, 0), CROSS_MIDNIGHT_WINDOW)).toBe(false)
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 23, 59), CROSS_MIDNIGHT_WINDOW)).toBe(true)
  })

  it("DeepSeek V4 官方 2026 峰谷规则：周一至周五 01:00–04:00 & 06:00–10:00 UTC 为高峰，其余与周末全天低谷", () => {
    const model = { providerID: "workbuddy2api", id: "deepseek-v4.1-flash" }

    // 2026-12-14（周一）02:00 UTC（北京时间 10:00）→ 上午高峰，距 04:00 UTC 结束 2h
    const monMorningPeak = evaluateBillingGuard({ now: Date.UTC(2026, 11, 14, 2, 0), model })
    expect(monMorningPeak.timeWindows[0]?.inWindow).toBe(true)
    expect(monMorningPeak.timeWindows[0]?.windowLabel).toBe("peak")
    expect(monMorningPeak.timeWindows[0]?.secondsToNextTransition).toBe(2 * 3600)

    // 2026-12-14（周一）05:00 UTC（北京时间 13:00）→ 午间低谷，距 06:00 UTC 下午高峰 1h
    const monLunchOffPeak = evaluateBillingGuard({ now: Date.UTC(2026, 11, 14, 5, 0), model })
    expect(monLunchOffPeak.timeWindows[0]?.inWindow).toBe(false)
    expect(monLunchOffPeak.timeWindows[0]?.windowLabel).toBe("off-peak")
    expect(monLunchOffPeak.timeWindows[0]?.secondsToNextTransition).toBe(3600)

    // 2026-12-14（周一）08:00 UTC（北京时间 16:00）→ 下午高峰，距 10:00 UTC 结束 2h
    const monAfternoonPeak = evaluateBillingGuard({ now: Date.UTC(2026, 11, 14, 8, 0), model })
    expect(monAfternoonPeak.timeWindows[0]?.inWindow).toBe(true)
    expect(monAfternoonPeak.timeWindows[0]?.windowLabel).toBe("peak")
    expect(monAfternoonPeak.timeWindows[0]?.secondsToNextTransition).toBe(2 * 3600)

    // 2026-12-13（周日）06:48 UTC（北京时间 14:48）→ 周末全天低谷，距周一 01:00 UTC 18h12m
    const sunOffPeak = evaluateBillingGuard({ now: Date.UTC(2026, 11, 13, 6, 48), model })
    expect(sunOffPeak.timeWindows[0]?.inWindow).toBe(false)
    expect(sunOffPeak.timeWindows[0]?.windowLabel).toBe("off-peak")
    expect(sunOffPeak.timeWindows[0]?.secondsToNextTransition).toBe(18 * 3600 + 12 * 60)

    // 2026-12-18（周五）10:00 UTC（北京时间 18:00）→ 跨整个周末倒计时到下周一 01:00 UTC（63h）
    const friEvening = evaluateBillingGuard({ now: Date.UTC(2026, 11, 18, 10, 0), model })
    expect(friEvening.timeWindows[0]?.inWindow).toBe(false)
    expect(friEvening.timeWindows[0]?.windowLabel).toBe("off-peak")
    expect(friEvening.timeWindows[0]?.secondsToNextTransition).toBe(63 * 3600)
  })

  it("结构化模糊匹配：仅 DeepSeek V4 系列各渠道变体命中峰谷，V3/R1/Coder 等旧模型严格排除", () => {
    const now = Date.UTC(2026, 11, 14, 2, 0) // 周一高峰
    const shouldMatch = [
      { providerID: "deepseek", id: "deepseek-flash" },
      { providerID: "deepseek", id: "deepseek-v4.1-flash" },
      { providerID: "deepseek", id: "deepseek-v4.1-flash-1017" },
      { providerID: "workbuddy2api", id: "deepseek-v4-1-flash-free" },
      { providerID: "workbuddy2api", id: "deepseek-v41-flash" },
      { providerID: "openrouter", id: "deepseek/deepseek-v4.1-flash:free" },
      { providerID: "workbuddy2api", id: "wb-free-flash", name: "DeepSeek V4.1 Flash Free" },
      { providerID: "deepseek", id: "deepseek-v4-flash-vision-exp" },
      { providerID: "deepseek", id: "deepseek-v4-pro" },
      { providerID: "deepseek", id: "deepseek-v4-pro-0813" },
      { providerID: "custom", id: "DeepSeek_V4_Pro_Free" },
      { providerID: "custom", id: "deepsek-v4-flash-free" },
    ]
    for (const model of shouldMatch) {
      const state = evaluateBillingGuard({ now, model })
      expect(state.timeWindows[0]?.ruleId).toBe("deepseek-v4-peak-off-peak")
      expect(state.timeWindows[0]?.windowLabel).toBe("peak")
    }

    const shouldNotMatch = [
      { providerID: "deepseek", id: "deepseek-chat" },
      { providerID: "deepseek", id: "deepseek-reasoner" },
      { providerID: "deepseek", id: "deepseek-v3" },
      { providerID: "deepseek", id: "deepseek-v3.2" },
      { providerID: "deepseek", id: "deepseek-v3-flash" },
      { providerID: "deepseek", id: "deepseek-r1" },
      { providerID: "deepseek", id: "deepseek-coder" },
      { providerID: "workbuddy2api", id: "other-free", name: "Other Flash" },
      { providerID: "google", id: "gemini-2.5-flash" },
    ]
    for (const model of shouldNotMatch) {
      const state = evaluateBillingGuard({ now, model })
      expect(state.timeWindows).toEqual([])
    }

    expect(fuzzyMatchCanonicalModel("deepseek-v4.1-flash", "deepseek-v4.1-flash")).toBe(true)
    expect(fuzzyMatchCanonicalModel("deepseek-v3", "deepseek-v4-pro")).toBe(false)
  })

  it("时长与时钟格式化", () => {
    expect(formatBillingDuration(45)).toBe("45s")
    expect(formatBillingDuration(12 * 60)).toBe("12m")
    expect(formatBillingDuration(2 * 3600 + 5 * 60)).toBe("2h05m")
    expect(formatBillingDuration(-10)).toBe("0s")
    expect(formatBillingClock(0)).toBe("00:00")
    expect(formatBillingClock(61)).toBe("01:01")
    expect(formatBillingClock(3661)).toBe("61:01")
  })
})

describe("长上下文悬崖", () => {
  const claude = { providerID: "anthropic", id: "claude-sonnet-4" }

  it("90% 起 approaching、达到阈值 crossed", () => {
    const near = evaluateBillingGuard({ now: 0, model: claude, estimatedTokens: 190_000 })
    expect(near.nearestCliff?.status).toBe("approaching")
    expect(near.warnings.map((warning) => warning.kind)).toContain("cliff-approaching")

    const over = evaluateBillingGuard({ now: 0, model: claude, estimatedTokens: 210_000 })
    expect(over.nearestCliff?.status).toBe("crossed")
    expect(over.warnings[0]?.kind).toBe("cliff-crossed")
  })

  it("跨渠道 GPT 128k 悬崖模糊命中；未知模型没有悬崖", () => {
    const gpt = evaluateBillingGuard({
      now: 0,
      model: { providerID: "openrouter", id: "openai/gpt-5" },
      estimatedTokens: 128_000,
    })
    expect(gpt.nearestCliff?.thresholdTokens).toBe(128_000)
    expect(gpt.nearestCliff?.status).toBe("crossed")

    const other = evaluateBillingGuard({
      now: 0,
      model: { providerID: "acme", id: "other-1" },
      estimatedTokens: 1_000_000,
    })
    expect(other.cliffs).toEqual([])
  })
})

describe("官方 5 分钟缓存 TTL 表与模糊匹配", () => {
  const at = Date.UTC(2026, 0, 1, 12, 0, 0)
  const anthropic = { providerID: "anthropic", id: "claude-sonnet-4" }

  it("充裕、临期、过期三态", () => {
    const ok = evaluateBillingGuard({ now: at + 100_000, model: anthropic, cacheAnchors: [{ at }] })
    expect(ok.nearestCache?.ttlSeconds).toBe(300)
    expect(ok.nearestCache?.remainingSeconds).toBe(200)
    expect(ok.nearestCache?.status).toBe("ok")

    const soon = evaluateBillingGuard({ now: at + 250_000, model: anthropic, cacheAnchors: [{ at }] })
    expect(soon.nearestCache?.status).toBe("expiring")

    const expired = evaluateBillingGuard({ now: at + 301_000, model: anthropic, cacheAnchors: [{ at }] })
    expect(expired.nearestCache?.status).toBe("expired")
  })

  it("官方 5 分钟 TTL 表按关键词模糊匹配跨渠道 Claude 模型", () => {
    expect(OFFICIAL_5M_CACHE_TTL_RULES.map((rule) => rule.id)).toEqual(["claude-cache-ttl"])
    const models = [
      { providerID: "openrouter", id: "anthropic/claude-sonnet-4" },
      { providerID: "bedrock", id: "us.anthropic.claude-3-7-sonnet-20250219-v1:0" },
      { providerID: "my-proxy", id: "Claude-Opus-4" },
    ]
    for (const model of models) {
      const state = evaluateBillingGuard({ now: at + 60_000, model, cacheAnchors: [{ at }] })
      expect(state.nearestCache?.ttlSeconds).toBe(300)
      expect(state.nearestCache?.remainingSeconds).toBe(240)
    }
  })

  it("未在官方 5 分钟 TTL 表内的模型（OpenAI / DeepSeek / Gemini / 未知模型）不套用默认 5 分钟倒计时", () => {
    const models = [
      { providerID: "openai", id: "gpt-5" },
      { providerID: "deepseek", id: "deepseek-chat" },
      { providerID: "google", id: "gemini-2.5-pro" },
      { providerID: "acme", id: "unknown-model" },
    ]
    for (const model of models) {
      const state = evaluateBillingGuard({ now: at + 60_000, model, cacheAnchors: [{ at }] })
      expect(state.caches).toEqual([])
      expect(state.nearestCache).toBeUndefined()
    }
  })

  it("锚点自带 TTL（如 1 小时缓存）优先于规则 TTL", () => {
    const state = evaluateBillingGuard({
      now: at + 600_000,
      model: { providerID: "acme", id: "custom" },
      cacheAnchors: [{ at, ttlSeconds: 3600 }],
    })
    expect(state.nearestCache?.ttlSeconds).toBe(3600)
    expect(state.nearestCache?.remainingSeconds).toBe(3000)
  })
})

describe("规则校验、合并与用户文件加载", () => {
  it("逐条校验并支持 modelKeywords 去重冻结", () => {
    const parsed = parseBillingRules([
      { id: "ok", kind: "cache-ttl", label: "OK", modelKeywords: [" Claude ", "", "claude"], ttlSeconds: 600 },
      { id: "", kind: "cache-ttl", label: "bad", ttlSeconds: 600 },
      { id: "bad-kind", kind: "nope", label: "bad" },
    ])
    expect(parsed.map((rule) => rule.id)).toEqual(["ok"])
    expect(parsed[0]?.modelKeywords).toEqual(["claude"])
    expect(Object.isFrozen(parsed[0]?.modelKeywords)).toBe(true)
    expect(parseBillingRulesJson("{broken")).toEqual([])
  })

  it("合并与从配置目录加载用户规则", async () => {
    const dir = await tempDir()
    const missing = await loadBillingRules(dir)
    expect(missing.map((rule) => rule.id)).toEqual(BUILTIN_BILLING_RULES.map((rule) => rule.id))

    await writeFile(
      billingRulesPath(dir),
      JSON.stringify({
        rules: [{ id: "mine", kind: "cache-ttl", label: "Mine", provider: "acme", ttlSeconds: 900 }],
      }),
      "utf8",
    )
    const loaded = await loadBillingRules(dir)
    expect(await readFile(billingRulesPath(dir), "utf8")).toContain("mine")
    expect(loaded.some((rule) => rule.id === "mine")).toBe(true)

    const merged = mergeBillingRules(BUILTIN_BILLING_RULES, [
      defineBillingRule({ id: "custom", kind: "cache-ttl", label: "C", ttlSeconds: 120 }),
    ] as readonly BillingRule[])
    expect(merged).toHaveLength(BUILTIN_BILLING_RULES.length + 1)
  })
})

describe("布局、设置与显示宽度", () => {
  it("响应式布局与设置归一化", () => {
    expect(resolveBillingLayout("auto", 120, true)).toEqual({ sidebar: true, footer: false, tier: "full" })
    expect(resolveBillingLayout("auto", 99, true)).toEqual({ sidebar: false, footer: true, tier: "compact" })
    expect(DEFAULT_SETTINGS.billingGuard).toEqual({ enabled: true, placement: "both" })
    const normalized = normalizeSettings({ billingGuard: { enabled: false, placement: "footer" } })
    expect(normalized.billingGuard).toEqual({ enabled: false, placement: "footer" })
    const fallback = normalizeSettings({ billingGuard: { enabled: "yes", placement: "invalid" } })
    expect(fallback.billingGuard).toEqual({ enabled: true, placement: "both" })
  })

  it("显示宽度按 CJK 2 列计数与截断", () => {
    expect(displayWidth("计费守护")).toBe(8)
    expect(truncateDisplayWidth("计费守护", 5)).toBe("计费…")
    expect(padEndDisplayWidth("a", 3)).toBe("a  ")
  })
})
