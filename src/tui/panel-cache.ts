import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, onCleanup, type Accessor } from "solid-js"

import { resolveMessages } from "../i18n/index.ts"
import { readEventData, readEventSessionID } from "../shared/events.ts"
import { toolkitRpc, type PanelData, type RpcCallOptions, type ToolkitRpcClient } from "../shared/rpc.ts"
import { unrefTimer } from "../shared/timer.ts"

/** 面板请求合并窗口：同一会话的重复刷新只发一次 RPC。 */
const PANEL_CACHE_MS = 150

/** 缓存条目上限；TUI 只会同时看少数会话，超出时淘汰最旧项。 */
export const PANEL_CACHE_MAX_ENTRIES = 32

/** 事件到刷新之间的合并窗口；连续 step 事件只刷新一次。 */
const REFRESH_DEBOUNCE_MS = 50

/** 输入：原始 location 对象；输出：标准化后的 RPC location 选项。 */
function toRpcLocation(
  raw: unknown,
): { readonly directory: string; readonly workspaceID?: string } | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const record = raw as { readonly directory?: unknown; readonly workspaceID?: unknown }
  if (typeof record.directory !== "string" || record.directory.length === 0) return undefined
  const workspaceID =
    typeof record.workspaceID === "string" && record.workspaceID.length > 0
      ? record.workspaceID
      : undefined
  return workspaceID === undefined
    ? { directory: record.directory }
    : { directory: record.directory, workspaceID }
}

/**
 * 输入：TUI 上下文 + 零或多个候选会话 ID（按优先级从前到后查找）。
 * 输出：RPC 路由选项。
 * 预期：传了 sessionID 且本地会话元数据已知其 `location` 时，优先路由到会话所属 location（含 workspaceID），
 *       避免跨目录打开会话（如 `opencode -s <id>`）或切会话时误发到旧目录实例；
 *       子代理自身未缓存时可顺延回退到父会话；都未知时回退 `context.location`。
 */
export function panelRpcOptions(context: Context, ...sessionIDs: readonly (string | undefined)[]): RpcCallOptions {
  for (const sessionID of sessionIDs) {
    if (sessionID === undefined || sessionID.length === 0) continue
    try {
      const session = (
        context.data as {
          readonly session?: {
            readonly get?: (id: string) => { readonly location?: unknown } | undefined
          }
        } | undefined
      )?.session?.get?.(sessionID)
      const sessionLocation = toRpcLocation(session?.location)
      if (sessionLocation !== undefined) return { location: sessionLocation }
    } catch {
      // 测试替身或未初始化数据层可能缺少 data.session.get；安全回退到 context.location。
    }
  }
  const fallback = toRpcLocation(context.location)
  return fallback === undefined ? {} : { location: fallback }
}

/** 输入：类型化 RPC 客户端；输出：带短缓存的面板读取函数（支持 force 强制绕过缓存）。 */
export function createPanelReader(
  rpc: ToolkitRpcClient,
): (context: Context, sessionID: string, options?: { readonly force?: boolean }) => Promise<PanelData> {
  const cache = new Map<string, { readonly at: number; readonly value: Promise<PanelData> }>()

  return (context, sessionID, options) => {
    // 四个分区加底栏都会刷新；同一个 tick 内的请求必须合并，否则一次事件打五份 panelGet。
    const rpcOpts = panelRpcOptions(context, sessionID)
    const key = `${rpcOpts.location?.directory ?? ""}\n${rpcOpts.location?.workspaceID ?? ""}\n${sessionID}`
    const now = Date.now()
    // 顺手清掉过期条目，避免长时间运行后 Map 只增不减。
    for (const [cachedKey, cached] of cache) {
      if (now - cached.at >= PANEL_CACHE_MS) cache.delete(cachedKey)
    }
    if (options?.force !== true) {
      const hit = cache.get(key)
      if (hit !== undefined && now - hit.at < PANEL_CACHE_MS) return hit.value
    }

    const value = rpc.panelGet({ sessionID }, rpcOpts)
    cache.delete(key)
    cache.set(key, { at: now, value })
    while (cache.size > PANEL_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest === undefined) break
      cache.delete(oldest)
    }
    // 失败不能缓存，否则一次网络抖动会让面板永远停在旧数据上。
    void value.catch(() => {
      if (cache.get(key)?.value === value) cache.delete(key)
    })
    return value
  }
}

const OWN_SESSION_EVENTS = new Set([
  "session.compaction.ended",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.step.ended",
  "session.step.failed",
  "session.usage.updated",
])

const SUBAGENT_TERMINAL_EVENTS = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

const SUBAGENT_ACTIVITY_EVENTS = new Set([
  "session.status",
  "session.step.ended",
  "session.step.failed",
  "session.usage.updated",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

/** 输入：事件 + 当前会话；输出：是否该刷新当前会话的面板。预期：别的会话/子代理的事件一律忽略。 */
export function isOwnSessionEvent(
  event: { readonly type: string; readonly data: unknown },
  sessionID: string,
): boolean {
  return OWN_SESSION_EVENTS.has(event.type) && readEventSessionID(event) === sessionID
}

/** 呼吸灯帧间隔（毫秒）。 */
const PULSE_MS = 80

/** 呼吸灯周期（毫秒）：一个周期完成一次亮暗来回。 */
export const PULSE_PERIOD_MS = 1_600

/** 单会话共享运行时：一个面板馈源、一个秒钟钟、一个呼吸灯相位喵。 */
export type TuiRuntime = {
  readonly panel: Accessor<PanelData | null>
  readonly now: Accessor<number>
  readonly pulse: Accessor<number>
  readonly dispose: () => void
}

/**
 * 输入：TUI 上下文 + 会话 + 可选共享读取器 + 可选刷新回调。
 * 输出：共享运行时句柄。
 * 预期：创建即拉一次数据并订阅事件；面板刷新、秒钟走字、呼吸灯帧都只起一份定时器喵。
 *       `data.listen` 与 `panelUpdated` 都按 50ms 合并刷新；dispose 后一切停摆，重复调用安全喵。
 */
export function createTuiRuntime(input: {
  readonly context: Context
  readonly sessionID: string
  readonly readPanel?: (
    context: Context,
    sessionID: string,
    options?: { readonly force?: boolean },
  ) => Promise<PanelData>
  readonly onRefresh?: () => void
}): TuiRuntime {
  let rpc: ReturnType<typeof toolkitRpc> | undefined
  try {
    rpc = toolkitRpc(input.context.client)
  } catch {
    rpc = undefined
  }
  const readPanel =
    input.readPanel ??
    ((context: Context, sessionID: string) => {
      if (rpc === undefined) return Promise.reject(new Error(resolveMessages(undefined).panel.rpcUnavailable))
      return rpc.panelGet({ sessionID }, panelRpcOptions(context, sessionID))
    })
  const [panel, setPanel] = createSignal<PanelData | null>(null)
  const [now, setNow] = createSignal(Date.now())
  const [pulse, setPulse] = createSignal(0)
  const pendingChildIDs = new Set<string>()
  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pulseTimer: ReturnType<typeof setInterval> | undefined

  const syncPulseTimer = (): void => {
    if (disposed) return
    const data = panel()
    const active = data?.subagents.some((item) => item.outcome === undefined) ?? false
    if (active) {
      if (pulseTimer === undefined) {
        pulseTimer = setInterval(() => setPulse(Date.now() % PULSE_PERIOD_MS), PULSE_MS)
        unrefTimer(pulseTimer)
      }
      return
    }
    if (pulseTimer !== undefined) {
      clearInterval(pulseTimer)
      pulseTimer = undefined
      setPulse(0)
    }
  }

  let refreshSeq = 0
  const refresh = (force = false): void => {
    if (disposed) return
    const seq = ++refreshSeq
    void readPanel(input.context, input.sessionID, force ? { force: true } : undefined)
      .then((data) => {
        if (disposed || seq !== refreshSeq) return
        for (const sub of data.subagents) pendingChildIDs.delete(sub.id)
        setPanel(data)
        setNow(Date.now())
        input.onRefresh?.()
        syncPulseTimer()
      })
      .catch(() => undefined)
  }

  const schedule = (): void => {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      refresh(true)
    }, REFRESH_DEBOUNCE_MS)
    unrefTimer(timer)
  }

  const clockTimer = setInterval(() => {
    if (disposed) return
    setNow(Date.now())
    syncPulseTimer()
  }, 1_000)
  unrefTimer(clockTimer)

  let offListen: () => void = () => undefined
  try {
    const off = input.context.data.listen(({ details }) => {
      if (isOwnSessionEvent(details, input.sessionID)) {
        schedule()
        return
      }
      if (
        details.type === "session.created" ||
        details.type === "session.deleted" ||
        details.type === "session.archived"
      ) {
        const data = readEventData(details)
        const parentID = typeof data?.["parentID"] === "string" ? data["parentID"] : undefined
        const eventSessionID = readEventSessionID(details)
        if (details.type === "session.created" && parentID === input.sessionID) {
          if (eventSessionID !== undefined) pendingChildIDs.add(eventSessionID)
          schedule()
          return
        }
        if (parentID === input.sessionID) {
          if (eventSessionID !== undefined) pendingChildIDs.delete(eventSessionID)
          schedule()
          return
        }
        if (
          eventSessionID !== undefined &&
          (pendingChildIDs.has(eventSessionID) ||
            (panel()?.subagents.some((sub) => sub.id === eventSessionID) ?? false))
        ) {
          pendingChildIDs.delete(eventSessionID)
          schedule()
        }
        return
      }
      // 子代理创建瞬间 model 往往尚未写入；首步状态/用量事件或结束事件到达时补刷父面板，
      // 确保 providerID（套餐配额匹配）与运行状态灯及时更新，同时避免对已有 model 的子代理每步刷屏。
      if (SUBAGENT_ACTIVITY_EVENTS.has(details.type)) {
        const eventSessionID = readEventSessionID(details)
        if (eventSessionID === undefined) return
        if (pendingChildIDs.has(eventSessionID)) {
          schedule()
          return
        }
        const matched = panel()?.subagents.find((sub) => sub.id === eventSessionID)
        if (
          matched !== undefined &&
          (SUBAGENT_TERMINAL_EVENTS.has(details.type) ||
            matched.providerID === undefined ||
            matched.outcome !== undefined)
        ) {
          schedule()
        }
      }
    })
    if (typeof off === "function") offListen = off
  } catch {
    // 订阅失败时保持静默，手动刷新仍可拉到首帧喵。
  }

  let offPanel: () => void = () => undefined
  try {
    if (rpc !== undefined) {
      const off = rpc.events.on("panelUpdated", (event) => {
        if (event.data.sessionID !== input.sessionID) return
        schedule()
      })
      if (typeof off === "function") offPanel = off
    }
  } catch {
    // 与 data.listen 同理：订阅失败不影响首帧与手动路径喵。
  }

  refresh()

  return {
    panel,
    now,
    pulse,
    dispose: () => {
      if (disposed) return
      disposed = true
      clearInterval(clockTimer)
      if (pulseTimer !== undefined) {
        clearInterval(pulseTimer)
        pulseTimer = undefined
      }
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      try {
        offListen()
      } catch {
        // 注销失败忽略喵。
      }
      try {
        offPanel()
      } catch {
        // 注销失败忽略喵。
      }
    },
  }
}

/** 复用传入的共享运行时；未传入时本地创建并绑定 onCleanup 自动销毁。 */
export function useOrCreateTuiRuntime(props: {
  readonly context: Context
  readonly sessionID: string
  readonly readPanel?: (context: Context, sessionID: string) => Promise<PanelData>
  readonly runtime?: TuiRuntime
}): TuiRuntime {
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
  return runtime
}


