import { describe, expect, it } from "vitest"
import type { Plugin } from "@opencode/plugin"

import { createTraceRecorder } from "../src/trace/index.ts"

function mockCtx(args: {
  readonly sessionTitle?: string
  readonly messages: readonly Record<string, unknown>[]
}): Plugin.Context {
  return {
    session: {
      get: () => Promise.resolve({ id: "ses_1", title: args.sessionTitle ?? "Demo" }),
      context: () => Promise.resolve(args.messages),
    },
  } as unknown as Plugin.Context
}

describe("createTraceRecorder", () => {
  it("记录 context hook 中的 system 与 tools，并从 session.context 组装完整轨迹", async () => {
    let now = 1_700_000_000_000
    const recorder = createTraceRecorder(() => now)

    recorder.recordContext({
      sessionID: "ses_1",
      agent: "build",
      model: { providerID: "deepseek", id: "deepseek-reasoner" },
      system: ["System rule A", { text: "System rule B" }],
      tools: {
        read: { description: "Read workspace file" },
        bash: { description: "Run shell command" },
      },
    })

    const ctx = mockCtx({
      sessionTitle: "Ping",
      messages: [
        {
          id: "m1",
          type: "user",
          time: { created: 1_700_000_001_000 },
          text: "ping",
        },
        {
          id: "m2",
          type: "synthetic",
          time: { created: 1_700_000_001_100 },
          text: "<system-reminder>Rules</system-reminder>",
        },
        {
          id: "m3",
          type: "assistant",
          model: { providerID: "deepseek", id: "deepseek-reasoner" },
          finish: "tool-calls",
          tokens: { input: 300, output: 120, reasoning: 40, cache: { read: 100, write: 0 } },
          cost: 0.002,
          time: { created: 1_700_000_002_000, completed: 1_700_000_006_000 },
          content: [
            { type: "reasoning", text: "Need to check file", time: { created: 1_700_000_002_000, completed: 1_700_000_003_200 } },
            { type: "text", text: "pong" },
            {
              id: "call_1",
              type: "tool",
              name: "read",
              state: {
                status: "completed",
                input: { filePath: "README.md" },
                content: [{ type: "text", text: "# Hello" }],
                time: { created: 1_700_000_006_000, completed: 1_700_000_006_250 },
              },
            },
            {
              id: "call_2",
              type: "tool",
              name: "subagent",
              state: {
                status: "error",
                input: { description: "inspect" },
                error: { message: "timeout" },
                time: { created: 1_700_000_006_300, completed: 1_700_000_008_300 },
              },
            },
          ],
        },
        {
          id: "m4",
          type: "compaction",
          status: "completed",
          reason: "auto",
          time: { created: 1_700_000_009_000 },
          summary: "Compacted session summary body",
        },
        {
          id: "m5",
          type: "idle",
          time: { created: 1_700_000_009_100 },
        },
      ],
    })

    const trace = await recorder.buildTrace(ctx, "ses_1")
    expect(trace.sessionID).toBe("ses_1")
    expect(trace.title).toBe("Ping")
    expect(trace.model).toBe("deepseek/deepseek-reasoner")
    expect(trace.totalTurns).toBe(1)
    expect(trace.tools.map((t) => t.name)).toEqual(["bash", "read"])

    // 0: system, 1: user, 2: context(synthetic), 3: assistant, 4: tool(read), 5: subtool(subagent), 6: compaction
    expect(trace.entries.map((e) => e.kind)).toEqual([
      "system",
      "user",
      "context",
      "assistant",
      "tool",
      "subtool",
      "compaction",
    ])
    expect(trace.entries[0]?.rawContent).toContain("System rule A")
    expect(trace.entries[0]?.rawContent).toContain("System rule B")

    const asst = trace.entries[3]
    expect(asst?.requestNumber).toBe(1)
    expect(asst?.durationMs).toBe(4000)
    expect(asst?.reasoningMs).toBe(1200)
    expect(asst?.tokens?.total).toBe(560)

    const tool = trace.entries[4]
    expect(tool?.parentIndex).toBe(3)
    expect(tool?.durationMs).toBe(250)
    expect(tool?.outputRaw).toBe("# Hello")

    const sub = trace.entries[5]
    expect(sub?.kind).toBe("subtool")
    expect(sub?.isError).toBe(true)
    expect(sub?.outputRaw).toBe("timeout")

    const compaction = trace.entries[6]
    expect(compaction?.kind).toBe("compaction")
    expect(compaction?.lane).toBe(0)
    expect(compaction?.rawContent).toBe("Compacted session summary body")

    // forget + dispose clean up cached snapshot
    now += 1000
    recorder.forget("ses_1")
    const afterForget = await recorder.buildTrace(ctx, "ses_1")
    expect(afterForget.tools).toEqual([])
    recorder.dispose()
  })

  it("支持仅包含 compaction 摘要与未知上下文类型的真实压缩后会话", async () => {
    const recorder = createTraceRecorder()
    const ctx = mockCtx({
      sessionTitle: "Compacted Session",
      messages: [
        {
          id: "c1",
          type: "compaction",
          status: "completed",
          reason: "manual",
          summary: "§HANDOFF\nCompressed history",
          time: { created: 1_700_000_000_000 },
        },
        {
          id: "s1",
          type: "model-switched",
          time: { created: 1_700_000_000_100 },
        },
        {
          id: "u_syn",
          type: "user",
          synthetic: true,
          text: "<system-reminder>Injected context</system-reminder>",
          time: { created: 1_700_000_000_200 },
        },
        {
          id: "custom1",
          type: "custom-attachment",
          text: "Attachment payload",
          time: { created: 1_700_000_000_300 },
        },
      ],
    })

    const trace = await recorder.buildTrace(ctx, "ses_compacted")
    expect(trace.entries.map((e) => e.kind)).toEqual(["compaction", "context", "context"])
    expect(trace.entries[0]?.lane).toBe(0)
    expect(trace.entries[0]?.rawContent).toContain("§HANDOFF")
    expect(trace.entries[2]?.rawContent).toContain("Attachment payload")
  })
})
