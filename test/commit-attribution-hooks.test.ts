import type { Plugin } from "@opencode/plugin"
import { describe, expect, it } from "vitest"

import { createCommitAttribution } from "../src/commit-attribution/index.ts"
import { AttributionTracker } from "../src/commit-attribution/tracker.ts"
import {
  DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
  type CommitAttributionSettings,
} from "../src/shared/coauthor.ts"

type SessionInfo = {
  readonly parentID?: string
  readonly agent?: string
  readonly model?: { readonly id: string; readonly providerID: string }
}

type ToolBeforeEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  input: unknown
}

type ToolAfterEvent = {
  readonly tool: string
  readonly sessionID: string
  readonly agent: string
  readonly id: string
  readonly input: unknown
  readonly status: "completed" | "error"
  readonly result?: unknown
}

type ModelRequestEvent = {
  readonly sessionID: string
  readonly agent: string
  readonly kind: string
  readonly model: { readonly id?: string; readonly modelID?: string; readonly providerID: string }
}

type Harness = {
  readonly attribution: Awaited<ReturnType<typeof createCommitAttribution>>
  readonly sessions: Map<string, SessionInfo>
  readonly settings: { current: CommitAttributionSettings }
  readonly disposed: string[]
  readonly tracker: AttributionTracker
  readonly emitModel: (event: ModelRequestEvent) => void
  readonly emitBefore: (event: ToolBeforeEvent) => Promise<ToolBeforeEvent>
  readonly emitAfter: (event: ToolAfterEvent) => Promise<void>
}

/** 输入：可选设置与会话表；输出：捕获钩子的假插件上下文与事件发射器。预期：贴近 V2 事件形状。 */
async function makeHarness(options?: {
  readonly settings?: CommitAttributionSettings
  readonly sessions?: Record<string, SessionInfo>
  readonly readError?: Error
}): Promise<Harness> {
  const beforeHooks: ((event: ToolBeforeEvent) => void | Promise<void>)[] = []
  const afterHooks: ((event: ToolAfterEvent) => void | Promise<void>)[] = []
  const modelHooks: ((event: ModelRequestEvent) => void | Promise<void>)[] = []
  const disposed: string[] = []
  const sessions = new Map<string, SessionInfo>(Object.entries(options?.sessions ?? {}))
  const settings = { current: options?.settings ?? DEFAULT_COMMIT_ATTRIBUTION_SETTINGS }

  const ctx = {
    session: {
      get: ({ sessionID }: { readonly sessionID: string }) => Promise.resolve(sessions.get(sessionID)),
      hook: (name: string, callback: (event: ModelRequestEvent) => void | Promise<void>) => {
        modelHooks.push(callback)
        return Promise.resolve({ dispose: () => Promise.resolve().then(() => disposed.push(name)) })
      },
    },
    tool: {
      hook: (name: string, callback: (event: never) => void | Promise<void>) => {
        if (name === "execute.before") beforeHooks.push(callback as (event: ToolBeforeEvent) => void | Promise<void>)
        else afterHooks.push(callback as (event: ToolAfterEvent) => void | Promise<void>)
        return Promise.resolve({ dispose: () => Promise.resolve().then(() => disposed.push(name)) })
      },
    },
  } as unknown as Plugin.Context

  const tracker = new AttributionTracker()
  const attribution = await createCommitAttribution({
    ctx,
    tracker,
    readSettings: () => {
      if (options?.readError !== undefined) return Promise.reject(options.readError)
      return Promise.resolve(settings.current)
    },
  })

  return {
    attribution,
    sessions,
    settings,
    disposed,
    tracker,
    emitModel(event) {
      for (const hook of modelHooks) void hook(event)
    },
    async emitBefore(event) {
      for (const hook of beforeHooks) await hook(event)
      return event
    },
    async emitAfter(event) {
      for (const hook of afterHooks) await hook(event)
    },
  }
}

const MAIN = "ses_main"
const CHILD = "ses_child"
const OTHER = "ses_other"
const OTHER_CHILD = "ses_other_child"

const DEEPSEEK_EMAIL = "370757360+deepseek-moe[bot]@users.noreply.github.com"
const HUNYUAN_EMAIL = "370988466+hunyuan-moe[bot]@users.noreply.github.com"
const SEEDANCE_EMAIL = "370793921+seedance-moe[bot]@users.noreply.github.com"
const CLAUDE_EMAIL = "370742378+claude-moe[bot]@users.noreply.github.com"

/** 输入：harness + 会话/代理/模型；输出：无。预期：模拟一次主模型请求事件。 */
function requestModel(
  harness: Harness,
  sessionID: string,
  agent: string,
  modelID: string,
  options?: { readonly providerID?: string; readonly kind?: string },
): void {
  harness.emitModel({
    sessionID,
    agent,
    kind: options?.kind ?? "primary",
    model: { id: modelID, providerID: options?.providerID ?? "magpie" },
  })
}

/** 输入：harness + 父会话 + 调用 id + 子代理参数；输出：无。预期：触发一次 subagent/task 工具调用前钩子。 */
async function dispatchSubagent(
  harness: Harness,
  parentSessionID: string,
  callID: string,
  input: Record<string, unknown>,
  tool = "subagent",
): Promise<ToolBeforeEvent> {
  return harness.emitBefore({ tool, sessionID: parentSessionID, agent: "build", id: callID, input })
}

/** 输入：harness + 会话 + 命令；输出：改写后的 shell 命令。预期：模拟 OpenCode shell 工具提交。 */
async function commit(
  harness: Harness,
  sessionID: string,
  callID: string,
  command = "git commit -m \"feat: test\"",
  agent = "build",
): Promise<{ readonly command: unknown; readonly event: ToolBeforeEvent }> {
  const event = await harness.emitBefore({ tool: "shell", sessionID, agent, id: callID, input: { command } })
  return { command: (event.input as { command?: unknown } | undefined)?.command, event }
}

describe("commit-attribution 钩子集成", () => {
  it("主代理提交时主模型在上、派发子代理模型在下，并按 modelID 选邮箱", async () => {
    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "DeepSeek-V4.1-Flash")
    await dispatchSubagent(harness, MAIN, "call_sub", { agent: "general", description: "helper", prompt: "hi" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "call_sub",
      input: { agent: "general" },
      status: "completed",
      result: { metadata: { sessionID: CHILD } },
    })
    requestModel(harness, CHILD, "general", "HUNYUAN-T1")

    const result = await commit(harness, MAIN, "call_commit", "git commit -F msg.txt")
    expect(result.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-DeepSeek-V4.1-Flash <${DEEPSEEK_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-HUNYUAN-T1 <${HUNYUAN_EMAIL}>' ` +
        "-F msg.txt",
    )
    expect(harness.tracker.pendingSubagents(MAIN)).toHaveLength(1)

    await harness.emitAfter({
      tool: "shell",
      sessionID: MAIN,
      agent: "build",
      id: "call_commit",
      input: result.event.input,
      status: "completed",
      result: { output: "committed" },
    })
    expect(harness.tracker.pendingSubagents(MAIN)).toEqual([])
    await harness.attribution.dispose()
  })

  it("提交成功只清空本次包含的子代理，提交失败保留待下次署名", async () => {
    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "deepseek-v4")
    await dispatchSubagent(harness, MAIN, "sub_1", { agent: "explore" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "sub_1",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: CHILD } },
    })
    requestModel(harness, CHILD, "explore", "seedance-1.0")

    const first = await commit(harness, MAIN, "commit_1")
    expect(first.command).toContain("opencode-subagent-seedance-1.0")
    await harness.emitAfter({
      tool: "shell",
      sessionID: MAIN,
      agent: "build",
      id: "commit_1",
      input: first.event.input,
      status: "completed",
      result: {},
    })
    expect(harness.tracker.pendingSubagents(MAIN)).toEqual([])

    await dispatchSubagent(harness, MAIN, "sub_2", { agent: "general" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "sub_2",
      input: { agent: "general" },
      status: "completed",
      result: { metadata: { sessionID: "ses_child_2" } },
    })
    requestModel(harness, "ses_child_2", "general", "hunyuan-t1")

    const failed = await commit(harness, MAIN, "commit_2")
    expect(failed.command).toContain("opencode-subagent-hunyuan-t1")
    await harness.emitAfter({
      tool: "shell",
      sessionID: MAIN,
      agent: "build",
      id: "commit_2",
      input: failed.event.input,
      status: "error",
    })
    expect(harness.tracker.pendingSubagents(MAIN)).toHaveLength(1)

    const retry = await commit(harness, MAIN, "commit_3")
    expect(retry.command).toContain("opencode-subagent-hunyuan-t1")
    await harness.attribution.dispose()
  })

  it("同一父会话派发多个子代理按顺序署名，成功提交后全部清空", async () => {
    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "seedance-1.0")
    await dispatchSubagent(harness, MAIN, "sub_a", { agent: "explore" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "sub_a",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "child_a" } },
    })
    requestModel(harness, "child_a", "explore", "deepseek-v4")
    await dispatchSubagent(harness, MAIN, "sub_b", { agent: "general" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "sub_b",
      input: { agent: "general" },
      status: "completed",
      result: { metadata: { sessionID: "child_b" } },
    })
    requestModel(harness, "child_b", "general", "hunyuan-t1")

    const first = await commit(harness, MAIN, "commit_multi")
    expect(first.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-seedance-1.0 <${SEEDANCE_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-deepseek-v4 <${DEEPSEEK_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-hunyuan-t1 <${HUNYUAN_EMAIL}>' ` +
        '-m "feat: test"',
    )
    await harness.emitAfter({
      tool: "shell",
      sessionID: MAIN,
      agent: "build",
      id: "commit_multi",
      input: first.event.input,
      status: "completed",
      result: {},
    })
    expect(harness.tracker.pendingSubagents(MAIN)).toEqual([])

    const second = await commit(harness, MAIN, "commit_after_clear")
    expect(second.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-seedance-1.0 <${SEEDANCE_EMAIL}>' ` +
        '-m "feat: test"',
    )
    await harness.attribution.dispose()
  })

  it("跨会话交错完全不串线：模型、子代理、提交与子会话各自隔离", async () => {
    const harness = await makeHarness({
      sessions: {
        [CHILD]: { parentID: MAIN, agent: "explore" },
        [OTHER_CHILD]: { parentID: OTHER, agent: "general" },
      },
    })
    requestModel(harness, MAIN, "build", "deepseek-v4.1-flash")
    requestModel(harness, OTHER, "build", "hunyuan-t1")

    // 交错派发与绑定
    await dispatchSubagent(harness, MAIN, "a_sub", { agent: "explore" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "a_sub",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: CHILD } },
    })
    await dispatchSubagent(harness, OTHER, "b_sub", { agent: "general" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: OTHER,
      agent: "build",
      id: "b_sub",
      input: { agent: "general" },
      status: "completed",
      result: { metadata: { sessionID: OTHER_CHILD } },
    })
    requestModel(harness, CHILD, "explore", "seedance-1.0")
    requestModel(harness, OTHER_CHILD, "general", "claude-opus-4-6")

    const a = await commit(harness, MAIN, "a_commit")
    expect(a.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-deepseek-v4.1-flash <${DEEPSEEK_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-seedance-1.0 <${SEEDANCE_EMAIL}>' ` +
        '-m "feat: test"',
    )
    expect(String(a.command)).not.toContain("hunyuan")
    expect(String(a.command)).not.toContain("claude")

    const b = await commit(harness, OTHER, "b_commit")
    expect(b.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-hunyuan-t1 <${HUNYUAN_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-claude-opus-4-6 <${CLAUDE_EMAIL}>' ` +
        '-m "feat: test"',
    )
    expect(String(b.command)).not.toContain("deepseek")
    expect(String(b.command)).not.toContain("seedance")

    // 子会话自己提交时只用子代理模板署名自己，不串入父会话或其他会话。
    const childCommit = await commit(harness, CHILD, "child_commit", "git commit -m \"child\"", "explore")
    expect(childCommit.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-subagent-seedance-1.0 <${SEEDANCE_EMAIL}>' ` +
        '-m "child"',
    )
    expect(String(childCommit.command)).not.toContain("deepseek")
    expect(String(childCommit.command)).not.toContain("claude")

    await harness.attribution.dispose()
  })

  it("不同会话使用相同工具调用 id 也不会互相覆盖或串线", async () => {
    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "deepseek-v4")
    requestModel(harness, OTHER, "build", "hunyuan-t1")
    await dispatchSubagent(harness, MAIN, "same_call", { agent: "explore" })
    await dispatchSubagent(harness, OTHER, "same_call", { agent: "general" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "same_call",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: "child_main" } },
    })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: OTHER,
      agent: "build",
      id: "same_call",
      input: { agent: "general" },
      status: "completed",
      result: { metadata: { sessionID: "child_other" } },
    })
    requestModel(harness, "child_main", "explore", "seedance-1.0")
    requestModel(harness, "child_other", "general", "claude-opus-4-6")

    const a = await commit(harness, MAIN, "same_commit")
    expect(a.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-deepseek-v4 <${DEEPSEEK_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-seedance-1.0 <${SEEDANCE_EMAIL}>' ` +
        '-m "feat: test"',
    )
    const b = await commit(harness, OTHER, "same_commit")
    expect(b.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-hunyuan-t1 <${HUNYUAN_EMAIL}>' ` +
        `--trailer 'Co-authored-by: opencode-subagent-claude-opus-4-6 <${CLAUDE_EMAIL}>' ` +
        '-m "feat: test"',
    )

    await harness.emitAfter({
      tool: "shell",
      sessionID: MAIN,
      agent: "build",
      id: "same_commit",
      input: a.event.input,
      status: "completed",
      result: {},
    })
    expect(harness.tracker.pendingSubagents(MAIN)).toEqual([])
    expect(harness.tracker.pendingSubagents(OTHER)).toHaveLength(1)
    await harness.emitAfter({
      tool: "shell",
      sessionID: OTHER,
      agent: "build",
      id: "same_commit",
      input: b.event.input,
      status: "completed",
      result: {},
    })
    expect(harness.tracker.pendingSubagents(OTHER)).toEqual([])
    await harness.attribution.dispose()
  })

  it("子代理派发失败会移除记录；旧版 task 工具与 resumed sessionID 也能识别", async () => {
    const harness = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        subagentTemplate: "opencode-subagent-{agent}-{model}",
      },
      sessions: { [CHILD]: { parentID: MAIN, agent: "explore" } },
    })
    requestModel(harness, MAIN, "build", "deepseek-v4")

    await dispatchSubagent(harness, MAIN, "fail_sub", { agent: "general" })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "fail_sub",
      input: { agent: "general" },
      status: "error",
    })
    expect(harness.tracker.pendingSubagents(MAIN)).toEqual([])

    await dispatchSubagent(harness, MAIN, "legacy_sub", { subagent_type: "explore", task_id: CHILD }, "task")
    requestModel(harness, CHILD, "explore", "hunyuan-t1")
    const result = await commit(harness, MAIN, "commit_legacy")
    expect(result.command).toContain(
      `Co-authored-by: opencode-subagent-explore-hunyuan-t1 <${HUNYUAN_EMAIL}>`,
    )
    await harness.attribution.dispose()
  })

  it("子代理模型尚未上报时回落到模型覆盖参数或父模型", async () => {
    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "deepseek-v4")
    await dispatchSubagent(harness, MAIN, "override_sub", {
      agent: "general",
      model: "fake/hunyuan-t1#high",
    })
    await harness.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "override_sub",
      input: { agent: "general" },
      status: "completed",
      result: { metadata: { sessionID: "ses_child_override" } },
    })

    const result = await commit(harness, MAIN, "commit_override")
    expect(result.command).toContain(
      `Co-authored-by: opencode-subagent-hunyuan-t1 <${HUNYUAN_EMAIL}>`,
    )
    await harness.attribution.dispose()
  })

  it("模型请求只接受 primary；缺失时用 session.get 的 model/agent 回落", async () => {
    const harness = await makeHarness({
      sessions: {
        [MAIN]: { agent: "build", model: { id: "deepseek-v4", providerID: "p" } },
        [CHILD]: { parentID: MAIN, agent: "explore", model: { id: "hunyuan-t1", providerID: "p" } },
      },
    })
    requestModel(harness, MAIN, "build", "claude-opus-4-6", { kind: "title" })
    const result = await commit(harness, MAIN, "commit_fallback")
    expect(result.command).toContain(`Co-authored-by: opencode-deepseek-v4 <${DEEPSEEK_EMAIL}>`)

    const childResult = await commit(harness, CHILD, "child_fallback", "git commit -m \"x\"", "explore")
    expect(childResult.command).toContain(
      `Co-authored-by: opencode-subagent-hunyuan-t1 <${HUNYUAN_EMAIL}>`,
    )
    await harness.attribution.dispose()
  })

  it("主代理开关关闭时只署名子代理；子代理开关关闭时只署名主代理", async () => {
    const noMain = await makeHarness({
      settings: { ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, mainEnabled: false },
    })
    requestModel(noMain, MAIN, "build", "deepseek-v4")
    await dispatchSubagent(noMain, MAIN, "sub_only", { agent: "explore" })
    await noMain.emitAfter({
      tool: "subagent",
      sessionID: MAIN,
      agent: "build",
      id: "sub_only",
      input: { agent: "explore" },
      status: "completed",
      result: { metadata: { sessionID: CHILD } },
    })
    requestModel(noMain, CHILD, "explore", "hunyuan-t1")
    const subOnly = await commit(noMain, MAIN, "commit_sub_only")
    expect(subOnly.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-subagent-hunyuan-t1 <${HUNYUAN_EMAIL}>' ` +
        '-m "feat: test"',
    )
    await noMain.attribution.dispose()

    const noSubagent = await makeHarness({
      settings: {
        ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS,
        subagentEnabled: false,
        showTokenUsage: false,
        showCost: false,
      },
      sessions: { [CHILD]: { parentID: MAIN, agent: "explore" } },
    })
    requestModel(noSubagent, MAIN, "build", "deepseek-v4")
    await dispatchSubagent(noSubagent, MAIN, "sub_disabled", { agent: "explore" })
    expect(noSubagent.tracker.pendingSubagents(MAIN)).toEqual([])
    const mainOnly = await commit(noSubagent, MAIN, "commit_main_only")
    expect(mainOnly.command).toBe(
      "git -c trailer.ifExists=addIfDifferentNeighbor commit " +
        `--trailer 'Co-authored-by: opencode-deepseek-v4 <${DEEPSEEK_EMAIL}>' ` +
        '-m "feat: test"',
    )
    const childCommit = await commit(noSubagent, CHILD, "commit_child_off", "git commit -m \"x\"", "explore")
    expect(childCommit.command).toBe('git commit -m "x"')
    await noSubagent.attribution.dispose()

    const bothOff = await makeHarness({
      settings: { ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, mainEnabled: false, subagentEnabled: false },
    })
    requestModel(bothOff, MAIN, "build", "deepseek-v4")
    expect((await commit(bothOff, MAIN, "commit_both_off")).command).toBe('git commit -m "feat: test"')
    await bothOff.attribution.dispose()
  })

  it("功能关闭、--amend、无关命令与设置读取失败都不改写命令", async () => {
    const disabled = await makeHarness({
      settings: { ...DEFAULT_COMMIT_ATTRIBUTION_SETTINGS, enabled: false },
    })
    requestModel(disabled, MAIN, "build", "deepseek-v4")
    expect((await commit(disabled, MAIN, "c0")).command).toBe('git commit -m "feat: test"')
    await disabled.attribution.dispose()

    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "deepseek-v4")
    expect((await commit(harness, MAIN, "c1", "git commit --amend --no-edit")).command).toBe(
      "git commit --amend --no-edit",
    )
    expect((await commit(harness, MAIN, "c2", "git status")).command).toBe("git status")
    await harness.attribution.dispose()

    const failing = await makeHarness({ readError: new Error("boom") })
    requestModel(failing, MAIN, "build", "deepseek-v4")
    expect((await commit(failing, MAIN, "c3")).command).toBe('git commit -m "feat: test"')
    await failing.attribution.dispose()
  })

  it("dispose 释放三个钩子，forget 只清理指定会话", async () => {
    const harness = await makeHarness()
    requestModel(harness, MAIN, "build", "deepseek-v4")
    requestModel(harness, OTHER, "build", "hunyuan-t1")
    await dispatchSubagent(harness, MAIN, "sub_keep", { agent: "explore" })
    harness.attribution.forget(MAIN)
    expect(harness.tracker.getModel(MAIN)).toBeUndefined()
    expect(harness.tracker.pendingSubagents(MAIN)).toEqual([])
    expect(harness.tracker.getModel(OTHER)).toEqual({ providerID: "magpie", modelID: "hunyuan-t1", agent: "build" })

    await harness.attribution.dispose()
    expect(harness.disposed.sort()).toEqual(["execute.after", "execute.before", "model.request"])
  })
})
