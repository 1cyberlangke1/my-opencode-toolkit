/**
 * 计费守护双槽界面：侧栏顶部紧凑符号行（prepend 到 sidebar.content）+
 * 输入框下方紧凑符号条（append 到 prompt.footer）。
 *
 * 输入：TUI 上下文 + 会话 ID + 设置访问器 + 文案访问器 + 共享 TuiRuntime。
 * 输出：按 `resolveBillingLayout` 决议展示的纯符号状态块（与 ContextStats 风格一致）。
 * 预期：复用 `runtime.panel()`（最近一步输入 token 与最近缓存命中时刻）与 `runtime.now()`（每秒走字）；
 *       只对官方 5 分钟 TTL 表（或用户 `billing-rules.json`）命中的模型算缓存倒计时；
 *       无任何命中规则或警告时不渲染占位。
 */

import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createMemo, createSignal, For, Index, onCleanup, Show } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import {
  evaluateBillingGuard,
  formatBillingClock,
  formatBillingDuration,
  resolveBillingLayout,
  type BillingGuardState,
} from "../shared/billing-guard.ts"
import {
  BUILTIN_BILLING_RULES,
  loadBillingRules,
  type BillingModelIdentity,
  type BillingRule,
} from "../shared/billing-rules.ts"
import { truncateDisplayWidth } from "../shared/display-width.ts"
import { formatTokens } from "../shared/format.ts"
import type { PanelData } from "../shared/rpc.ts"
import type { Settings } from "../shared/settings.ts"
import { createTuiRuntime, type TuiRuntime } from "./panel-cache.ts"

type Theme = Context["theme"]
type BillingCopy = Messages["billing"]

/** 一段状态符号 + 颜色（主题 token）。 */
type BillingSegment = {
  readonly text: string
  readonly fg: Theme["text"]["base"]
}

/**
 * 侧栏槽是否已挂载的进程内计数（同文件两个槽共享）。
 * 预期：`auto` 宽屏时底栏据此让位；侧栏被宿主收起时计数归零，底栏自动接管。
 */
const [sidebarCards, setSidebarCards] = createSignal(0)

/** 输入：评估状态 + 文案 + 主题；输出：时间窗符号片段（如 `🌙3h20m`、`☀️2h00m`）。 */
function timeSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  const first = state.timeWindows[0]
  if (first === undefined) return []
  const icon =
    first.windowLabel === "off-peak"
      ? copy.icons.offPeak
      : first.windowLabel === "peak"
        ? copy.icons.peak
        : copy.icons.standard
  const fg =
    first.windowLabel === "off-peak"
      ? theme.text.feedback.success.base
      : first.windowLabel === "peak"
        ? theme.text.feedback.warning.base
        : theme.text.muted
  const suffix =
    first.secondsToNextTransition === undefined ? "" : formatBillingDuration(first.secondsToNextTransition)
  return [{ text: `${icon}${suffix}`, fg }]
}

/** 输入：评估状态 + 文案 + 主题；输出：最近悬崖符号片段（如 `⛰️190k/200k`）。 */
function cliffSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  const cliff = state.nearestCliff
  if (cliff === undefined) return []
  const value = `${formatTokens(cliff.estimatedTokens)}/${formatTokens(cliff.thresholdTokens)}`
  const fg =
    cliff.status === "crossed"
      ? theme.text.feedback.error.base
      : cliff.status === "approaching"
        ? theme.text.feedback.warning.base
        : theme.text.muted
  return [{ text: `${copy.icons.cliff}${value}`, fg }]
}

/** 输入：评估状态 + 文案 + 主题；输出：最近缓存 TTL 符号片段（如 `⏳03:20`、`⌛00:00`）。 */
function cacheSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  const cache = state.nearestCache
  if (cache === undefined) return []
  if (cache.status === "expired") {
    return [{ text: `${copy.icons.cacheExpired}00:00`, fg: theme.text.feedback.error.base }]
  }
  const fg = cache.status === "expiring" ? theme.text.feedback.warning.base : theme.text.muted
  return [{ text: `${copy.icons.cache}${formatBillingClock(cache.remainingSeconds)}`, fg }]
}

/** 输入：评估状态 + 文案 + 主题；输出：缓存丢失符号片段（`🔀❄️` / `✂️❄️`）。 */
function lossSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  if (state.cacheLoss === "model-switch") {
    return [{ text: copy.icons.modelSwitched, fg: theme.text.feedback.warning.base }]
  }
  if (state.cacheLoss === "prefix-change") {
    return [{ text: copy.icons.prefixChanged, fg: theme.text.feedback.warning.base }]
  }
  return []
}

/** 输入：评估状态 + 文案 + 主题；输出：按顺序排列的全部符号片段。 */
function allSegments(state: BillingGuardState, copy: BillingCopy, theme: Theme): readonly BillingSegment[] {
  return [
    ...timeSegments(state, copy, theme),
    ...lossSegments(state, copy, theme),
    ...cliffSegments(state, copy, theme),
    ...cacheSegments(state, copy, theme),
  ]
}

/** 输入：评估状态 + 文案 + 主题；输出：最严重的一条状态符号片段，无内容时 undefined。 */
function worstSummary(state: BillingGuardState, copy: BillingCopy, theme: Theme): BillingSegment | undefined {
  const warning = state.warnings[0]
  if (warning !== undefined) {
    switch (warning.kind) {
      case "cache-expired":
        return { text: `${copy.icons.cacheExpired}00:00`, fg: theme.text.feedback.error.base }
      case "cliff-crossed":
        return {
          text:
            warning.thresholdTokens === undefined || warning.estimatedTokens === undefined
              ? `${copy.icons.cliff}!`
              : `${copy.icons.cliff}${formatTokens(warning.estimatedTokens)}/${formatTokens(warning.thresholdTokens)}`,
          fg: theme.text.feedback.error.base,
        }
      case "model-switch":
        return { text: copy.icons.modelSwitched, fg: theme.text.feedback.warning.base }
      case "prefix-change":
        return { text: copy.icons.prefixChanged, fg: theme.text.feedback.warning.base }
      case "cache-expiring":
        return {
          text: `${copy.icons.cache}${formatBillingClock(warning.remainingSeconds ?? 0)}`,
          fg: theme.text.feedback.warning.base,
        }
      case "cliff-approaching":
        return {
          text:
            warning.thresholdTokens === undefined || warning.estimatedTokens === undefined
              ? `${copy.icons.cliff}!`
              : `${copy.icons.cliff}${formatTokens(warning.estimatedTokens)}/${formatTokens(warning.thresholdTokens)}`,
          fg: theme.text.feedback.warning.base,
        }
    }
  }
  return allSegments(state, copy, theme)[0]
}

/** 计费守护组件统一入参。 */
export type BillingGuardProps = {
  readonly context: Context
  readonly sessionID: string
  readonly settings: () => Settings
  readonly copy: () => Messages
  readonly readPanel?: (context: Context, sessionID: string) => Promise<PanelData>
  readonly runtime?: TuiRuntime
}

/**
 * 输入：计费守护组件入参。
 * 输出：主题、文案、评估状态访问器与终端宽度。
 * 预期：优先复用共享 `TuiRuntime`（不额外起定时器和 RPC）；
 *       规则文件只在挂载时异步加载一次，失败回退内置规则。
 */
function useBillingGuard(props: BillingGuardProps): {
  readonly theme: Theme
  readonly copy: () => BillingCopy
  readonly state: () => BillingGuardState | undefined
  readonly terminalWidth: () => number
} {
  const runtime =
    props.runtime ??
    createTuiRuntime({
      context: props.context,
      sessionID: props.sessionID,
      ...(props.readPanel === undefined ? {} : { readPanel: props.readPanel }),
    })
  if (props.runtime === undefined) {
    onCleanup(() => {
      runtime.dispose()
    })
  }

  const theme = props.context.theme
  const [rules, setRules] = createSignal<readonly BillingRule[]>(BUILTIN_BILLING_RULES)
  const [modelSwitch, setModelSwitch] = createSignal<{ readonly from: BillingModelIdentity } | undefined>(undefined)
  let lastModel: BillingModelIdentity | undefined

  createEffect(() => {
    let cancelled = false
    void loadBillingRules().then((loaded) => {
      if (!cancelled) setRules(loaded)
    })
    onCleanup(() => {
      cancelled = true
    })
  })

  const currentModel = createMemo((): BillingModelIdentity | undefined => {
    const current = props.context.ui.model.current()
    if (current === undefined) return undefined
    let name: string | undefined
    try {
      const models = (
        props.context.data as {
          readonly location?: {
            readonly model?: {
              readonly list?: (loc?: unknown) => readonly { readonly providerID: string; readonly id: string; readonly name?: string }[] | undefined
            }
          }
        }
      ).location?.model?.list?.(props.context.location)
      const matched = models?.find((item) => item.providerID === current.providerID && item.id === current.modelID)
      if (typeof matched?.name === "string" && matched.name.length > 0) name = matched.name
    } catch {
      name = undefined
    }
    return {
      providerID: current.providerID,
      id: current.modelID,
      ...(name === undefined ? {} : { name }),
    }
  })

  createEffect(() => {
    const current = currentModel()
    if (current === undefined) return
    if (
      lastModel !== undefined &&
      (lastModel.id !== current.id || lastModel.providerID !== current.providerID)
    ) {
      setModelSwitch({ from: lastModel })
    }
    lastModel = current
  })

  const state = createMemo((): BillingGuardState | undefined => {
    const currentSettings = props.settings()
    if (!currentSettings.enabled || !currentSettings.billingGuard.enabled) return undefined
    const stats = runtime.panel()?.stats
    const lastCachedAt = stats?.lastCachedAt
    const anchors = lastCachedAt !== undefined && lastCachedAt > 0 ? [{ at: lastCachedAt }] : []
    const previous = modelSwitch()?.from
    return evaluateBillingGuard({
      now: runtime.now(),
      model: currentModel(),
      estimatedTokens: stats?.lastInput,
      cacheAnchors: anchors,
      ...(previous === undefined ? {} : { previousModel: previous }),
      rules: rules(),
    })
  })

  return {
    theme,
    copy: () => props.copy().billing,
    state,
    terminalWidth: () => props.context.renderer.width,
  }
}

/**
 * 输入：TUI 上下文 + 会话 + 设置 + 文案 + 可选运行时。
 * 输出：侧栏顶部紧凑符号行；无命中规则、布局不含侧栏或开关关时不渲染。
 */
export function BillingPanel(props: BillingGuardProps) {
  const guard = useBillingGuard(props)

  createEffect(() => {
    setSidebarCards((value) => value + 1)
    onCleanup(() => {
      setSidebarCards((value) => Math.max(0, value - 1))
    })
  })

  const layout = createMemo(() =>
    resolveBillingLayout(props.settings().billingGuard.placement, guard.terminalWidth(), true),
  )
  const segments = createMemo<readonly BillingSegment[]>(() => {
    const state = guard.state()
    if (state === undefined) return []
    return allSegments(state, guard.copy(), guard.theme)
  })
  const summary = createMemo<BillingSegment | undefined>(() => {
    const state = guard.state()
    if (state === undefined) return undefined
    return worstSummary(state, guard.copy(), guard.theme)
  })
  const visible = createMemo(
    () =>
      props.settings().enabled &&
      props.settings().billingGuard.enabled &&
      layout().sidebar &&
      segments().length > 0,
  )

  return (
    <Show when={visible()}>
      <Show
        when={layout().tier === "minimal" || layout().tier === "micro"}
        fallback={
          <box width="100%" flexDirection="row" flexWrap="wrap" columnGap={1}>
            <For each={segments()}>{(segment) => <text fg={segment.fg}>{segment.text}</text>}</For>
          </box>
        }
      >
        <Show when={summary()}>
          {(item) => (
            <box width="100%" flexDirection="row" height={1}>
              <text fg={item().fg} wrapMode="none">
                {truncateDisplayWidth(item().text, Math.max(6, guard.terminalWidth() - 4))}
              </text>
            </box>
          )}
        </Show>
      </Show>
    </Show>
  )
}

/**
 * 输入：TUI 上下文 + 会话 + 设置 + 文案 + 可选运行时。
 * 输出：输入框下方紧凑符号状态条；无命中规则、布局不含底栏或开关关时不渲染。
 */
export function BillingFooter(props: BillingGuardProps) {
  const guard = useBillingGuard(props)
  const layout = createMemo(() =>
    resolveBillingLayout(props.settings().billingGuard.placement, guard.terminalWidth(), sidebarCards() > 0),
  )
  const segments = createMemo<readonly BillingSegment[]>(() => {
    const state = guard.state()
    if (state === undefined) return []
    const copy = guard.copy()
    const theme = guard.theme
    const worst = worstSummary(state, copy, theme)
    if (worst === undefined) return []
    if (layout().tier === "minimal" || layout().tier === "micro") return [worst]
    const result: BillingSegment[] = [worst]
    const time = timeSegments(state, copy, theme)[0]
    if (time !== undefined && time.text !== worst.text) {
      result.push(time)
    }
    return result
  })
  const visible = createMemo(
    () =>
      props.settings().enabled &&
      props.settings().billingGuard.enabled &&
      layout().footer &&
      segments().length > 0,
  )

  return (
    <Show when={visible()}>
      <Show
        when={layout().tier === "micro"}
        fallback={
          <text wrapMode={layout().tier === "minimal" ? "none" : "word"}>
            <Index each={segments()}>
              {(segment, index) => (
                <>
                  <Show when={index > 0}>
                    <span style={{ fg: guard.theme.text.muted }}> </span>
                  </Show>
                  <span style={{ fg: segment().fg }}>
                    {layout().tier === "minimal"
                      ? truncateDisplayWidth(segment().text, Math.max(6, guard.terminalWidth() - 2))
                      : segment().text}
                  </span>
                </>
              )}
            </Index>
          </text>
        }
      >
        <text wrapMode="none">
          <span style={{ fg: segments()[0]?.fg ?? guard.theme.text.muted }}>
            {truncateDisplayWidth(segments()[0]?.text ?? "", Math.max(6, guard.terminalWidth() - 2))}
          </span>
        </text>
      </Show>
    </Show>
  )
}
