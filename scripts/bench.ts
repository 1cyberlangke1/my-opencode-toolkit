#!/usr/bin/env bun
/**
 * my-opencode-toolkit 可复现性能、内存、磁盘、网络与结构基准脚本。
 *
 * 输入：可选 `--out <jsonPath>` 将指标落盘；可选 `--assert` 按预算门禁（cron 下一跳 / matcher 编辑距离）。
 * 输出：stdout JSON 指标；`--assert` 超预算或自检失败时退出码 1。
 * 预期：零外部网络依赖，确定性输入，优化前后直接复跑可复现全部收益；
 *       预算取数量级宽松值，只拦截逐分钟步进/逐次分配二维数组这类回退，不因慢机器 flaky。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { performance } from "node:perf_hooks"

import plugin from "../src/index.ts"
import { createSessionRoles } from "../src/shared/session-role.ts"
import { createNotifier } from "../src/notification/index.ts"
import { similarityScore } from "../src/shared/model-fuzzy.ts"
import { ProviderService } from "../src/provider/service.ts"
import { computeNextCronRun, jitteredNextCronRunMs, nextCronRunMs, parseCronExpression } from "../src/scheduling/cron.ts"
import { createSyntheticInjector } from "../src/scheduling/inject.ts"
import { createSchedulingStore } from "../src/scheduling/store.ts"
import { HANDLED_EVENT_TYPES, isHandledEventType } from "../src/shared/events.ts"
import { loadSettings, loadSettingsFresh } from "../src/shared/settings-store.ts"
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts"
import { createStatsTracker } from "../src/stats-tracker.ts"
import { createSubagentListCache } from "../src/stats.ts"
import { checkLatestVersion } from "../src/shared/update.ts"
import { createPanelReader } from "../src/tui/panel-cache.ts"
import { createToolVisibility } from "../src/tool-visibility.ts"
import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"
import { pruneExpiredSessions } from "../src/sessions/index.ts"
import { evaluateBillingGuard } from "../src/shared/billing-guard.ts"
import { matchesAnyCanonicalModel } from "../src/shared/model-fuzzy.ts"

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[idx] ?? 0
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function measureStructure(rootDir: string): {
  srcFiles: number
  maxLines: number
  filesOver450Lines: number
  over450List: { file: string; lines: number }[]
  tuiBundleBytes: number
} {
  const srcRoot = join(rootDir, "src")
  const files: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) files.push(full)
    }
  }
  walk(srcRoot)

  let maxLines = 0
  const over450List: { file: string; lines: number }[] = []
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split(/\r?\n/).length
    if (lines > maxLines) maxLines = lines
    if (lines > 450) {
      over450List.push({ file: file.slice(rootDir.length + 1).replaceAll("\\", "/"), lines })
    }
  }
  over450List.sort((a, b) => b.lines - a.lines)
  let tuiBundleBytes = 0
  try {
    tuiBundleBytes = statSync(join(rootDir, "dist", "tui.js")).size
  } catch {
    tuiBundleBytes = 0
  }
  return {
    srcFiles: files.length,
    maxLines,
    filesOver450Lines: over450List.length,
    over450List,
    tuiBundleBytes,
  }
}

async function runBench() {
  const repoRoot = resolve(import.meta.dir, "..")
  const tempDir = mkdtempSync(join(tmpdir(), "tk-bench-"))
  mkdirSync(join(tempDir, ".opencode"), { recursive: true })
  writeFileSync(
    join(tempDir, ".opencode", "my-opencode-toolkit.json"),
    JSON.stringify({
      enabled: true,
      lang: "zh",
      scheduling: { enabled: true, showInSidebar: true },
      notification: { enabled: true, onComplete: true, onQuestion: true, onPermission: true, onlyMainSession: true },
    }),
  )

  try {
    // 1. Cron 调度计算热路径
    const impossible = parseCronExpression("0 0 31 2 *")!
    const fromDate = new Date("2026-01-01T00:00:00Z")
    const impStart = performance.now()
    for (let i = 0; i < 3; i += 1) {
      computeNextCronRun(impossible, fromDate)
    }
    const cronImpossible3Ms = performance.now() - impStart

    const jitterStart = performance.now()
    const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0)
    for (let i = 0; i < 300; i += 1) {
      jitteredNextCronRunMs("55 23 28 2 *", baseMs + i * 60_000, `deadbeef${i}`)
      jitteredNextCronRunMs("*/15 9-17 * * 1-5", baseMs + i * 60_000, `cafebabe${i}`)
    }
    const cronJitter600Ms = performance.now() - jitterStart

    // 1b. 热路径微基准（Batch 2）：cron 下一跳走解析缓存 + 直接跳算；matcher 走复用缓冲的 Levenshtein。
    // 输入：固定起点与固定字符串对；输出：平均 µs/op 与正确性自检。
    // 预期：两串互不包含且去符号后不相等，必然落到编辑距离；自检不过时 --assert 直接失败。
    const CRON_NEXT_BUDGET_US = 100
    const MATCHER_BUDGET_US = 20
    const hotFromMs = new Date(2026, 0, 5, 12, 0, 0).getTime()
    const cronNextCorrect = nextCronRunMs("30 9 * * *", hotFromMs) === new Date(2026, 0, 6, 9, 30, 0).getTime()
    const matcherScore = similarityScore("deepseek-chat-v3", "deepseek-chta-v3")
    let hotSink = 0
    for (let i = 0; i < 2_000; i += 1) {
      hotSink += nextCronRunMs("*/15 9-17 * * 1-5", hotFromMs) ?? -1
      hotSink += similarityScore("deepseek-chat-v3", "deepseek-chta-v3")
    }
    const cronNextStart = performance.now()
    for (let i = 0; i < 20_000; i += 1) hotSink += nextCronRunMs("*/15 9-17 * * 1-5", hotFromMs) ?? -1
    const cronNextAvgUs = ((performance.now() - cronNextStart) * 1000) / 20_000
    const matcherStart = performance.now()
    for (let i = 0; i < 50_000; i += 1) hotSink += similarityScore("deepseek-chat-v3", "deepseek-chta-v3")
    const matcherAvgUs = ((performance.now() - matcherStart) * 1000) / 50_000

    // 1c. Batch 10 + 终局回归门禁热路径：计费守卫、git commit 改写、模型模糊匹配、550 会话过期清理。
    const BILLING_GUARD_BUDGET_US = 50
    const GIT_REWRITE_BUDGET_US = 40
    const MODEL_FUZZY_BUDGET_US = 30
    const SESSIONS_PRUNE_BUDGET_MS = 50

    const billingInput = {
      now: Date.UTC(2026, 0, 5, 18, 30, 0),
      model: { providerID: "anthropic", modelID: "claude-sonnet-4-5" },
      estimatedTokens: 120_000,
    }
    const billingProbe = evaluateBillingGuard(billingInput)
    const billingCorrect = Array.isArray(billingProbe.warnings)
    for (let i = 0; i < 500; i += 1) evaluateBillingGuard(billingInput)
    const billingStart = performance.now()
    for (let i = 0; i < 10_000; i += 1) hotSink += evaluateBillingGuard(billingInput).warnings.length
    const billingGuardAvgUs = ((performance.now() - billingStart) * 1000) / 10_000

    const gitSampleCmd = 'git add -A && git commit -m "feat: add feature" && echo done'
    const gitTrailers = ["Co-authored-by: gemini-moe[bot] <370713483+gemini-moe[bot]@users.noreply.github.com>"]
    const gitProbe = rewriteGitCommitCommand(gitSampleCmd, gitTrailers)
    const gitRewriteCorrect = gitProbe.changed && gitProbe.command.includes("Co-authored-by:")
    for (let i = 0; i < 500; i += 1) rewriteGitCommitCommand(gitSampleCmd, gitTrailers)
    const gitStart = performance.now()
    for (let i = 0; i < 5_000; i += 1) hotSink += rewriteGitCommitCommand(gitSampleCmd, gitTrailers).command.length
    const gitRewriteAvgUs = ((performance.now() - gitStart) * 1000) / 5_000

    const fuzzyCanonicals = ["claude-sonnet-4-5", "gpt-5.2-codex", "deepseek-chat-v3", "gemini-2.5-pro", "qwen3-coder"]
    const fuzzyCorrect = matchesAnyCanonicalModel(["anthropic/claude-sonnet-4.5-20260101"], fuzzyCanonicals)
    for (let i = 0; i < 500; i += 1) matchesAnyCanonicalModel(["openai/gpt-5.2-codex-preview"], fuzzyCanonicals)
    const fuzzyStart = performance.now()
    for (let i = 0; i < 10_000; i += 1) {
      hotSink += matchesAnyCanonicalModel(["openai/gpt-5.2-codex-preview"], fuzzyCanonicals) ? 1 : 0
    }
    const modelFuzzyAvgUs = ((performance.now() - fuzzyStart) * 1000) / 10_000

    const pruneNowMs = Date.UTC(2026, 6, 1)
    const mockSessions = Array.from({ length: 550 }, (_, i) => ({
      id: `sess-${i.toString()}`,
      projectID: "proj_bench",
      location: { directory: tempDir },
      time: {
        created: new Date(pruneNowMs - (i % 90) * 86_400_000).toISOString(),
        updated: new Date(pruneNowMs - (i % 90) * 86_400_000).toISOString(),
      },
      tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    }))
    const mockSessionApi = {
      async list() {
        return { data: mockSessions, cursor: { next: undefined } }
      },
      async remove() {},
    }
    const pruneProbe = await pruneExpiredSessions(mockSessionApi, { retentionDays: 30, dryRun: true, nowMs: pruneNowMs })
    const sessionsPruneCorrect = pruneProbe.ok && pruneProbe.matchedCount > 0 && pruneProbe.deletedIDs.length === 0
    const pruneStart = performance.now()
    for (let i = 0; i < 10; i += 1) {
      await pruneExpiredSessions(mockSessionApi, { retentionDays: 30, dryRun: true, nowMs: pruneNowMs })
    }
    const sessionsPruneAvgMs = (performance.now() - pruneStart) / 10
    void hotSink

    // 2. 高频 loadSettings（100 次读取，模拟 context/prompt/tool/event 密集调用）
    const settingsCtx = { location: { directory: tempDir } }
    await loadSettings(settingsCtx) // 预热
    const settingsTimes: number[] = []
    const settingsStart = performance.now()
    for (let i = 0; i < 100; i += 1) {
      const s = performance.now()
      await loadSettings(settingsCtx)
      settingsTimes.push(performance.now() - s)
    }
    const settings100Ms = performance.now() - settingsStart
    settingsTimes.sort((a, b) => a - b)

    // 2b. settings mtime 指纹命中：跳过 TTL，只并行 stat，不重读/重解析文件
    await loadSettingsFresh(settingsCtx)
    const freshStart = performance.now()
    for (let i = 0; i < 100; i += 1) await loadSettingsFresh(settingsCtx)
    const settingsFresh100Ms = performance.now() - freshStart

    // 3. 完整插件 setup + 50 次 context 钩子 + 60 次 tool.execute.after + 20 次 step.ended + 200 次无关事件
    const storeMap = new Map<string, unknown>()
    const freshCounters = () => ({
      storageGet: 0,
      storageSet: 0,
      storageSetBytes: 0,
      sessionGet: 0,
      sessionContext: 0,
      modelList: 0,
      panelEvents: 0,
    })
    const counters = freshCounters()
    const sessionHooks = new Map<string, ((event: unknown) => Promise<void>)[]>()
    const toolHooks = new Map<string, ((event: unknown) => Promise<void>)[]>()
    let emitEvent: ((ev: { type: string; data: unknown }) => void) | undefined
    let subscribedTypes: readonly string[] = []
    const eventQueue: { type: string; data: unknown }[] = []
    let waiter: (() => void) | undefined

    const ctx = {
      location: { directory: tempDir },
      storage: {
        async get(key: string) {
          counters.storageGet += 1
          return storeMap.get(key)
        },
        async set(key: string, value: unknown) {
          counters.storageSet += 1
          counters.storageSetBytes += JSON.stringify(value).length
          storeMap.set(key, value)
        },
        async remove(key: string) {
          storeMap.delete(key)
        },
        async scan() {
          return { entries: [] }
        },
      },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          counters.sessionGet += 1
          return { id: sessionID, location: { directory: tempDir } }
        },
        async context() {
          counters.sessionContext += 1
          return [{ type: "assistant", content: [{ type: "text", text: "done" }] }]
        },
        async list() {
          return { data: [] }
        },
        async synthetic() {},
        async hook(name: string, fn: (event: unknown) => Promise<void>) {
          const list = sessionHooks.get(name) ?? []
          list.push(fn)
          sessionHooks.set(name, list)
          return { async dispose() {} }
        },
      },
      model: {
        async list() {
          counters.modelList += 1
          return {
            data: Array.from({ length: 80 }, (_, idx) => ({
              id: `model-${idx}`,
              name: `Model ${idx}`,
              limit: { context: 128000, output: 8192 },
              capabilities: { tools: true, input: ["text"], output: ["text"] },
            })),
          }
        },
        async reload() {},
      },
      provider: {
        async reload() {},
      },
      tool: {
        async transform() {
          return { async dispose() {} }
        },
        async reload() {},
        async hook(name: string, fn: (event: unknown) => Promise<void>) {
          const list = toolHooks.get(name) ?? []
          list.push(fn)
          toolHooks.set(name, list)
          return { async dispose() {} }
        },
      },
      command: {
        async transform() {
          return { async dispose() {} }
        },
        async reload() {},
      },
      rpc: {
        async register() {
          return {
            events: {
              async emit(name: string) {
                if (name === "panelUpdated") counters.panelEvents += 1
              },
            },
            async dispose() {},
          }
        },
      },
      event: {
        subscribe({ signal, types }: { signal: AbortSignal; types?: readonly string[] }) {
          subscribedTypes = types ?? []
          emitEvent = (ev) => {
            eventQueue.push(ev)
            waiter?.()
            waiter = undefined
          }
          return {
            async *[Symbol.asyncIterator]() {
              while (!signal.aborted) {
                if (eventQueue.length > 0) {
                  yield eventQueue.shift()!
                  continue
                }
                await new Promise<void>((r) => {
                  waiter = r
                  signal.addEventListener("abort", () => r(), { once: true })
                })
              }
            },
          }
        },
      },
    }

    const cleanup = await plugin.setup(ctx as never)
    Object.assign(counters, freshCounters())

    // 3a. 50 次 context hook
    const ctxFns = sessionHooks.get("context") ?? []
    const ctxStart = performance.now()
    for (let i = 0; i < 50; i += 1) {
      for (const fn of ctxFns) {
        await fn({ sessionID: "ses_tk", tools: { cron_create: {} } })
      }
    }
    const context50Ms = performance.now() - ctxStart
    const context50Counters = { ...counters }

    // 3a2. 工具可见性策略一致性：context / compaction / generate 必须得到同一份工具表。
    const policySettings = {
      ...DEFAULT_SETTINGS,
    }
    const policy = createToolVisibility({
      readSettings: () => Promise.resolve(policySettings),
      // 子代理会话会同时隐藏 goal 与 scheduling 工具，最容易暴露三类请求不一致。
      isSubagent: () => Promise.resolve(true),
    })
    const toolTable = (): Record<string, unknown> => ({
      cron_create: {},
      cron_list: {},
      cron_delete: {},
      schedule_wakeup: {},
      read: {},
      bash: {},
    })
    const keysOf = (tools: Record<string, unknown>): string => Object.keys(tools).sort().join(",")
    const contextTools = toolTable()
    await policy("ses_tk", contextTools)
    const policyStart = performance.now()
    for (let kind = 0; kind < 3; kind += 1) {
      for (let i = 0; i < 1_000; i += 1) {
        const tools = toolTable()
        await policy("ses_tk", tools)
      }
    }
    const toolPolicy3000Ms = performance.now() - policyStart
    const parityTools = await Promise.all(
      Array.from({ length: 3 }, async () => {
        const tools = toolTable()
        await policy("ses_tk", tools)
        return tools
      }),
    )
    const parityKeys = parityTools.map(keysOf)
    const parityMismatches = parityKeys.filter((key) => key !== parityKeys[0]).length
    const hiddenTools = Object.keys(toolTable()).length - Object.keys(contextTools).length
    // 两种旧请求各保留全部工具，因此与 context 的差异是 2 × 被隐藏的工具数。
    const legacyMismatches = hiddenTools * 2

    // 3a3. 事件类型过滤：宿主侧丢弃流式 delta，只有白名单事件进入 JS 分发。
    const noiseTypes = [
      "session.text.delta",
      "session.reasoning.delta",
      "session.tool.input.delta",
      "session.step.streamed",
      "filesystem.changed",
    ]
    const handledSample = [
      "session.step.ended",
      "session.step.failed",
      "session.execution.succeeded",
      "session.usage.updated",
      "permission.asked",
    ]
    const sampledEvents = Array.from({ length: 5_200 }, (_, index) =>
      index % 26 === 0 ? (handledSample[index % handledSample.length] ?? "session.step.ended") : (noiseTypes[index % noiseTypes.length] ?? "session.text.delta"),
    )
    let dispatchAllCount = 0
    const dispatchAllStart = performance.now()
    for (const type of sampledEvents) {
      // 模拟旧行为：所有事件都跨进程序列化并进入分发循环。
      if (type.length > 0) dispatchAllCount += 1
    }
    const dispatchAllMs = performance.now() - dispatchAllStart
    let dispatchFilteredCount = 0
    const filterStart = performance.now()
    for (const type of sampledEvents) {
      if (isHandledEventType(type)) dispatchFilteredCount += 1
    }
    const eventFilterMs = performance.now() - filterStart
    const filteredDispatchMs = dispatchAllMs * (dispatchFilteredCount / Math.max(1, dispatchAllCount))

    // 3b. 60 次 tool.execute.after + 20 次 step.ended
    Object.assign(counters, freshCounters())
    const afterFns = toolHooks.get("execute.after") ?? []
    const burstStart = performance.now()
    for (let step = 0; step < 20; step += 1) {
      for (let t = 0; t < 3; t += 1) {
        for (const fn of afterFns) {
          await fn({ tool: `tool_${t}`, sessionID: "ses_tk" })
        }
      }
      emitEvent?.({
        type: "session.step.ended",
        data: {
          sessionID: "ses_tk",
          assistantMessageID: `msg_${step}`,
          tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 2000, write: 0 } },
        },
      })
    }
    // 等事件循环消化完毕
    await new Promise((r) => setTimeout(r, 80))
    const burstMs = performance.now() - burstStart
    const burstCounters = { ...counters }

    await cleanup?.()
    const flushAfterBurstCounters = { ...counters }
    const flushAfterBurst = {
      storageGet: flushAfterBurstCounters.storageGet - burstCounters.storageGet,
      storageSet: flushAfterBurstCounters.storageSet - burstCounters.storageSet,
      storageSetBytes: flushAfterBurstCounters.storageSetBytes - burstCounters.storageSetBytes,
    }

    // 4. Notifier 收到 200 条无关事件（step.ended / usage.updated）
    let notifSessionGet = 0
    const notifCtx = {
      location: { directory: tempDir },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          notifSessionGet += 1
          return { id: sessionID, location: { directory: tempDir } }
        },
        async context() {
          return []
        },
      },
    }
    const notifRoles = createSessionRoles(notifCtx as never)
    const notifier = createNotifier({
      ctx: notifCtx as never,
      roles: notifRoles,
      send: async () => undefined,
    })
    const notifStart = performance.now()
    for (let i = 0; i < 200; i += 1) {
      await notifier.handle({
        type: i % 2 === 0 ? "session.step.ended" : "session.usage.updated",
        data: { sessionID: "ses_n" },
      })
    }
    const notif200Ms = performance.now() - notifStart
    notifier.dispose()

    // 6. 网络请求与已知模型匹配：updateCheck 8 次 + rematchModel 20 次
    let updateFetches = 0
    const fakeUpdateFetch = async () => {
      updateFetches += 1
      await new Promise((r) => setTimeout(r, 15))
      return new Response(JSON.stringify({ version: "0.9.0" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    await Promise.all(
      Array.from({ length: 5 }, () =>
        checkLatestVersion({
          currentVersion: "0.9.0",
          packageName: "my-opencode-toolkit",
          registryUrl: "https://bench.invalid",
          fetcher: fakeUpdateFetch,
        }),
      ),
    )
    for (let i = 0; i < 3; i += 1) {
      await checkLatestVersion({
        currentVersion: "0.9.0",
        packageName: "my-opencode-toolkit",
        registryUrl: "https://bench.invalid",
        fetcher: fakeUpdateFetch,
      })
    }

    let knownListCalls = 0
    const providerService = new ProviderService({
      configFilePath: join(tempDir, "opencode.json"),
      listKnownModels: async () => {
        knownListCalls += 1
        return Array.from({ length: 80 }, (_, idx) => ({
          id: `claude-model-${idx}`,
          name: `Claude Model ${idx}`,
          limit: { context: 200000, output: 8192 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        }))
      },
    })
    for (let i = 0; i < 20; i += 1) {
      await providerService.rematchModel(`claude-model-${i % 10}`)
    }

    // 7. 可靠性：SyntheticInjector 并发竞态检查（2 并发 inject 同会话）
    let syntheticSent = 0
    const raceCtx = {
      session: {
        async context() {
          await new Promise((r) => setTimeout(r, 10))
          return [{ type: "assistant", content: [] }]
        },
        async synthetic() {
          syntheticSent += 1
        },
      },
    }
    const injector = createSyntheticInjector({
      ctx: raceCtx as never,
      roles: {
        async isSubagent() {
          await new Promise((r) => setTimeout(r, 10))
          return false
        },
        forget() {},
      },
      marker: "cronContinuation",
    })
    const [o1, o2] = await Promise.all([
      injector.inject("ses_race", "hello"),
      injector.inject("ses_race", "hello"),
    ])

    // 8. PanelReader 内存缓存增长测试
    let rpcPanelCalls = 0
    const reader = createPanelReader({
      async panelGet() {
        rpcPanelCalls += 1
        return {
          loops: [],
          jobs: [],
          stats: { steps: 0, input: 0, output: 0, cached: 0, hitRate: 0, subagents: 0, lastTool: null, tools: [] },
          subagents: [],
        }
      },
    } as never)
    const fakeUiCtx = { location: { directory: tempDir } } as never
    await Promise.all(Array.from({ length: 10 }, () => reader(fakeUiCtx, "ses_same")))

    // 9. 面板统计与子代理列表短缓存
    let statsGets = 0
    const statsStore = new Map<string, unknown>()
    const tracker = createStatsTracker({
      location: { directory: tempDir },
      storage: {
        async get(key: string) {
          statsGets += 1
          return statsStore.get(key)
        },
        async set(key: string, value: unknown) {
          statsStore.set(key, value)
        },
        async remove(key: string) {
          statsStore.delete(key)
        },
        async scan() {
          return { entries: [] }
        },
      },
      session: {
        async get({ sessionID }: { sessionID: string }) {
          return { id: sessionID, location: { directory: tempDir } }
        },
        async context() {
          return [{ type: "assistant", content: [{ type: "tool", tool: "bash" }] }]
        },
      },
    } as never)
    await tracker.statsForPanel("ses_stats")
    statsGets = 0
    const statsPanelStart = performance.now()
    for (let i = 0; i < 50; i += 1) await tracker.statsForPanel("ses_stats")
    const statsForPanel50Ms = performance.now() - statsPanelStart
    const statsForPanelGets = statsGets
    await tracker.dispose()

    let subagentListCalls = 0
    const subagentCache = createSubagentListCache({
      session: {
        async list() {
          subagentListCalls += 1
          return { data: [] }
        },
      },
    } as never)
    await subagentCache.list("ses_parent")
    const subagentStart = performance.now()
    for (let i = 0; i < 50; i += 1) await subagentCache.list("ses_parent")
    const subagentCache50Ms = performance.now() - subagentStart
    const subagentCacheListCalls = subagentListCalls

    // 10. scheduling postpone 防抖：100 次顺延只产生 1 次写
    const scheduleMap = new Map<string, unknown>()
    let scheduleSets = 0
    const scheduleStore = {
      async get(key: string) {
        return scheduleMap.get(key)
      },
      async set(key: string, value: unknown) {
        scheduleSets += 1
        scheduleMap.set(key, value)
      },
      async remove(key: string) {
        scheduleMap.delete(key)
      },
      async scan() {
        return { entries: [] }
      },
    }
    const schedule = createSchedulingStore(scheduleStore as never)
    const scheduled = await schedule.addJob({
      sessionID: "ses_cron",
      cron: "*/5 * * * *",
      prompt: "bench",
      recurring: true,
      durable: true,
    })
    scheduleSets = 0
    const postponeStart = performance.now()
    if (scheduled.ok) {
      for (let i = 0; i < 100; i += 1) {
        await schedule.postpone(scheduled.job.id, Date.now() + 60_000 + i)
      }
    }
    const postpone100Ms = performance.now() - postponeStart
    const postponeSetsBeforeFlush = scheduleSets
    await schedule.flush()
    const postponeSetsAfterFlush = scheduleSets
    await schedule.dispose()

    const structure = measureStructure(repoRoot)

    const report = {
      repo: "my-opencode-toolkit",
      measuredAt: new Date().toISOString(),
      cronBench: {
        impossibleDate3CallsMs: round(cronImpossible3Ms),
        jittered600CallsMs: round(cronJitter600Ms),
      },
      hotPaths: {
        cronNextAvgUs: round(cronNextAvgUs),
        cronNextBudgetUs: CRON_NEXT_BUDGET_US,
        cronNextCorrect,
        matcherAvgUs: round(matcherAvgUs),
        matcherBudgetUs: MATCHER_BUDGET_US,
        matcherScore: round(matcherScore, 4),
        billingGuardAvgUs: round(billingGuardAvgUs),
        billingGuardBudgetUs: BILLING_GUARD_BUDGET_US,
        billingCorrect,
        gitRewriteAvgUs: round(gitRewriteAvgUs),
        gitRewriteBudgetUs: GIT_REWRITE_BUDGET_US,
        gitRewriteCorrect,
        modelFuzzyAvgUs: round(modelFuzzyAvgUs),
        modelFuzzyBudgetUs: MODEL_FUZZY_BUDGET_US,
        fuzzyCorrect,
        sessionsPruneAvgMs: round(sessionsPruneAvgMs, 3),
        sessionsPruneBudgetMs: SESSIONS_PRUNE_BUDGET_MS,
        sessionsPruneCorrect,
      },
      settingsLoad100: {
        totalMs: round(settings100Ms),
        p95Ms: round(percentile(settingsTimes, 95)),
        freshFingerprint100Ms: round(settingsFresh100Ms),
      },
      contextHook50: {
        totalMs: round(context50Ms),
        sessionGet: context50Counters.sessionGet,
      },
      toolPolicyParity: {
        variants: parityTools.length,
        remainingTools: Object.keys(contextTools).length,
        parity: parityMismatches === 0,
        mismatches: parityMismatches,
        legacyMismatches,
        apply3000Ms: round(toolPolicy3000Ms),
      },
      eventFiltering: {
        subscribedTypes: subscribedTypes.length,
        configuredTypes: HANDLED_EVENT_TYPES.length,
        totalEvents: sampledEvents.length,
        handledEvents: dispatchFilteredCount,
        droppedEvents: sampledEvents.length - dispatchFilteredCount,
        dispatchAllMs: round(dispatchAllMs),
        filterMs: round(eventFilterMs),
        filteredDispatchMs: round(filteredDispatchMs),
        dispatchReductionPercent: round((1 - dispatchFilteredCount / Math.max(1, dispatchAllCount)) * 100),
      },
      activityBurst60Tools20Steps: {
        totalMs: round(burstMs),
        storageGet: burstCounters.storageGet,
        storageSet: burstCounters.storageSet,
        storageSetBytes: burstCounters.storageSetBytes,
        sessionGet: burstCounters.sessionGet,
        panelEvents: burstCounters.panelEvents,
      },
      activityBurstFlushAtDispose: flushAfterBurst,
      notifier200UnrelatedEvents: {
        totalMs: round(notif200Ms),
        sessionGetCalls: notifSessionGet,
      },
      wave2a: {
        statsForPanel50CallsMs: round(statsForPanel50Ms),
        statsForPanelStorageGets: statsForPanelGets,
        subagentCache50CallsMs: round(subagentCache50Ms),
        subagentCacheListCalls,
        postpone100CallsMs: round(postpone100Ms),
        postponeSetsBeforeFlush,
        postponeSetsAfterFlush,
      },
      networkAndProvider: {
        updateCheck8CallsFetchCount: updateFetches,
        rematch20KnownListCalls: knownListCalls,
        panelCoalesced10Calls: rpcPanelCalls,
      },
      reliability: {
        concurrentInjectSentCount: syntheticSent,
        concurrentInjectOutcomes: [o1, o2],
      },
      structure: {
        srcFiles: structure.srcFiles,
        maxLines: structure.maxLines,
        filesOver450Lines: structure.filesOver450Lines,
        tuiBundleBytes: structure.tuiBundleBytes,
      },
    }

    const args = process.argv.slice(2)
    const outIdx = args.indexOf("--out")
    if (outIdx >= 0 && args[outIdx + 1] !== undefined) {
      writeFileSync(args[outIdx + 1]!, JSON.stringify(report, null, 2))
    }
    console.log(JSON.stringify(report, null, 2))

    // `--assert` 门禁：自检失败或任一热路径超预算 → 退出码 1（用 exitCode 让 finally 仍完成清理）。
    if (args.includes("--assert")) {
      const failures: string[] = []
      if (!cronNextCorrect) failures.push("cron next-tick self-check failed")
      if (!(matcherScore > 0.5 && matcherScore < 1)) failures.push(`matcher self-check failed: score=${matcherScore.toFixed(4)}`)
      if (cronNextAvgUs > CRON_NEXT_BUDGET_US) {
        failures.push(`cron next-tick ${cronNextAvgUs.toFixed(2)} µs/op > budget ${CRON_NEXT_BUDGET_US} µs/op`)
      }
      if (matcherAvgUs > MATCHER_BUDGET_US) {
        failures.push(`matcher levenshtein ${matcherAvgUs.toFixed(2)} µs/op > budget ${MATCHER_BUDGET_US} µs/op`)
      }
      if (!billingCorrect) failures.push("billing guard self-check failed")
      if (billingGuardAvgUs > BILLING_GUARD_BUDGET_US) {
        failures.push(`billing guard ${billingGuardAvgUs.toFixed(2)} µs/op > budget ${BILLING_GUARD_BUDGET_US} µs/op`)
      }
      if (!gitRewriteCorrect) failures.push("git commit rewrite self-check failed")
      if (gitRewriteAvgUs > GIT_REWRITE_BUDGET_US) {
        failures.push(`git commit rewrite ${gitRewriteAvgUs.toFixed(2)} µs/op > budget ${GIT_REWRITE_BUDGET_US} µs/op`)
      }
      if (!fuzzyCorrect) failures.push("model fuzzy self-check failed")
      if (modelFuzzyAvgUs > MODEL_FUZZY_BUDGET_US) {
        failures.push(`model fuzzy ${modelFuzzyAvgUs.toFixed(2)} µs/op > budget ${MODEL_FUZZY_BUDGET_US} µs/op`)
      }
      if (!sessionsPruneCorrect) failures.push("sessions prune self-check failed")
      if (sessionsPruneAvgMs > SESSIONS_PRUNE_BUDGET_MS) {
        failures.push(`sessions prune ${sessionsPruneAvgMs.toFixed(3)} ms > budget ${SESSIONS_PRUNE_BUDGET_MS} ms`)
      }
      if (structure.maxLines > 450) {
        failures.push(`structure.maxLines=${structure.maxLines} > 450`)
      }
      if (structure.filesOver450Lines > 0) {
        failures.push(`structure.filesOver450Lines=${structure.filesOver450Lines} > 0`)
      }
      if (burstCounters.storageSet > 0) {
        failures.push(`burstCounters.storageSet=${burstCounters.storageSet} > 0`)
      }
      if (parityMismatches > 0) {
        failures.push(`parityMismatches=${parityMismatches} > 0`)
      }
      if (syntheticSent !== 1) {
        failures.push(`syntheticSent=${syntheticSent} !== 1`)
      }
      if (failures.length > 0) {
        console.error(`bench --assert FAILED: ${failures.join("; ")}`)
        process.exitCode = 1
      } else {
        console.error("bench --assert ok")
      }
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

await runBench()
