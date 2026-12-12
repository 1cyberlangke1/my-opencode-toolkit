import type { Context } from "@opencode/plugin/tui/context"
import { createEffect, createSignal, onCleanup, onMount, type JSX } from "solid-js"

import type { Messages } from "../i18n/index.ts"
import { formatTokens } from "./format.ts"
import type { Settings } from "../shared/settings.ts"
import { toolkitRpc, type PanelData, type PanelJob, type PanelSubagent, type PanelSubagentDetail } from "../shared/rpc.ts"
import { dim } from "./color.ts"
import { formatDateTime, padRight } from "./format.ts"
import { createPanelFeed, panelRpcOptions as rpcOptions } from "./panel-cache.ts"
import { formatCronHuman } from "../scheduling/cron.ts"
import { GoalSection, SchedulingSection, SubagentsSection, ToolsSection, type SidebarSection, type SidebarSectionView } from "./sidebar-sections.tsx"

export type { SidebarSection } from "./sidebar-sections.tsx"

/** 输入：TUI 上下文、会话 ID、设置访问器、文案访问器、要渲染的分区。
 * 输出：侧栏分区。
 * 预期：挂载时拉一次数据，之后按会话事件节流刷新；子代理详情只在展开时请求。
 */
export function Sidebar(props: {
  readonly context: Context
  readonly sessionID: string
  readonly settings: () => Settings
  readonly copy: () => Messages
  readonly section: SidebarSection
  /** 可选的共享面板读取器；不传时自己发 RPC（测试与单独渲染用）。 */
  readonly readPanel?: (context: Context, sessionID: string) => Promise<PanelData>
}) {
  const rpc = toolkitRpc(props.context.client)
  const [now, setNow] = createSignal(Date.now())
  /** 呼吸灯相位：0..PULSE_PERIOD_MS，只在有运行中项时才走。 */
  const [pulse, setPulse] = createSignal(0)
  const feed = createPanelFeed({
    context: props.context,
    sessionID: props.sessionID,
    ...(props.readPanel === undefined ? {} : { readPanel: props.readPanel }),
    onRefresh: () => setNow(Date.now()),
  })
  const panel = feed.panel
  const [goalOpen, setGoalOpen] = createSignal(true)
  const [schedulingOpen, setSchedulingOpen] = createSignal(true)
  const [toolsOpen, setToolsOpen] = createSignal(true)
  const [subagentsOpen, setSubagentsOpen] = createSignal(true)
  const [expanded, setExpanded] = createSignal<ReadonlySet<string>>(new Set())
  const [details, setDetails] = createSignal<
    Readonly<Record<string, PanelSubagentDetail | "loading" | "error">>
  >({})

  // 目标用时每秒递增；面板刷新时也会重置基准，这里只负责走秒。
  onMount(() => {
    const clock = setInterval(() => setNow(Date.now()), 1_000)
    onCleanup(() => {
      clearInterval(clock)
    })
  })

  const theme = props.context.theme
  const base = () => theme.text.base
  const muted = () => theme.text.muted
  const success = () => theme.text.feedback.success.base
  const warning = () => theme.text.feedback.warning.base
  const error = () => theme.text.feedback.error.base
  const info = () => theme.text.feedback.info.base

  /** 呼吸灯节奏：80ms 一帧，1.6s 一个来回。 */
  const PULSE_MS = 80
  const PULSE_PERIOD_MS = 1_600

  /**
   * 输入：主题色 + 是否呼吸。
   * 输出：当前帧的灯色。
   * 预期：呼吸时只压亮度（0.45→1.0 正弦来回），不换色相、不改字符宽度。
   */
  const lampColor = (color: ReturnType<typeof success>, breathing: boolean) => {
    if (!breathing) return color
    const phase = (pulse() / PULSE_PERIOD_MS) * Math.PI * 2
    return dim(color, 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(phase)))
  }

  /** 输入：状态字符串；输出：本地化状态名。 */
  const statusLabel = (text: Messages, status: string): string => text.panel.status[status] ?? status

  /** 输入：状态字符串；输出：目标状态颜色。 */
  const goalStatusColor = (status: string) => {
    if (status === "active") return success()
    if (status === "complete") return info()
    if (status === "paused" || status === "budget_limited") return warning()
    if (status === "blocked") return error()
    return base()
  }

  /** 输入：子代理 outcome；输出：状态颜色。预期：跑=绿呼吸，成功=青，失败=红，中断=黄。 */
  const subagentStatusColor = (outcome: PanelSubagent["outcome"]) => {
    if (outcome === "succeeded") return info()
    if (outcome === "failed") return error()
    if (outcome === "interrupted") return warning()
    return success()
  }

  /** 输入：标签 + 值 + 颜色；输出：对齐后的单行。预期：冒号后至少留一个空格。 */
  const labelRow = (
    label: string,
    value: string,
    color: string | ReturnType<typeof base> = base(),
  ) => {
    const text = `${label}:`
    const padded = padRight(text, 6)
    // 英文标签本身就够长时不补空格，这里保证冒号后至少一个空格。
    const column = padded.length > text.length ? padded : `${padded} `
    return (
      <text>
        <span style={{ fg: muted() }}>{column}</span>
        <span style={{ fg: color }}>{value}</span>
      </text>
    )
  }

  /** 输入：标题 + 展开状态 + 切换函数 + 尾部元素；输出：可点击的分区标题。 */
  const sectionHeader = (label: string, open: boolean, toggle: () => void, trailing?: JSX.Element) => (
    <box flexDirection="row" height={1} onMouseDown={toggle}>
      <box flexDirection="row" gap={1}>
        <text fg={base()}>{open ? "▼" : "▶"}</text>
        <text fg={base()}>
          <b>{label}</b>
        </text>
        {trailing}
      </box>
    </box>
  )

  /** 输入：子代理；输出：无；预期：切换折叠，首次展开时拉详情。 */
  const toggleSubagent = (subagent: PanelSubagent): void => {
    const wasOpen = expanded().has(subagent.id)
    const next = new Set(expanded())
    if (wasOpen) next.delete(subagent.id)
    else next.add(subagent.id)
    setExpanded(next)

    if (!wasOpen && details()[subagent.id] === undefined) {
      setDetails((current) => ({ ...current, [subagent.id]: "loading" }))
      void rpc
        .subagentGet({ sessionID: subagent.id }, rpcOptions(props.context))
        .then((detail) => {
          setDetails((current) => ({ ...current, [subagent.id]: detail }))
        })
        .catch(() => {
          setDetails((current) => ({ ...current, [subagent.id]: "error" }))
        })
    }
  }

  const goal = (): PanelData["goal"] => panel()?.goal ?? null
  /** 输入：无；输出：目标已用毫秒。预期：active 时按 updatedAt 每秒递增。 */
  const goalTimeMs = (): number => {
    const current = goal()
    if (current === null) return 0
    const base = current.timeUsedSeconds * 1000
    const extra = current.status === "active" ? Math.max(0, now() - current.updatedAt * 1000) : 0
    return base + extra
  }
  /** 输入：无；输出：目标用量文本。预期：有拆分时用 ↑/↓/♻ 紧凑格式；♻ 后两个空格。 */
  const goalUsageText = (): string => {
    const current = goal()
    if (current === null) return ""
    const budget = current.tokenBudget === undefined ? "" : ` / ${formatTokens(current.tokenBudget)}`
    if (
      current.inputTokens === undefined ||
      current.outputTokens === undefined ||
      current.cachedTokens === undefined
    ) {
      return `${formatTokens(current.tokensUsed)}${budget}`
    }
    return `↑ ${formatTokens(current.inputTokens)} ↓ ${formatTokens(current.outputTokens)} ♻  ${formatTokens(current.cachedTokens)}${budget}`
  }
  const subagents = (): readonly PanelSubagent[] => panel()?.subagents ?? []
  const visibleTools = (): readonly { readonly name: string; readonly count: number }[] =>
    (panel()?.stats.tools ?? []).filter((tool) => tool.count > 0)
  const lastTool = (): string | null => panel()?.stats.lastTool ?? null

  /**
   * 输入：面板里的定时任务。
   * 输出：第一行的时间描述。
   * 预期：一次性任务显示具体日期时间；循环任务走本地化 cron 描述；认不出的表达式原样返回。
   */
  const jobSchedule = (job: PanelJob): string => {
    const copy = props.copy()
    if (job.recurring === false) return copy.cron.oneShot(formatDateTime(job.requestedAt ?? job.nextRunAt ?? now()))
    const text = formatCronHuman(job.cron, copy.cron, copy.cron.days)
    if (job.expiresAt === undefined) return text
    // 循环任务 7 天后会被自动清理：把剩余天数摆在时间后面，避免它静默消失。
    const days = Math.max(0, Math.ceil((job.expiresAt - now()) / 86_400_000))
    return `${text} · ${copy.panel.expires(days.toString())}`
  }

  /** 运行中的子代理数：outcome 缺失表示还没结束。 */
  const runningSubagents = (): number => subagents().filter((item) => item.outcome === undefined).length
  /** 完成的子代理数。 */
  const succeededSubagents = (): number => subagents().filter((item) => item.outcome === "succeeded").length
  /** 失败的子代理数。 */
  const failedSubagents = (): number => subagents().filter((item) => item.outcome === "failed").length
  /** 被中断的子代理数。 */
  const interruptedSubagents = (): number =>
    subagents().filter((item) => item.outcome === "interrupted").length

  /**
   * 输入：当前子代理列表。
   * 输出：标题里要画的灯组（颜色 + 是否呼吸 + 数量）。
   * 预期：运行中/完成/失败/中断各一盏，数量为 0 的不出现；
   *       分区只在有子代理时渲染，所以括号里至少有一盏灯。
   */
  const subagentLamps = () => {
    const lamps: { readonly color: ReturnType<typeof success>; readonly breathing: boolean; readonly count: number }[] = []
    if (runningSubagents() > 0) lamps.push({ color: success(), breathing: true, count: runningSubagents() })
    if (succeededSubagents() > 0) lamps.push({ color: info(), breathing: false, count: succeededSubagents() })
    if (failedSubagents() > 0) lamps.push({ color: error(), breathing: false, count: failedSubagents() })
    if (interruptedSubagents() > 0)
      lamps.push({ color: warning(), breathing: false, count: interruptedSubagents() })
    return lamps
  }

  let pulseTimer: ReturnType<typeof setInterval> | undefined

  // 只有存在「运行中」的灯才走帧；全部停下就关掉定时器，不空转。
  createEffect(() => {
    const active = runningSubagents() + (goal()?.status === "active" ? 1 : 0)
    if (active > 0) {
      pulseTimer ??= setInterval(() => setPulse(Date.now() % PULSE_PERIOD_MS), PULSE_MS)
      return
    }
    if (pulseTimer !== undefined) {
      clearInterval(pulseTimer)
      pulseTimer = undefined
      setPulse(0)
    }
  })
  onCleanup(() => {
    if (pulseTimer !== undefined) clearInterval(pulseTimer)
  })

  const view: SidebarSectionView = {
    section: props.section,
    settings: props.settings,
    copy: props.copy,
    now,
    panel,
    goal,
    goalOpen,
    toggleGoal: () => setGoalOpen(!goalOpen()),
    schedulingOpen,
    toggleScheduling: () => setSchedulingOpen(!schedulingOpen()),
    toolsOpen,
    toggleTools: () => setToolsOpen(!toolsOpen()),
    subagentsOpen,
    toggleSubagents: () => setSubagentsOpen(!subagentsOpen()),
    expanded,
    details,
    goalTimeMs,
    goalUsageText,
    jobSchedule,
    subagents,
    visibleTools,
    lastTool,
    subagentLamps,
    base,
    muted,
    success,
    error,
    lampColor,
    goalStatusColor,
    subagentStatusColor,
    statusLabel,
    labelRow,
    sectionHeader,
    toggleSubagent,
  }

  return (
    <>
      <GoalSection view={view} />
      <SchedulingSection view={view} />
      <ToolsSection view={view} />
      <SubagentsSection view={view} />
    </>
  )
}
