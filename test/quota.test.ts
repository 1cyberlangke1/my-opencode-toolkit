import { describe, expect, it } from "vitest"

import { DEFAULT_QUOTA_ADAPTERS, type QuotaAdapter, type QuotaFetch } from "../src/quota/adapters.ts"
import { parseAuthJson, parseCredentialRows, type StoredProviderCredential } from "../src/quota/auth-store.ts"
import { createQuotaService } from "../src/quota/index.ts"
import {
  collectActiveModelRefs,
  filterVisibleQuotaPlans,
  formatQuotaReset,
  mergeQuotaPlans,
  normalizeUsageLimitsToPlans,
  renderProgressBar,
  summarizeQuotaPeak,
  type QuotaPlanSnapshot,
} from "../src/shared/quota.ts"
import { DEFAULT_SETTINGS, normalizeSettings } from "../src/shared/settings.ts"

function mockResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  }
}

describe("quota settings normalization", () => {
  it("默认启用 plan-only 模式且不隐藏任何已登录套餐", () => {
    expect(DEFAULT_SETTINGS.quota).toEqual({
      displayMode: "plan-only",
      disabledPlans: [],
    })
    const normalized = normalizeSettings({
      quota: {
        displayMode: "invalid-mode",
        disabledPlans: ["  anthropic-oauth ", "ANTHROPIC-OAUTH", "", "openai-codex"],
      },
    })
    expect(normalized.quota.displayMode).toBe("plan-only")
    expect(normalized.quota.disabledPlans).toEqual(["anthropic-oauth", "openai-codex"])
  })

  it("支持 always 与 off 模式", () => {
    expect(normalizeSettings({ quota: { displayMode: "always" } }).quota.displayMode).toBe("always")
    expect(normalizeSettings({ quota: { displayMode: "off" } }).quota.displayMode).toBe("off")
  })
})

describe("normalizeUsageLimitsToPlans & mergeQuotaPlans", () => {
  it("归一化 OpenCode Go 与 Console Budgets 并把秒级时间戳转为毫秒", () => {
    const plans = normalizeUsageLimitsToPlans(
      {
        go: {
          rolling: { percent: 42.34, limited: false, resetsAt: 1_800_000_000 },
          weekly: { percent: 80, limited: false, resetsAt: 1_800_500_000_000 },
          monthly: { percent: 100, limited: true, resetsAt: 0 },
        },
        budgets: [
          {
            id: "b1",
            limit: 50,
            spent: 12.5,
            coverage: "models",
            models: [{ providerID: "Anthropic", modelID: "claude-sonnet-4", name: "Claude Sonnet 4" }],
            resetsAt: 1_800_900_000,
          },
        ],
      },
      1_700_000_000_000,
    )

    expect(plans).toHaveLength(2)
    expect(plans[0]?.id).toBe("opencode-go")
    expect(plans[0]?.windows[0]).toEqual({
      id: "rolling",
      label: "5h",
      percent: 42.3,
      limited: false,
      resetsAt: 1_800_000_000_000,
    })
    expect(plans[0]?.windows[2]?.limited).toBe(true)
    expect(plans[0]?.windows[2]?.resetsAt).toBeUndefined()

    expect(plans[1]?.id).toBe("opencode-budgets")
    expect(plans[1]?.modelIDs).toEqual(["anthropic/claude-sonnet-4"])
    expect(plans[1]?.windows[0]?.percent).toBe(25)
    expect(plans[1]?.windows[0]?.detail).toBe("$12.50/$50.00")
  })

  it("合并时原生套餐优先且按 id 去重", () => {
    const nativePlan: QuotaPlanSnapshot = {
      id: "opencode-go",
      providerIDs: ["opencode"],
      label: "OpenCode Go (native)",
      source: "native",
      windows: [{ id: "rolling", label: "5h", percent: 15, limited: false }],
      fetchedAt: 1,
    }
    const serverDuplicate: QuotaPlanSnapshot = {
      ...nativePlan,
      label: "OpenCode Go (server)",
      source: "api",
    }
    const claudePlan: QuotaPlanSnapshot = {
      id: "anthropic-oauth",
      providerIDs: ["anthropic"],
      label: "Claude",
      source: "oauth",
      windows: [{ id: "five_hour", label: "5h", percent: 55, limited: false }],
      fetchedAt: 1,
    }
    const merged = mergeQuotaPlans([nativePlan], [serverDuplicate, claudePlan])
    expect(merged.map((p) => p.label)).toEqual(["OpenCode Go (native)", "Claude"])
  })
})

describe("filterVisibleQuotaPlans", () => {
  const goPlan: QuotaPlanSnapshot = {
    id: "opencode-go",
    providerIDs: ["opencode-go"],
    label: "OpenCode Go",
    source: "native",
    windows: [{ id: "rolling", label: "5h", percent: 35, limited: false }],
    fetchedAt: 1,
  }
  const claudePlan: QuotaPlanSnapshot = {
    id: "anthropic-oauth",
    providerIDs: ["anthropic"],
    label: "Claude",
    source: "oauth",
    windows: [{ id: "five_hour", label: "5h", percent: 60, limited: false }],
    fetchedAt: 1,
  }
  const modelScopedBudget: QuotaPlanSnapshot = {
    id: "opencode-budgets",
    providerIDs: ["openai"],
    modelIDs: ["openai/gpt-5"],
    label: "OpenCode Console",
    source: "native",
    windows: [{ id: "b1", label: "budget", percent: 50, limited: false }],
    fetchedAt: 1,
  }

  it("plan-only 默认模式：opencode 免费/Zen 模型不误触 OpenCode Go，仅 opencode-go 模型命中", () => {
    const freeModel = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "opencode", modelID: "minimax-m2.5-free" },
      subagents: [],
    })
    expect(freeModel).toEqual([])

    const goModel = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "opencode-go", modelID: "kimi-k3" },
      subagents: [],
    })
    expect(goModel.map((p) => p.id)).toEqual(["opencode-go"])
  })

  it("plan-only 默认模式：主会话命中对应套餐才显示", () => {
    const visible = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "anthropic", modelID: "claude-sonnet-4" },
      subagents: [],
    })
    expect(visible.map((p) => p.id)).toEqual(["anthropic-oauth"])
  })

  it("plan-only 模式：仅运行中子代理（outcome === undefined）计入活跃模型，已结束子代理不再触发配额显示", () => {
    const runningSubagent = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "magpie", modelID: "workbuddy-ai/deepseek-v4.1-flash" },
      subagents: [{ providerID: "opencode-go", modelID: "kimi-k3" }],
    })
    expect(runningSubagent.map((p) => p.id)).toEqual(["opencode-go"])

    const finishedSubagent = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "magpie", modelID: "workbuddy-ai/deepseek-v4.1-flash" },
      subagents: [
        { providerID: "opencode-go", modelID: "kimi-k3", outcome: "succeeded" },
        { providerID: "anthropic", modelID: "claude-sonnet-4", outcome: "failed" },
      ],
    })
    expect(finishedSubagent).toEqual([])
  })

  it("plan-only 模式：主会话未用套餐模型，但有存活子代理调用套餐模型时显示；子代理全部清理后立即隐藏", () => {
    const withSubagent = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "deepseek", modelID: "deepseek-chat" },
      subagents: [{ providerID: "anthropic", modelID: "claude-sonnet-4" }],
    })
    expect(withSubagent.map((p) => p.id)).toEqual(["anthropic-oauth"])

    const afterCleared = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "deepseek", modelID: "deepseek-chat" },
      subagents: [],
    })
    expect(afterCleared).toEqual([])
  })

  it("modelIDs 限定型预算只匹配指定模型", () => {
    const unmatched = filterVisibleQuotaPlans({
      plans: [modelScopedBudget],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "openai", modelID: "gpt-4o-mini" },
      subagents: [],
    })
    expect(unmatched).toEqual([])

    const matched = filterVisibleQuotaPlans({
      plans: [modelScopedBudget],
      settings: { displayMode: "plan-only", disabledPlans: [] },
      activeModel: { providerID: "openai", modelID: "gpt-5" },
      subagents: [],
    })
    expect(matched.map((p) => p.id)).toEqual(["opencode-budgets"])
  })

  it("always 模式显示全部未禁用套餐；disabledPlans 可按套餐关闭；off 模式全部隐藏", () => {
    const always = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "always", disabledPlans: ["opencode-go"] },
      activeModel: { providerID: "deepseek", modelID: "deepseek-chat" },
      subagents: [],
    })
    expect(always.map((p) => p.id)).toEqual(["anthropic-oauth"])

    const off = filterVisibleQuotaPlans({
      plans: [goPlan, claudePlan],
      settings: { displayMode: "off", disabledPlans: [] },
      activeModel: { providerID: "anthropic", modelID: "claude-sonnet-4" },
      subagents: [],
    })
    expect(off).toEqual([])
  })

  it("collectActiveModelRefs 去重并忽略空 providerID", () => {
    const refs = collectActiveModelRefs(
      { providerID: "Anthropic", modelID: "claude-sonnet-4" },
      [
        { providerID: "anthropic", modelID: "claude-sonnet-4" },
        { providerID: "openai", modelID: "gpt-5" },
        { providerID: "" },
      ],
    )
    expect(refs).toEqual([
      { providerID: "anthropic", modelID: "claude-sonnet-4" },
      { providerID: "openai", modelID: "gpt-5" },
    ])
  })
})

describe("auth-store & third-party adapters & quotaService", () => {
  it("parseAuthJson 解析多种凭证形状并忽略非法字段", () => {
    const map = parseAuthJson(
      JSON.stringify({
        Anthropic: { type: "oauth", access: "ant-tok", expires: 9999999999999 },
        openai: { type: "oauth", access: "oai-tok", accountId: "acct_1" },
        "github-copilot": { type: "oauth", access: "gh-tok" },
        opencode: { type: "api", key: "oc-key" },
        broken: { type: "oauth", access: "   " },
      }),
    )
    expect(map.get("anthropic")?.token).toBe("ant-tok")
    expect(map.get("openai")?.accountId).toBe("acct_1")
    expect(map.get("github-copilot")?.token).toBe("gh-tok")
    expect(map.get("opencode")?.token).toBe("oc-key")
    expect(map.has("broken")).toBe(false)
  })

  it("parseCredentialRows 优先取 active=1、跳过 active=0，并把 type=key 归一化为 api", () => {
    const map = parseCredentialRows([
      {
        integration_id: "opencode",
        value: JSON.stringify({ type: "oauth", access: "stale-oauth", metadata: { accountId: "acct_old" } }),
        active: 0,
        time_updated: 200,
      },
      {
        integration_id: "opencode",
        value: JSON.stringify({ type: "key", key: "active-go-key" }),
        active: 1,
        time_updated: 100,
      },
      {
        integration_id: "openai",
        value: JSON.stringify({ type: "oauth", access: "oai-tok", metadata: { accountId: "acct_meta" } }),
        active: null,
        time_updated: 50,
      },
    ])
    expect(map.get("opencode")).toEqual({ providerID: "opencode", type: "api", token: "active-go-key" })
    expect(map.get("openai")).toEqual({
      providerID: "openai",
      type: "oauth",
      token: "oai-tok",
      accountId: "acct_meta",
    })
  })

  it("createQuotaService 并发查询四个已登录适配器并隔离单点失败、支持 TTL 缓存与失效", async () => {
    const calls: string[] = []
    let nowValue = 1_700_000_000_000
    const creds = new Map<string, StoredProviderCredential>([
      ["opencode", { providerID: "opencode", type: "api", token: "oc-key" }],
      ["anthropic", { providerID: "anthropic", type: "oauth", token: "ant-tok" }],
      ["openai", { providerID: "openai", type: "oauth", token: "oai-tok", accountId: "acct_1" }],
      ["github-copilot", { providerID: "github-copilot", type: "oauth", token: "gh-tok" }],
    ])

    const fetchImpl: QuotaFetch = (url) => {
      calls.push(url)
      if (url.includes("opencode.ai")) {
        return Promise.resolve(
          mockResponse({
            usage: {
              rolling: { status: "ok", percent: 20, resetsAt: "2026-12-22T18:19:41.000Z" },
              weekly: { status: "limited", percent: 45, resetsAt: "2026-12-28T00:00:00.000Z" },
            },
          }),
        )
      }
      if (url.includes("api.anthropic.com")) {
        return Promise.resolve(
          mockResponse({
            five_hour: { utilization: 62.5, resets_at: "2026-12-22T12:00:00Z" },
            seven_day: { utilization: 31, resets_at: "2026-12-28T00:00:00Z" },
          }),
        )
      }
      if (url.includes("chatgpt.com")) {
        // 模拟单点失败：不得影响其余 3 个套餐
        return Promise.resolve(mockResponse({}, 401))
      }
      if (url.includes("api.github.com")) {
        return Promise.resolve(
          mockResponse({
            quota_reset_date_utc: "2027-01-01T00:00:00Z",
            quota_snapshots: {
              premium_interactions: {
                entitlement: 300,
                remaining: 150,
                percent_remaining: 50,
                unlimited: false,
              },
            },
          }),
        )
      }
      return Promise.resolve(mockResponse({}, 404))
    }

    const service = createQuotaService({
      adapters: DEFAULT_QUOTA_ADAPTERS,
      readAuth: () => Promise.resolve(creds),
      fetchImpl,
      ttlMs: 30_000,
      now: () => nowValue,
    })

    // 并发去重：同时发两次请求，每个适配器只打一次上游
    const [r1, r2] = await Promise.all([service.getSnapshot(), service.getSnapshot()])
    expect(r1).toEqual(r2)
    expect(calls).toHaveLength(4)
    expect(r1.plans.map((p) => p.id)).toEqual(["opencode-go", "anthropic-oauth", "github-copilot"])
    expect(r1.plans[0]?.windows[0]?.percent).toBe(20)
    expect(r1.plans[0]?.windows[1]?.limited).toBe(true)
    expect(r1.plans[1]?.windows[0]?.percent).toBe(62.5)
    expect(r1.plans[2]?.windows[0]?.percent).toBe(50)
    expect(r1.plans[2]?.windows[0]?.detail).toBe("150/300")

    // TTL 内命中缓存，不再请求上游
    nowValue += 10_000
    await service.getSnapshot()
    expect(calls).toHaveLength(4)

    // invalidate 后重新拉取
    service.invalidate()
    await service.getSnapshot()
    expect(calls).toHaveLength(8)
  })

  it("in-flight 期间调用 invalidate 时，旧请求回包不会污染缓存，后续调用立即重拉新凭证", async () => {
    let enteredFirst!: () => void
    const firstEntered = new Promise<void>((resolve) => {
      enteredFirst = resolve
    })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let version = 1
    const service = createQuotaService({
      adapters: DEFAULT_QUOTA_ADAPTERS.slice(0, 1),
      readAuth: () =>
        Promise.resolve(
          new Map<string, StoredProviderCredential>([
            ["opencode", { providerID: "opencode", type: "api", token: `tok-${String(version)}` }],
          ]),
        ),
      fetchImpl: async (_url, init) => {
        const isFirst = init.headers["Authorization"] === "Bearer tok-1"
        if (isFirst) {
          enteredFirst()
          await firstGate
        }
        return mockResponse({
          usage: {
            rolling: { status: "ok", percent: isFirst ? 11 : 77, resetsAt: "2026-12-22T18:19:41.000Z" },
          },
        })
      },
      ttlMs: 30_000,
    })

    const p1 = service.getSnapshot()
    await firstEntered
    // 第一个请求已发出且尚在飞，此时切换凭证并 invalidate
    version = 2
    service.invalidate()
    const p2 = service.getSnapshot()
    const r2 = await p2
    expect(r2.plans[0]?.windows[0]?.percent).toBe(77)

    // 旧请求后到达，不得覆盖新缓存
    releaseFirst()
    const r1 = await p1
    expect(r1.plans[0]?.windows[0]?.percent).toBe(11)

    // 后续命中缓存的必须是新凭证结果（77%），而不是被慢回包污染的 11%
    const r3 = await service.getSnapshot()
    expect(r3.plans[0]?.windows[0]?.percent).toBe(77)
  })
  it("上游瞬时超时或失败时保留上次成功快照，且不把全空失败结果缓存 30 秒", async () => {
    let clock = 10_000
    let shouldFail = false
    let calls = 0
    const flakyAdapter: QuotaAdapter = {
      id: "opencode-go",
      authKeys: ["opencode"],
      fetch({ now }) {
        calls += 1
        if (shouldFail) return Promise.resolve(undefined)
        return Promise.resolve({
          id: "opencode-go",
          providerIDs: ["opencode-go"],
          label: "OpenCode Go",
          source: "api",
          fetchedAt: now,
          windows: [{ id: "rolling", label: "5h", percent: 33, limited: false }],
        })
      },
    }
    const creds = new Map<string, StoredProviderCredential>([
      ["opencode", { providerID: "opencode", type: "api", token: "k1" }],
    ])
    const service = createQuotaService({
      adapters: [flakyAdapter],
      readAuth: () => Promise.resolve(creds),
      ttlMs: 1_000,
      now: () => clock,
    })

    // 1. 首次拉取成功
    const first = await service.getSnapshot()
    expect(first.plans).toHaveLength(1)
    expect(first.plans[0]?.windows[0]?.percent).toBe(33)

    // 2. TTL 过期后上游超时失败：应回退保留上次成功快照，而非清成 []
    clock += 2_000
    shouldFail = true
    const duringOutage = await service.getSnapshot()
    expect(duringOutage.plans).toHaveLength(1)
    expect(duringOutage.plans[0]?.windows[0]?.percent).toBe(33)

    // 3. 首次冷启动就失败时，不把空列表缓存整个 TTL（立刻重试能拉到新数据）
    service.invalidate()
    const coldFail = await service.getSnapshot()
    expect(coldFail.plans).toEqual([])
    const callsAfterFail = calls
    shouldFail = false
    const immediateRetry = await service.getSnapshot()
    expect(calls).toBeGreaterThan(callsAfterFail)
    expect(immediateRetry.plans).toHaveLength(1)
  })
})

describe("renderProgressBar & summarizeQuotaPeak", () => {
  it("按宽度渲染等宽进度条并钳制边界", () => {
    expect(renderProgressBar(0, 10)).toBe("░░░░░░░░░░")
    expect(renderProgressBar(50, 10)).toBe("█████░░░░░")
    expect(renderProgressBar(100, 10)).toBe("██████████")
    expect(renderProgressBar(140, 10)).toBe("██████████")
    expect(renderProgressBar(-5, 10)).toBe("░░░░░░░░░░")
  })

  it("formatQuotaReset 格式化紧凑重置倒计时", () => {
    expect(formatQuotaReset(0)).toBe("")
    expect(formatQuotaReset(-1000)).toBe("")
    expect(formatQuotaReset(45 * 60_000)).toBe("45m")
    expect(formatQuotaReset(4 * 3_600_000)).toBe("4h")
    expect(formatQuotaReset(5 * 86_400_000)).toBe("5d")
  })

  it("计算多套餐中的最高占用率与限流标志", () => {
    const peak = summarizeQuotaPeak([
      {
        id: "p1",
        providerIDs: ["a"],
        label: "A",
        source: "oauth",
        windows: [{ id: "w1", label: "5h", percent: 42, limited: false }],
        fetchedAt: 1,
      },
      {
        id: "p2",
        providerIDs: ["b"],
        label: "B",
        source: "oauth",
        windows: [{ id: "w2", label: "7d", percent: 91.4, limited: true }],
        fetchedAt: 1,
      },
    ])
    expect(peak).toEqual({ percent: 91.4, limited: true })
  })
})
