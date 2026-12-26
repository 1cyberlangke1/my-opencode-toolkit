import { Plugin } from "@opencode/plugin"

import { createCommitAttribution } from "./commit-attribution/index.ts"
import { extractUsageDeltaFromStepData } from "./commit-attribution/usage-trailer.ts"
import { createSessionRoles } from "./shared/session-role.ts"
import { createNotifier } from "./notification/index.ts"
import { ProviderService } from "./provider/service.ts"
import { createQuotaService } from "./quota/index.ts"
import { listKnownModels, registerToolkitRpc } from "./rpc-handlers.ts"
import { registerScheduling } from "./scheduling/index.ts"
import { createSessionPruneScheduler } from "./sessions/index.ts"
import { HANDLED_EVENT_TYPES, dispatchEvent, isIdleEvent, readEventData, readEventSessionID, type EventHandler } from "./shared/events.ts"
import { PLUGIN_ID } from "./shared/identity.ts"
import { BoundedSet, setBounded } from "./shared/bounded.ts"
import { asRecord } from "./shared/json.ts"
import { createCoalescedPanelEmitter } from "./shared/panel-emitter.ts"
import { runSerial } from "./shared/serial.ts"
import { forgetSessionOwnership } from "./shared/session.ts"
import { clearSettingsCache, loadSettings, loadSettingsFresh } from "./shared/settings-store.ts"
import { applyEditorEnvironment, commitAttributionSettingsFor, subagentModelGuardSettingsFor } from "./shared/settings.ts"
import { resolveConfigFiles } from "./shared/config-paths.ts"
import { watchConfigFiles } from "./shared/settings-watcher.ts"
import { createStatsTracker } from "./stats-tracker.ts"
import { createSubagentListCache, tokenParts } from "./stats.ts"
import { createSubagentModelGuard } from "./subagent-model-guard/index.ts"
import { createTimePulse } from "./time/index.ts"
import { createToolVisibility } from "./tool-visibility.ts"
import { createTraceRecorder } from "./trace/index.ts"

export default Plugin.define({
  id: PLUGIN_ID,

  /**
   * 输入：OpenCode 注入的插件上下文。
   * 输出：设置/面板 RPC、定时任务、通知，以及卸载回调。
   * 预期：统计 = 纯加法一本账。内存工作副本按会话合并刷盘，storage 仍是唯一共享账本；
   *       任何落盘累计先确认会话属于本实例 location（按实例缓存，moved/deleted 失效）。
   */
  async setup(ctx) {
    const roles = createSessionRoles(ctx)
    const stats = createStatsTracker(ctx)
    // 子代理列表短缓存（1.5s）：面板连续刷新复用一页结果；只在会话生命周期事件（移动/删除/一轮终结）显式失效。
    const subagentCache = createSubagentListCache(ctx)

    // RPC 注册在后面；先用一个可替换的发射器，避免定时器回调早于 rpc 就绪。
    let emitToast: (kind: "cron" | "loop", sessionID: string) => void = () => undefined
    const scheduling = await registerScheduling(
      ctx,
      ctx.storage,
      roles,
      (kind, sessionID) => {
        emitToast(kind, sessionID)
      },
    )

    // 启动时初始化外部编辑器环境变量，使 Windows 下默认可用 notepad。
    void loadSettings(ctx)
      .then((settings) => {
        applyEditorEnvironment(settings.editor)
      })
      .catch(() => undefined)

    const directory = ctx.location.directory
    const configFiles = resolveConfigFiles(directory, undefined)
    let markSelfSaved: ((filePath: string) => void) | undefined = undefined
    let sessionPrunerRunNow: (() => Promise<unknown>) | undefined = undefined
    let sessionPrunerNextRunAt: (() => number | undefined) | undefined = undefined
    let emitPruneProgress:
      | ((progress: {
          readonly done: number
          readonly total: number
          readonly deleted: number
          readonly failed: number
        }) => void)
      | undefined = undefined

    const providerService = new ProviderService({
      listKnownModels: () => listKnownModels(ctx),
    })
    const quotaService = createQuotaService()

    const traceRecorder = createTraceRecorder()
    const rpc = await registerToolkitRpc({
      traceRecorder,
      quotaService,
      ctx,
      scheduling,
      stats,
      subagents: subagentCache,
      providerService,
      onPruneProgress(progress) {
        emitPruneProgress?.(progress)
      },
      getSessionPruneNextAt() {
        return sessionPrunerNextRunAt?.()
      },
      async onSettingsSaved(next, target) {
        if (target !== undefined) markSelfSaved?.(target)
        // 命令描述在注册时生成；语言变了必须重注册，否则 /cron /loop 一直显示旧语言。
        await scheduling.refreshCommands(next.lang).catch(() => undefined)
        // 在设置里开启自动清理后立即后台巡检一次，避免干等 6 小时周期。
        if (next.enabled && next.sessionCleanup.enabled) {
          void sessionPrunerRunNow?.().catch(() => undefined)
        }
      },
    })
    emitPruneProgress = (progress) => {
      void rpc.events.emit("sessionsPruneProgress", progress).catch(() => undefined)
    }

    // 不再每次工具/步事件都作废子代理缓存——列表由 1.5s TTL 兜底，只在会话移动/删除/一轮终结（生命周期）时失效。
    const panelEmitter = createCoalescedPanelEmitter((sessionID) => {
      void rpc.events.emit("panelUpdated", { sessionID }).catch(() => undefined)
    })
    emitToast = (kind, sessionID) => {
      void rpc.events.emit("toast", { reason: "planSkipped", kind, sessionID }).catch(() => undefined)
    }

    const watcher = watchConfigFiles({
      files: configFiles,
      onChange: async () => {
        try {
          clearSettingsCache()
          const next = await loadSettings(ctx)
          applyEditorEnvironment(next.editor)
          await scheduling.refreshCommands(next.lang).catch(() => undefined)
          void rpc.events.emit("settingsUpdated", next).catch(() => undefined)
        } catch {
          // ignore
        }
      },
    })
    markSelfSaved = (filePath) => {
      watcher.markSelfSaved(filePath)
    }

    // 功能关闭或子代理会话时，请求发给模型前就把对应工具从工具表移除。
    // context / compaction / generate 必须共用同一策略：三类请求的工具定义集合一旦不同，
    // provider 的 prompt 前缀缓存就会在系统提示/工具段落处失效。
    const applyToolVisibility = createToolVisibility({
      readSettings: () => loadSettings(ctx),
      isSubagent: (sessionID) => roles.isSubagent(sessionID),
    })
    const visibilityHook = async (event: {
      readonly sessionID: string
      readonly tools: Record<string, unknown>
    }): Promise<void> => {
      await applyToolVisibility(event.sessionID, event.tools)
    }
    const contextHook = await ctx.session.hook("context", async (event) => {
      await applyToolVisibility(event.sessionID, event.tools)
      traceRecorder.recordContext(event)
    })
    const compactionHook = await ctx.session.hook("compaction", visibilityHook)
    const generateHook = await ctx.session.hook("generate", visibilityHook)

    const notifier = createNotifier({ ctx, roles })
    const sessionPruner = createSessionPruneScheduler({
      sessionApi: ctx.session,
      readSettings: () => loadSettings(ctx),
    })
    sessionPrunerRunNow = () => sessionPruner.runNow()
    sessionPrunerNextRunAt = () => sessionPruner.nextRunAt()

    // 子代理模型白名单守卫：默认关闭；开启后在 prompt 边界按需追加尾部策略声明，并在 execute.before 硬校验 subagent 模型。
    const subagentModelGuard = createSubagentModelGuard({
      ctx,
      roles,
      readSettings: async () => subagentModelGuardSettingsFor(await loadSettings(ctx)),
    })

    // 时间感知：step.ended 计数，满 N 步注入一条当前时间（resume:false 不触发新轮）。
    const timePulse = createTimePulse(ctx, roles, async () => {
      const settings = await loadSettings(ctx)
      return settings.enabled ? settings.time : { ...settings.time, enabled: false }
    })

    // 系统通知可能跑十几秒（PowerShell 探测）；必须在后台发，不能阻塞工具执行与事件分发。
    // 子代理模型守卫必须 await 且早于 commitAttribution 注册：抛错拒绝非法 subagent 时不留幽灵派发记录。
    const toolBefore = await ctx.tool.hook("execute.before", async (input) => {
      void notifier
        .handleToolBefore({ tool: input.tool, sessionID: input.sessionID })
        .catch(() => undefined)
      await subagentModelGuard.handleToolBefore({
        tool: input.tool,
        sessionID: input.sessionID,
        input: input.input,
      })
    })

    // 提交共作者署名：自动识别当前模型与派出的子代理，在 OpenCode 执行 git commit 时注入 trailer。
    const commitAttribution = await createCommitAttribution({
      ctx,
      readSettings: async () => commitAttributionSettingsFor(await loadSettings(ctx)),
      readLang: async () => (await loadSettings(ctx)).lang,
    })
    const deletedSessions = new BoundedSet<string>(1_024)
    const toolAfter = await ctx.tool.hook("execute.after", async (input) => {
      // 与 token 记账、首次重建共用同一条会话串行链：并发工具调用不会互相覆盖计数与 lastTool。
      // 输入：刚执行的工具；输出：无。预期：只改内存工作副本，由 250ms 合并刷盘与回合终结/卸载刷盘落盘喵。
      await stats.recordTool(input.sessionID, input.tool)
      // 工具跑完、即将进入下一步处理工具结果时：触发时间检查（中途任务达标即注入）
      await timePulse.trigger(input.sessionID).catch(() => undefined)
      // 工具刚执行完就通知侧栏刷新；已删除会话不再重新激活 panelEmitter。
      if (!deletedSessions.has(input.sessionID)) panelEmitter.emit(input.sessionID)
    })

    // 新提问进来、即将启动新一轮时：触发时间检查（长聊天满步即在提问前注入）
    const promptHook = await ctx.session.hook("prompt", async (event) => {
      // 输入：新用户输入；输出：无。预期：prompt 边界是重读外部配置的自然点，
      //       并行 stat 指纹未变时零重读，变了立刻重读，不必等短 TTL 硬过期。
      await loadSettingsFresh(ctx).catch(() => undefined)
      await subagentModelGuard.triggerPrompt(event.sessionID).catch(() => undefined)
      await timePulse.trigger(event.sessionID).catch(() => undefined)
    })

    // 记录子会话 -> 父会话映射，供 session.deleted（宿主不带 parentID）与子代理首步活动回刷父面板。
    const childParents = new Map<string, string>()
    const childModelNotified = new BoundedSet<string>(512)
    const notifyParentOfChild = (childID: string, markModelNotified = false): void => {
      const parentID = childParents.get(childID)
      if (parentID === undefined) return
      subagentCache.invalidate(parentID)
      panelEmitter.emit(parentID)
      if (markModelNotified) childModelNotified.add(childID)
    }

    const handlers: EventHandler[] = [
      (event) => {
        // 通知是副作用且可能很慢；后台跑，不阻塞后面的调度 / 记账 handler。
        void notifier.handle(event).catch(() => undefined)
        return Promise.resolve()
      },
      (event) => {
        if (event.type === "model.updated" || event.type === "provider.updated") {
          subagentModelGuard.invalidateAvailableModels()
        }
        if (
          event.type === "provider.updated" ||
          event.type === "credential.updated" ||
          event.type === "credential.switched"
        ) {
          quotaService.invalidate()
        }
        return Promise.resolve()
      },
      (event) => timePulse.handle(event),
      (event) => {
        // step 结束或失败后触发面板刷新，避免 TUI 读到旧状态。
        if (event.type === "session.step.ended" || event.type === "session.step.failed") {
          const sessionID = readEventSessionID(event)
          if (sessionID !== undefined) panelEmitter.emit(sessionID)
        }
        return Promise.resolve()
      },
      (event) => scheduling.handle(event),
      // 统计累加：token 在 step.ended / step.failed，删除清理在 session.deleted。
      // 所有写路径按会话串行；内存工作副本由 stats-tracker 合并刷盘。
      async (event) => {
        const sessionID = readEventSessionID(event)
        if (sessionID === undefined) return
        if (event.type === "session.step.ended" || event.type === "session.step.failed") {
          const data = readEventData(event)
          const usageDelta = extractUsageDeltaFromStepData(data)
          if (usageDelta !== undefined) {
            const rawModel = asRecord(data?.["model"])
            const rawModelID =
              typeof rawModel?.["id"] === "string" && rawModel["id"].trim().length > 0
                ? rawModel["id"].trim()
                : typeof rawModel?.["modelID"] === "string" && rawModel["modelID"].trim().length > 0
                  ? rawModel["modelID"].trim()
                  : undefined
            const rawProviderID = typeof rawModel?.["providerID"] === "string" ? rawModel["providerID"].trim() : ""
            commitAttribution.recordUsage(
              sessionID,
              usageDelta,
              rawModelID !== undefined ? { providerID: rawProviderID, modelID: rawModelID } : undefined,
            )
          }
          const step = tokenParts(data?.["tokens"])
          // step.failed 只有部分失败带 tokens；没有就跳过，避免写一条空记录。
          if (event.type === "session.step.failed" && step.input === 0 && step.output === 0) return
          await stats.recordStep(sessionID, step)
          if (childParents.has(sessionID) && !childModelNotified.has(sessionID)) {
            notifyParentOfChild(sessionID, true)
          }
          return
        }
        if (event.type === "session.usage.updated" || event.type === "session.status") {
          if (childParents.has(sessionID) && !childModelNotified.has(sessionID)) {
            notifyParentOfChild(sessionID, false)
          }
          if (isIdleEvent(event)) {
            subagentCache.invalidate(sessionID)
            notifyParentOfChild(sessionID)
            await stats.flush(sessionID)
          }
          return
        }
        if (event.type === "session.compaction.ended") {
          const compactionStatus = readEventData(event)?.["status"]
          if (compactionStatus === undefined || compactionStatus === "completed") {
            // 长会话压缩后历史里的尾部白名单声明可能被摘要合并：
            // 在压缩结束时直接重置并按 resume:false 补发策略声明，无需等用户再发新消息。
            await subagentModelGuard.triggerPrompt(sessionID, { reset: true }).catch(() => undefined)
          }
          await stats.recordCompaction(sessionID)
          panelEmitter.emit(sessionID)
          return
        }
        if (event.type === "session.created") {
          deletedSessions.delete(sessionID)
          subagentCache.invalidateAll()
          const parentID = readEventData(event)?.["parentID"]
          if (typeof parentID === "string" && parentID.length > 0) {
            setBounded(childParents, sessionID, parentID, 512)
            childModelNotified.delete(sessionID)
            panelEmitter.emit(parentID)
          }
          return
        }
        if (event.type === "session.archived") {
          commitAttribution.forget(sessionID)
          subagentCache.invalidateAll()
          const rawParent = readEventData(event)?.["parentID"]
          const parentID =
            typeof rawParent === "string" && rawParent.length > 0 ? rawParent : childParents.get(sessionID)
          childParents.delete(sessionID)
          childModelNotified.delete(sessionID)
          if (parentID !== undefined) {
            panelEmitter.emit(parentID)
          }
          return
        }
        if (event.type === "session.deleted") {
          deletedSessions.add(sessionID)
          subagentModelGuard.forget(sessionID)
          timePulse.forget(sessionID)
          roles.forget(sessionID)
          commitAttribution.forget(sessionID)
          traceRecorder.forget(sessionID)
          forgetSessionOwnership(ctx, sessionID)
          panelEmitter.forget(sessionID)
          subagentCache.invalidateAll()
          const rawParent = readEventData(event)?.["parentID"]
          const parentID =
            typeof rawParent === "string" && rawParent.length > 0 ? rawParent : childParents.get(sessionID)
          childParents.delete(sessionID)
          childModelNotified.delete(sessionID)
          for (const [childID, ownerID] of childParents) {
            if (ownerID === sessionID) {
              childParents.delete(childID)
              childModelNotified.delete(childID)
            }
          }
          if (parentID !== undefined) {
            panelEmitter.emit(parentID)
          }
          await stats.deleteSession(sessionID)
          return
        }
        if (event.type === "session.moved") {
          // 移动前先把本实例的脏统计落盘；随后失效归属与父子缓存，避免旧 location 继续记账。
          await stats.flush(sessionID)
          subagentCache.invalidate(sessionID)
          notifyParentOfChild(sessionID)
          childParents.delete(sessionID)
          childModelNotified.delete(sessionID)
          roles.forget(sessionID)
          subagentModelGuard.forget(sessionID)
          commitAttribution.forget(sessionID)
          timePulse.forget(sessionID)
          traceRecorder.forget(sessionID)
          forgetSessionOwnership(ctx, sessionID)
          return
        }
        // 一轮执行结束（成功/失败/打断/旧 idle）：把工作副本合并刷盘，保证面板与存档一致。
        if (isIdleEvent(event) || event.type === "session.execution.failed" || event.type === "session.execution.interrupted") {
          subagentCache.invalidate(sessionID)
          notifyParentOfChild(sessionID, true)
          await stats.flush(sessionID)
        }
      },
    ]

    const events = new AbortController()
    // 按会话串行、跨会话并行：每个 sessionID 一条链，后台排队分发，不再用全局单链把所有会话串成一队。
    // 输入：插件事件；输出：无。预期：同会话事件保序、异会话互不阻塞；单链失败不影响其他链（runSerial 语义）。
    const sessionChains = new Map<string, Promise<unknown>>()
    const eventLoop = (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          signal: events.signal,
          types: HANDLED_EVENT_TYPES,
        })) {
          const chainKey = readEventSessionID(event) ?? ""
          void runSerial(sessionChains, chainKey, () => dispatchEvent(handlers, event)).catch(() => undefined)
        }
      } catch {
        // aborted 或连接断开：卸载时正常路径
      }
      await Promise.allSettled([...sessionChains.values()])
    })()

    // 工具注册后刷新一次工具表，让当前会话的下一次请求就能看到新工具。
    await ctx.tool.reload()

    return async () => {
      events.abort()
      await eventLoop
      panelEmitter.dispose()
      await stats.dispose()
      subagentModelGuard.dispose()
      timePulse.dispose()
      await promptHook.dispose()
      await commitAttribution.dispose()
      sessionPruner.dispose()
      notifier.dispose()
      await toolAfter.dispose()
      await toolBefore.dispose()
      await generateHook.dispose()
      await compactionHook.dispose()
      await contextHook.dispose()
      traceRecorder.dispose()
      await scheduling.dispose()
      watcher.dispose()
      await rpc.dispose()
    }
  },
})
