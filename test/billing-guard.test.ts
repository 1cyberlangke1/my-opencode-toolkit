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

const DEEPSEEK_WINDOW = { startMinuteUtc: 16 * 60 + 30, endMinuteUtc: 30, label: "off-peak" as const }

describe("时间窗判定（UTC 跨午夜）", () => {
  it("窗口内含起止边界：16:30 算窗内、00:29 算窗内、00:30 不算", () => {
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 16, 30), DEEPSEEK_WINDOW)).toBe(true)
    expect(isInBillingWindow(Date.UTC(2026, 0, 2, 0, 29), DEEPSEEK_WINDOW)).toBe(true)
    expect(isInBillingWindow(Date.UTC(2026, 0, 2, 0, 30), DEEPSEEK_WINDOW)).toBe(false)
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 12, 0), DEEPSEEK_WINDOW)).toBe(false)
    expect(isInBillingWindow(Date.UTC(2026, 0, 1, 23, 59), DEEPSEEK_WINDOW)).toBe(true)
  })

  it("评估输出当前标签与下一次切换倒计时秒数", () => {
    const model = { providerID: "deepseek", id: "deepseek-chat" }
    const inside = evaluateBillingGuard({ now: Date.UTC(2026, 0, 1, 17, 0), model })
    const insideState = inside.timeWindows[0]
    expect(insideState?.inWindow).toBe(true)
    expect(insideState?.windowLabel).toBe("off-peak")
    expect(insideState?.secondsToNextTransition).toBe(27_000)

    const outside = evaluateBillingGuard({ now: Date.UTC(2026, 0, 1, 12, 0), model })
    const outsideState = outside.timeWindows[0]
    expect(outsideState?.inWindow).toBe(false)
    expect(outsideState?.secondsToNextTransition).toBe(16_200)
  })

  it("跨渠道 DeepSeek（如 workbuddy2api）与仅展示名含 DeepSeek 的模型均命中峰谷窗口", () => {
    const now = Date.UTC(2026, 0, 1, 17, 0)
    const byId = evaluateBillingGuard({
      now,
      model: { providerID: "workbuddy2api", id: "deepseek-v4.1-flash-free" },
    })
    expect(byId.timeWindows[0]?.inWindow).toBe(true)
    expect(byId.timeWindows[0]?.windowLabel).toBe("off-peak")

    const byName = evaluateBillingGuard({
      now,
      model: { providerID: "workbuddy2api", id: "wb-free-flash", name: "DeepSeek V4.1 Flash Free" },
    })
    expect(byName.timeWindows[0]?.inWindow).toBe(true)
    expect(byName.timeWindows[0]?.windowLabel).toBe("off-peak")

    const unrelated = evaluateBillingGuard({
      now,
      model: { providerID: "workbuddy2api", id: "other-free", name: "Other Flash" },
    })
    expect(unrelated.timeWindows).toEqual([])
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
    expect(DEFAULT_SETTINGS.billingGuard).toEqual({ enabled: true, placement: "auto" })
    const normalized = normalizeSettings({ billingGuard: { enabled: false, placement: "footer" } })
    expect(normalized.billingGuard).toEqual({ enabled: false, placement: "footer" })
    const fallback = normalizeSettings({ billingGuard: { enabled: "yes", placement: "invalid" } })
    expect(fallback.billingGuard).toEqual({ enabled: true, placement: "auto" })
  })

  it("显示宽度按 CJK 2 列计数与截断", () => {
    expect(displayWidth("计费守护")).toBe(8)
    expect(truncateDisplayWidth("计费守护", 5)).toBe("计费…")
    expect(padEndDisplayWidth("a", 3)).toBe("a  ")
  })
})
