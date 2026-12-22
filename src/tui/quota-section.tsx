import type { Context } from "@opencode/plugin/tui/context"
import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import {
  filterVisibleQuotaPlans,
  formatQuotaReset,
  mergeQuotaPlans,
  normalizeUsageLimitsToPlans,
  renderProgressBar,
  summarizeQuotaPeak,
  type ActiveModelRef,
  type NativeUsageLimitsLike,
  type QuotaPlanSnapshot,
  type QuotaSnapshotResponse,
  type QuotaWindow,
} from "../shared/quota.ts"
import { toolkitRpc } from "../shared/rpc.ts"
import { unrefTimer } from "../shared/timer.ts"
import { padRight } from "./format.ts"
import { panelRpcOptions } from "./panel-cache.ts"
import type { SidebarSectionView } from "./sidebar-sections.tsx"

/** TUI 侧栏配额自动刷新间隔（60 秒；服务端自带 30 秒 TTL 缓存）。 */
const QUOTA_POLL_INTERVAL_MS = 60_000

/** 首帧或热重载期间 quotaGet 瞬时报错时的短退避重试间隔（毫秒）。 */
const QUOTA_RETRY_DELAYS_MS = [500, 1_500, 4_000] as const

const CREDENTIAL_EVENTS = new Set(["credential.updated", "credential.switched", "provider.updated"])

/**
 * 输入：TUI 上下文。
 * 输出：OpenCode 原生 `usage.limits` 归一化后的套餐列表。
 * 预期：安全兼容测试 mock（缺失 `data.location.usage` 时返回空数组，不抛异常）。
 */
export function readNativeUsagePlans(context: Context, now: number): readonly QuotaPlanSnapshot[] {
  try {
    const usage = (context.data as {
      readonly location?: {
        readonly usage?: {
          readonly limits?: (location?: { readonly directory: string }) => NativeUsageLimitsLike | null | undefined
        }
      }
    }).location?.usage
    if (usage?.limits === undefined) return []
    const loc = context.location?.directory === undefined ? undefined : { directory: context.location.directory }
    const raw = usage.limits(loc)
    return normalizeUsageLimitsToPlans(raw, now)
  } catch {
    return []
  }
}

/**
 * 输入：TUI 上下文。
 * 输出：触发原生 `usage.sync()`（非阻塞，测试 mock 缺失时静默跳过）。
 */
function triggerNativeUsageSync(context: Context): void {
  try {
    const usage = (context.data as {
      readonly location?: {
        readonly usage?: {
          readonly sync?: (location?: { readonly directory: string }) => Promise<unknown>
        }
      }
    }).location?.usage
    if (usage?.sync === undefined) return
    const loc = context.location?.directory === undefined ? undefined : { directory: context.location.directory }
    void usage.sync(loc).catch(() => undefined)
  } catch {
    // 宿主不支持或 mock 缺失时忽略
  }
}

/**
 * 输入：TUI 上下文。
 * 输出：当前主会话激活的模型引用；读取失败时返回 `undefined`。
 */
function readCurrentModel(context: Context): ActiveModelRef | undefined {
  try {
    const current = (context.ui as {
      readonly model?: {
        readonly current?: () => { readonly providerID?: string; readonly modelID?: string; readonly id?: string } | undefined
      }
    }).model?.current?.()
    if (current === undefined) return undefined
    const providerID = typeof current.providerID === "string" ? current.providerID.trim() : ""
    const modelID =
      typeof current.modelID === "string" && current.modelID.trim().length > 0
        ? current.modelID.trim()
        : typeof current.id === "string"
          ? current.id.trim()
          : ""
    if (providerID.length === 0) return undefined
    return { providerID, modelID }
  } catch {
    return undefined
  }
}

/**
 * 输入：套餐快照 + 当前语言文案。
 * 输出：本地化后的套餐显示名称（品牌专有名词保持原名，通用后缀随语言切换）。
 */
export function localizeQuotaPlanLabel(plan: QuotaPlanSnapshot, copy: Messages): string {
  const id = plan.id.toLowerCase()
  if (id === "anthropic-oauth" && plan.label === "Claude Plan") return copy.panel.quotaPlanClaude
  if (id === "openai-codex" && plan.label === "OpenAI Plan") return copy.panel.quotaPlanOpenAI
  if (id === "opencode-budgets" && plan.label === "OpenCode Console") return copy.panel.quotaPlanConsole
  return plan.label
}

function localizeQuotaWindowLabel(win: QuotaWindow, copy: Messages): string {
  if (win.label === "budget") return copy.panel.quotaWindowBudget
  if (win.label.startsWith("budget#")) return `${copy.panel.quotaWindowBudget}${win.label.slice("budget".length)}`
  if (win.label === "Prem") return copy.panel.quotaWindowPremium
  return win.label
}

/**
 * 输入：TUI 上下文 + 侧栏视图 + 可选服务端配额读取器（测试注入用）。
 * 输出：可折叠的套餐配额侧边栏分区（侧边栏最高优先级）。
 * 预期：
 *   - 合并 OpenCode 原生 `usage.limits` 与服务端已登录第三方套餐配额；
 *   - 默认 `plan-only` 模式仅在使用套餐模型（主会话或未清理子代理）时显示，子代理全部清理后自动隐藏；
 *   - 支持 `always` / `off` 以及按套餐开关过滤；进度条按占用率自动着色。
 */
export function QuotaSection(props: {
  readonly context: Context
  readonly view: SidebarSectionView
  readonly readQuota?: () => Promise<QuotaSnapshotResponse>
}) {
  const { settings, copy, quotaOpen, toggleQuota, sectionHeader, subagents, base, muted, success, warning, error, now } =
    props.view

  const [serverPlans, setServerPlans] = createSignal<readonly QuotaPlanSnapshot[]>([])
  let disposed = false
  let retryAttempt = 0
  let fetchSeq = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
  }

  const resetRetryAndFetch = (): void => {
    retryAttempt = 0
    clearRetryTimer()
    fetchServerQuota()
  }

  const scheduleRetry = (): void => {
    if (disposed || settings().quota.displayMode === "off") return
    const delay = QUOTA_RETRY_DELAYS_MS[retryAttempt]
    if (delay === undefined || retryTimer !== undefined) return
    retryAttempt += 1
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      fetchServerQuota()
    }, delay)
    unrefTimer(retryTimer)
  }

  const fetchServerQuota = (): void => {
    if (disposed || settings().quota.displayMode === "off") return
    const seq = ++fetchSeq
    const loader =
      props.readQuota ??
      (() => {
        try {
          const rpc = toolkitRpc(props.context.client)
          return rpc.quotaGet({}, panelRpcOptions(props.context))
        } catch {
          return Promise.resolve<QuotaSnapshotResponse>({ ok: true, plans: [], fetchedAt: Date.now() })
        }
      })
    void loader()
      .then((res) => {
        if (disposed || seq !== fetchSeq) return
        if (res.ok) {
          retryAttempt = 0
          clearRetryTimer()
          setServerPlans(res.plans)
          return
        }
        scheduleRetry()
      })
      .catch(() => {
        if (disposed || seq !== fetchSeq) return
        scheduleRetry()
      })
  }

  // 当显示模式从 off 切到 plan-only/always 时立即拉取一次最新配额。
  createEffect(() => {
    const mode = settings().quota.displayMode
    if (mode === "off") return
    triggerNativeUsageSync(props.context)
    resetRetryAndFetch()
  })

  const pollTimer = setInterval(() => {
    if (disposed || settings().quota.displayMode === "off") return
    triggerNativeUsageSync(props.context)
    resetRetryAndFetch()
  }, QUOTA_POLL_INTERVAL_MS)
  unrefTimer(pollTimer)

  let credRefreshTimer: ReturnType<typeof setTimeout> | undefined
  let offListen: () => void = () => undefined
  try {
    const off = props.context.data.listen(({ details }) => {
      if (!CREDENTIAL_EVENTS.has(details.type)) return
      if (credRefreshTimer !== undefined) clearTimeout(credRefreshTimer)
      credRefreshTimer = setTimeout(() => {
        credRefreshTimer = undefined
        if (disposed || settings().quota.displayMode === "off") return
        triggerNativeUsageSync(props.context)
        resetRetryAndFetch()
      }, 100)
      unrefTimer(credRefreshTimer)
    })
    if (typeof off === "function") offListen = off
  } catch {
    // 测试 mock 未提供 data.listen 时静默跳过
  }

  onCleanup(() => {
    disposed = true
    clearInterval(pollTimer)
    clearRetryTimer()
    if (credRefreshTimer !== undefined) {
      clearTimeout(credRefreshTimer)
      credRefreshTimer = undefined
    }
    try {
      offListen()
    } catch {
      // 忽略清理异常
    }
  })

  // 不把 1s 走字信号 now() 塞进 mergedPlans：倒计时由 renderWindowRow 独立响应 now()，
  // 避免每秒重建整个套餐数组导致 <For> 反复销毁重绘。
  const mergedPlans = createMemo(() =>
    mergeQuotaPlans(readNativeUsagePlans(props.context, Date.now()), serverPlans()),
  )

  const visiblePlans = createMemo(() => {
    const activeModel = readCurrentModel(props.context)
    return filterVisibleQuotaPlans({
      plans: mergedPlans(),
      settings: settings().quota,
      ...(activeModel === undefined ? {} : { activeModel }),
      subagents: subagents(),
    })
  })

  const peak = createMemo(() => summarizeQuotaPeak(visiblePlans()))

  const meterColor = (win: { readonly percent: number; readonly limited: boolean }) => {
    if (win.limited || win.percent >= 90) return error()
    if (win.percent >= 70) return warning()
    return success()
  }

  const renderWindowRow = (win: QuotaWindow, prefix?: () => string) => {
    const bar = renderProgressBar(win.percent, 6)
    const color = () => meterColor(win)
    const label = () => (prefix !== undefined ? prefix() : padRight(localizeQuotaWindowLabel(win, copy()), 3))
    const pctText = `${String(Math.round(win.percent)).padStart(2, " ")}%`
    const resetText = () => {
      if (win.resetsAt === undefined) return ""
      const remaining = win.resetsAt - now()
      if (remaining <= 0) return "↻"
      if (win.limited) return ""
      return formatQuotaReset(remaining)
    }
    return (
      <text>
        <Show when={prefix !== undefined} fallback={<span style={{ fg: muted() }}>{label()} </span>}>
          <span style={{ fg: base() }}>
            <b>{label()}</b>{" "}
          </span>
        </Show>
        <span style={{ fg: color() }}>{bar}</span>
        <span style={{ fg: color() }}>{` ${pctText}`}</span>
        <Show when={win.limited}>
          <span style={{ fg: error() }}>{` ${copy().panel.quotaLimited}`}</span>
        </Show>
        <Show when={resetText().length > 0}>
          <span style={{ fg: muted() }}>{` ${resetText()}`}</span>
        </Show>
        <Show when={win.detail !== undefined}>
          <span style={{ fg: muted() }}>{` ${win.detail ?? ""}`}</span>
        </Show>
      </text>
    )
  }

  const singlePlan = createMemo(() => (visiblePlans().length === 1 ? visiblePlans()[0] : undefined))

  const headerTitle = createMemo(() => {
    const only = singlePlan()
    return only === undefined ? copy().panel.quota : `${copy().panel.quota} · ${localizeQuotaPlanLabel(only, copy())}`
  })

  return (
    <Show when={visiblePlans().length > 0}>
      <box flexDirection="column" gap={0}>
        {sectionHeader(
          headerTitle(),
          quotaOpen(),
          toggleQuota,
          <text fg={meterColor(peak())}>{`(${String(Math.round(peak().percent))}%)`}</text>,
        )}
        <Show when={quotaOpen()}>
          <box paddingLeft={2} flexDirection="column" gap={0}>
            <Show
              when={singlePlan()}
              fallback={
                <For each={visiblePlans()}>
                  {(plan) => (
                    <Show
                      when={plan.windows.length === 1 ? plan.windows[0] : undefined}
                      fallback={
                        <box flexDirection="column" gap={0}>
                          <text fg={base()}>
                            <b>{localizeQuotaPlanLabel(plan, copy())}</b>
                          </text>
                          <For each={plan.windows}>{(win) => renderWindowRow(win)}</For>
                        </box>
                      }
                    >
                      {(onlyWin) => renderWindowRow(onlyWin(), () => localizeQuotaPlanLabel(plan, copy()))}
                    </Show>
                  )}
                </For>
              }
            >
              {(only) => <For each={only().windows}>{(win) => renderWindowRow(win)}</For>}
            </Show>
          </box>
        </Show>
      </box>
    </Show>
  )
}
