import { describe, expect, it } from "vitest"

import { AttributionTracker, parseModelOverride } from "../src/commit-attribution/tracker.ts"

describe("AttributionTracker", () => {
  it("按会话记录模型并支持切换，不丢已有 agent", () => {
    const tracker = new AttributionTracker()
    tracker.recordModel("ses_a", { providerID: "p1", modelID: "deepseek-v4", agent: "build" })
    expect(tracker.getModel("ses_a")).toEqual({ providerID: "p1", modelID: "deepseek-v4", agent: "build" })

    tracker.recordModel("ses_a", { providerID: "p1", modelID: "hunyuan-t1" })
    expect(tracker.getModel("ses_a")).toEqual({ providerID: "p1", modelID: "hunyuan-t1", agent: "build" })
    expect(tracker.getModel("ses_missing")).toBeUndefined()
  })

  it("忽略空 modelID 的模型记录", () => {
    const tracker = new AttributionTracker()
    tracker.recordModel("ses_a", { providerID: "p", modelID: "   " })
    expect(tracker.getModel("ses_a")).toBeUndefined()
  })

  it("按派发顺序记录子代理，绑定子会话并只移除指定项", () => {
    const tracker = new AttributionTracker()
    const first = tracker.recordSubagent("ses_parent", { agent: "explore" })
    const second = tracker.recordSubagent("ses_parent", {
      agent: "general",
      childSessionID: "ses_child_2",
      modelOverride: "fake/hunyuan-t1",
    })
    expect(first).not.toBe(second)
    expect(tracker.pendingSubagents("ses_parent")).toEqual([
      { id: first, agent: "explore" },
      { id: second, agent: "general", childSessionID: "ses_child_2", modelOverride: "fake/hunyuan-t1" },
    ])

    tracker.attachSubagentSession("ses_parent", first, "ses_child_1")
    expect(tracker.pendingSubagents("ses_parent")[0]).toEqual({
      id: first,
      agent: "explore",
      childSessionID: "ses_child_1",
    })

    tracker.removeSubagents("ses_parent", [first])
    expect(tracker.pendingSubagents("ses_parent")).toEqual([
      { id: second, agent: "general", childSessionID: "ses_child_2", modelOverride: "fake/hunyuan-t1" },
    ])

    tracker.removeSubagents("ses_parent", [999])
    tracker.attachSubagentSession("ses_parent", 999, "nope")
    expect(tracker.pendingSubagents("ses_parent")).toHaveLength(1)
  })

  it("跨会话完全隔离：不同父会话与子会话的记录互不串线", () => {
    const tracker = new AttributionTracker()
    tracker.recordModel("ses_a", { providerID: "p", modelID: "deepseek-v4", agent: "build" })
    tracker.recordModel("ses_b", { providerID: "p", modelID: "hunyuan-t1", agent: "build" })
    tracker.recordModel("ses_a_child", { providerID: "p", modelID: "seedance-1", agent: "general" })
    tracker.recordModel("ses_b_child", { providerID: "p", modelID: "claude-opus", agent: "explore" })

    const aDispatch = tracker.recordSubagent("ses_a", { agent: "general" })
    const bDispatch = tracker.recordSubagent("ses_b", { agent: "explore" })
    tracker.attachSubagentSession("ses_a", aDispatch, "ses_a_child")
    tracker.attachSubagentSession("ses_b", bDispatch, "ses_b_child")

    // 子会话自己也派发孙代理，不能混进父会话的待署名列表。
    tracker.recordSubagent("ses_a_child", { agent: "explore" })

    expect(tracker.pendingSubagents("ses_a")).toEqual([
      { id: aDispatch, agent: "general", childSessionID: "ses_a_child" },
    ])
    expect(tracker.pendingSubagents("ses_b")).toEqual([
      { id: bDispatch, agent: "explore", childSessionID: "ses_b_child" },
    ])
    expect(tracker.pendingSubagents("ses_a_child")).toHaveLength(1)
    expect(tracker.pendingSubagents("ses_unknown")).toEqual([])

    tracker.removeSubagents("ses_a", [aDispatch])
    expect(tracker.pendingSubagents("ses_a")).toEqual([])
    expect(tracker.pendingSubagents("ses_b")).toHaveLength(1)

    tracker.forget("ses_a")
    expect(tracker.getModel("ses_a")).toBeUndefined()
    expect(tracker.pendingSubagents("ses_a")).toEqual([])
    expect(tracker.getModel("ses_b")).toEqual({ providerID: "p", modelID: "hunyuan-t1", agent: "build" })
    expect(tracker.pendingSubagents("ses_b")).toHaveLength(1)
    expect(tracker.getModel("ses_a_child")).toEqual({ providerID: "p", modelID: "seedance-1", agent: "general" })
  })

  it("移除后保留其余项且空列表自动清理", () => {
    const tracker = new AttributionTracker()
    const id = tracker.recordSubagent("ses_a", { agent: "explore" })
    tracker.removeSubagents("ses_a", [id])
    expect(tracker.pendingSubagents("ses_a")).toEqual([])
    tracker.removeSubagents("ses_a", [12345])
    expect(tracker.pendingSubagents("ses_a")).toEqual([])
  })
})

describe("parseModelOverride", () => {
  it("解析 provider/model 并忽略 variant 后缀", () => {
    expect(parseModelOverride("fake/hunyuan-t1#high")).toEqual({ providerID: "fake", modelID: "hunyuan-t1" })
    expect(parseModelOverride("magpie/workbuddy-ai/deepseek-v4.1-flash")).toEqual({
      providerID: "magpie",
      modelID: "workbuddy-ai/deepseek-v4.1-flash",
    })
    expect(parseModelOverride("deepseek-v4")).toEqual({ providerID: "", modelID: "deepseek-v4" })
  })

  it("空值或空白返回 undefined", () => {
    expect(parseModelOverride("   ")).toBeUndefined()
    expect(parseModelOverride("#high")).toBeUndefined()
  })
})
