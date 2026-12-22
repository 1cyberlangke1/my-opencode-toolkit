import { asRecord } from "../shared/json.ts"
import {
  clampPercent,
  normalizeEpochMs,
  type QuotaPlanSnapshot,
  type QuotaWindow,
} from "../shared/quota.ts"
import type { StoredProviderCredential } from "./auth-store.ts"

/** 可注入的 HTTP fetch 函数签名（便于单测完全隔离网络）。 */
export type QuotaFetch = (
  url: string,
  init: { readonly headers: Readonly<Record<string, string>>; readonly signal: AbortSignal },
) => Promise<{ readonly ok: boolean; readonly status: number; json(): Promise<unknown> }>

/** 单个第三方套餐配额适配器契约。 */
export type QuotaAdapter = {
  readonly id: string
  readonly authKeys: readonly string[]
  /** 输入：已匹配凭证 + fetch + 当前时间戳；输出：配额快照，无有效配额或失败时返回 `undefined`。 */
  fetch(input: {
    readonly credential: StoredProviderCredential
    readonly fetchImpl: QuotaFetch
    readonly signal: AbortSignal
    readonly now: number
  }): Promise<QuotaPlanSnapshot | undefined>
}

function readFiniteNumber(record: Record<string, unknown> | undefined, ...keys: readonly string[]): number | undefined {
  if (record === undefined) return undefined
  for (const key of keys) {
    const val = record[key]
    if (typeof val === "number" && Number.isFinite(val)) return val
  }
  return undefined
}

async function fetchJson(
  fetchImpl: QuotaFetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<Record<string, unknown> | undefined> {
  try {
    const res = await fetchImpl(url, { headers, signal })
    if (!res.ok) return undefined
    const body = await res.json()
    return asRecord(body)
  } catch {
    return undefined
  }
}

/** OpenCode Go 直连配额适配器（当 TUI 原生 usage.limits 不可用时的兜底，id 与原生一致会自动去重）。 */
const openCodeGoAdapter: QuotaAdapter = {
  id: "opencode-go",
  authKeys: ["opencode", "opencode-go"],
  async fetch({ credential, fetchImpl, signal, now }) {
    const data = await fetchJson(
      fetchImpl,
      "https://opencode.ai/inference/go/v1/usage",
      { Authorization: `Bearer ${credential.token}`, Accept: "application/json" },
      signal,
    )
    if (data === undefined) return undefined
    const usage = asRecord(data["usage"]) ?? data
    const windows: QuotaWindow[] = []
    const specs: readonly (readonly [string, string])[] = [
      ["rolling", "5h"],
      ["weekly", "7d"],
      ["monthly", "30d"],
    ]
    for (const [key, label] of specs) {
      const meter = asRecord(usage[key])
      const percent = readFiniteNumber(meter, "percent", "usedPercent", "used_percent")
      if (meter === undefined || percent === undefined) continue
      const resetsAt = normalizeEpochMs(meter["resetsAt"] ?? meter["resets_at"])
      const status = typeof meter["status"] === "string" ? meter["status"].toLowerCase() : ""
      windows.push({
        id: key,
        label,
        percent: clampPercent(percent),
        limited: meter["limited"] === true || status === "limited" || status === "rate-limited" || percent >= 100,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      })
    }
    if (windows.length === 0) return undefined
    return {
      id: "opencode-go",
      providerIDs: ["opencode-go"],
      label: "OpenCode Go",
      source: "api",
      windows,
      fetchedAt: now,
    }
  },
}

/** Anthropic (Claude Pro / Max OAuth) 配额适配器。 */
const anthropicAdapter: QuotaAdapter = {
  id: "anthropic-oauth",
  authKeys: ["anthropic"],
  async fetch({ credential, fetchImpl, signal, now }) {
    if (credential.type === "api") return undefined
    const data = await fetchJson(
      fetchImpl,
      "https://api.anthropic.com/api/oauth/usage",
      {
        Authorization: `Bearer ${credential.token}`,
        "anthropic-beta": "oauth-2025-04-20",
        Accept: "application/json",
      },
      signal,
    )
    if (data === undefined) return undefined
    const windows: QuotaWindow[] = []
    const specs: readonly (readonly [string, string])[] = [
      ["five_hour", "5h"],
      ["seven_day", "7d"],
      ["seven_day_sonnet", "7d-S"],
    ]
    const rawBuckets: { readonly key: string; readonly label: string; readonly bucket: Record<string, unknown>; readonly util: number }[] = []
    for (const [key, label] of specs) {
      const bucket = asRecord(data[key])
      const util = readFiniteNumber(bucket, "utilization", "percent")
      if (bucket === undefined || util === undefined) continue
      rawBuckets.push({ key, label, bucket, util })
    }
    // Anthropic 返回 0~100 或 0~1；若同响应内存在 (0, 1) 小数比例则整份响应按 0~1 比例归一化（含 utilization === 1 -> 100%）。
    const isRatioScale =
      rawBuckets.some((item) => item.util > 0 && item.util < 1) &&
      rawBuckets.every((item) => item.util >= 0 && item.util <= 1)
    for (const { key, label, bucket, util } of rawBuckets) {
      const percent = clampPercent(
        isRatioScale || (util > 0 && util < 1) ? util * 100 : util,
      )
      const resetsAt = normalizeEpochMs(bucket["resets_at"] ?? bucket["resetsAt"])
      windows.push({
        id: key,
        label,
        percent,
        limited: percent >= 100,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      })
    }
    if (windows.length === 0) return undefined
    return {
      id: "anthropic-oauth",
      providerIDs: ["anthropic", "claude-agent"],
      label: "Claude Plan",
      source: "oauth",
      windows,
      fetchedAt: now,
    }
  },
}

/** OpenAI (ChatGPT Plus / Pro / Codex OAuth) 配额适配器。 */
const openaiCodexAdapter: QuotaAdapter = {
  id: "openai-codex",
  authKeys: ["openai", "chatgpt", "codex"],
  async fetch({ credential, fetchImpl, signal, now }) {
    if (credential.type === "api") return undefined
    const headers: Record<string, string> = {
      Authorization: `Bearer ${credential.token}`,
      Accept: "application/json",
    }
    if (credential.accountId !== undefined) {
      headers["ChatGPT-Account-Id"] = credential.accountId
    }
    const data = await fetchJson(fetchImpl, "https://chatgpt.com/backend-api/wham/usage", headers, signal)
    if (data === undefined) return undefined

    const rateLimit = asRecord(data["rate_limit"])
    if (rateLimit === undefined) return undefined
    const windows: QuotaWindow[] = []
    const specs: readonly (readonly [string, string])[] = [
      ["primary_window", "5h"],
      ["secondary_window", "7d"],
    ]
    for (const [key, label] of specs) {
      const win = asRecord(rateLimit[key])
      const percent = readFiniteNumber(win, "used_percent", "percent")
      if (win === undefined || percent === undefined) continue
      const resetsAt = normalizeEpochMs(win["reset_at"] ?? win["resets_at"])
      windows.push({
        id: key,
        label,
        percent: clampPercent(percent),
        limited: rateLimit["limit_reached"] === true || percent >= 100,
        ...(resetsAt === undefined ? {} : { resetsAt }),
      })
    }
    if (windows.length === 0) return undefined
    const planType = typeof data["plan_type"] === "string" && data["plan_type"].trim().length > 0
      ? `OpenAI ${data["plan_type"].trim()}`
      : "OpenAI Plan"
    return {
      id: "openai-codex",
      providerIDs: ["openai"],
      label: planType,
      source: "oauth",
      windows,
      fetchedAt: now,
    }
  },
}

/** GitHub Copilot 订阅配额适配器。 */
const githubCopilotAdapter: QuotaAdapter = {
  id: "github-copilot",
  authKeys: ["github-copilot", "copilot"],
  async fetch({ credential, fetchImpl, signal, now }) {
    const data = await fetchJson(
      fetchImpl,
      "https://api.github.com/copilot_internal/user",
      {
        Authorization: `Bearer ${credential.token}`,
        Accept: "application/json",
        "User-Agent": "my-opencode-toolkit",
      },
      signal,
    )
    if (data === undefined) return undefined
    const snapshots = asRecord(data["quota_snapshots"])
    if (snapshots === undefined) return undefined
    const resetAt = normalizeEpochMs(data["quota_reset_date_utc"] ?? data["quota_reset_date"])
    const windows: QuotaWindow[] = []

    const premium = asRecord(snapshots["premium_interactions"])
    if (premium !== undefined && premium["unlimited"] !== true) {
      const percentRemaining = readFiniteNumber(premium, "percent_remaining")
      const entitlement = readFiniteNumber(premium, "entitlement")
      const remaining = readFiniteNumber(premium, "remaining")
      const usedPercent =
        percentRemaining !== undefined
          ? clampPercent(100 - percentRemaining)
          : entitlement !== undefined && entitlement > 0 && remaining !== undefined
            ? clampPercent(((entitlement - remaining) / entitlement) * 100)
            : undefined
      if (usedPercent !== undefined) {
        const detail =
          entitlement !== undefined && remaining !== undefined
            ? `${String(Math.max(0, Math.round(entitlement - remaining)))}/${String(Math.round(entitlement))}`
            : undefined
        windows.push({
          id: "premium",
          label: "Prem",
          percent: usedPercent,
          limited: usedPercent >= 100,
          ...(resetAt === undefined ? {} : { resetsAt: resetAt }),
          ...(detail === undefined ? {} : { detail }),
        })
      }
    }

    if (windows.length === 0) return undefined
    return {
      id: "github-copilot",
      providerIDs: ["github-copilot"],
      label: "GitHub Copilot",
      source: "oauth",
      windows,
      fetchedAt: now,
    }
  },
}

/** 默认内置的已登录套餐适配器列表（顺序即展示顺序）。 */
export const DEFAULT_QUOTA_ADAPTERS: readonly QuotaAdapter[] = [
  openCodeGoAdapter,
  anthropicAdapter,
  openaiCodexAdapter,
  githubCopilotAdapter,
]
