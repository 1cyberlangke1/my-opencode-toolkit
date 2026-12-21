import type { Plugin } from "@opencode/plugin"
import { afterEach, describe, expect, it, vi } from "vitest"

import { MemoryStore } from "./helpers.ts"
import { createSessionRoles } from "../src/shared/session-role.ts"
import { ownsSession } from "../src/shared/session.ts"
import { clearTimeFormatterCache, formatTime, formatTimeSafe, isValidTimezone, createTimePulse } from "../src/time/index.ts"

/** 状态挂在 globalThis 跨热重载共享；测试之间必须清掉，避免互相污染。 */
afterEach(() => {
  Reflect.deleteProperty(globalThis, Symbol.for("my-opencode-toolkit.time-state"))
})

/** 构造一个 step.ended 插件事件。 */
function stepEvent(sessionID: string) {
  return { type: "session.step.ended", data: { sessionID } }
}

/** 构造一个 step.failed 插件事件（time 不应响应它）。 */
function failedEvent(sessionID: string) {
  return { type: "session.step.failed", data: { sessionID } }
}

/** 假上下文：记录 synthetic 调用；session.get 返回 sessionDirectory 目录的会话（默认同 location）。 */
function fakeCtx(options?: { readonly directory?: string; readonly sessionDirectory?: string }) {
  const synthetic = vi.fn(() => Promise.resolve())
  const directory = options?.directory ?? "/work"
  const sessionDirectory = options?.sessionDirectory ?? directory
  const ctx = {
    location: { directory },
    storage: new MemoryStore(),
    session: {
      get: () => Promise.resolve({ location: { directory: sessionDirectory } }),
      synthetic,
    },
  } as unknown as Plugin.Context
  return { ctx, synthetic }
}

const roles = createSessionRoles({
  location: { directory: "/work" },
  storage: new MemoryStore(),
  session: {
    get: () => Promise.resolve({ location: { directory: "/work" } }),
  },
} as unknown as Plugin.Context)

const DEFAULT_TIME = {
  enabled: true,
  mode: "steps" as const,
  intervalSeconds: 300,
  intervalSteps: 3,
  format: "YYYY-MM-DD HH:mm:ss",
  timezone: "",
}

describe("formatTime", () => {
  it("按 token 渲染模板，其余字符原样保留", () => {
    // 固定时区：UTC 2026-03-05 07:08:09
    const at = new Date("2026-03-05T07:08:09Z")
    const text = formatTime(at, "YYYY-MM-DD HH:mm:ss", "UTC")
    expect(text).toBe("2026-03-05 07:08:09")
  })

  it("时区影响渲染结果", () => {
    const at = new Date("2026-03-05T23:30:00Z")
    expect(formatTime(at, "YYYY-MM-DD HH:mm:ss", "UTC")).toBe("2026-03-05 23:30:00")
    expect(formatTime(at, "YYYY-MM-DD HH:mm:ss", "Asia/Shanghai")).toBe("2026-03-06 07:30:00")
  })

  it("非法时区时 formatTimeSafe 回落宿主时区", () => {
    const at = new Date("2026-03-05T07:08:09Z")
    const text = formatTimeSafe(at, "YYYY", "Not/AZone")
    expect(text).toBe("2026")
  })
})

describe("isValidTimezone", () => {
  it("空串是合法的（宿主时区）", () => {
    expect(isValidTimezone("")).toBe(true)
  })
  it("合法 IANA 名通过，乱码拒绝", () => {
    expect(isValidTimezone("Asia/Shanghai")).toBe(true)
    expect(isValidTimezone("Not/AZone")).toBe(false)
  })
})

describe("Intl.DateTimeFormat 缓存", () => {
  it("同一时区只构造一次格式化器", () => {
    clearTimeFormatterCache()
    const spy = vi.spyOn(Intl, "DateTimeFormat")
    try {
      const at = new Date("2026-03-05T07:08:09Z")
      for (let index = 0; index < 10; index += 1) {
        expect(formatTime(at, "YYYY-MM-DD", "UTC")).toBe("2026-03-05")
      }
      expect(spy).toHaveBeenCalledTimes(1)

      formatTime(at, "YYYY-MM-DD", "Asia/Shanghai")
      expect(spy).toHaveBeenCalledTimes(2)
    } finally {
      spy.mockRestore()
      clearTimeFormatterCache()
    }
  })

  it("非法时区每次都会抛错且不缓存失败结果", () => {
    clearTimeFormatterCache()
    const at = new Date("2026-03-05T07:08:09Z")
    expect(() => formatTime(at, "YYYY", "Not/AZone")).toThrow(RangeError)
    expect(() => formatTime(at, "YYYY", "Not/AZone")).toThrow(RangeError)
    // 回落宿主时区仍可正常渲染。
    expect(formatTimeSafe(at, "YYYY", "Not/AZone")).toBe("2026")
  })
})

describe("createTimePulse", () => {
  it("step.ended 仅累加步数，轮次触发时才注入，且注入的那一轮本身不算", async () => {
    const { ctx, synthetic } = fakeCtx()
    const pulse = createTimePulse(ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    try {
      // 走 3 步：step.ended 绝不直接调用 synthetic（绝不打扰模型休眠）
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      expect(synthetic).not.toHaveBeenCalled()

      // 新交互触发（如主人发了新 prompt 或 tool.after 续跑）：满 3 步，触发注入！
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(1)
      const firstCall = synthetic.mock.calls[0] as unknown as [
        { sessionID: string; delivery: string; resume: boolean; metadata: Record<string, unknown> },
      ]
      expect(firstCall[0]).toMatchObject({
        sessionID: "s1",
        delivery: "steer",
        resume: false,
        metadata: { timePulse: true },
      })
      // 时间串带方括号外壳；注入文本末尾带换行，避免与下一条用户提问粘连。
      const firstPayload = firstCall[0] as unknown as { text: string; description: string }
      expect(firstPayload.description).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]$/)
      expect(firstPayload.text).toBe(`${firstPayload.description}\n`)

      // 规则：注入的那一轮本身不算步数！
      // 本轮执行完毕，step.ended 被消费并跳过计步
      await pulse.handle(stepEvent("s1"))
      // 此时立刻 trigger，步数依然是 0，绝不连续注入
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(1)

      // 重新走满 3 步正常业务交互
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      expect(synthetic).toHaveBeenCalledTimes(1)

      // 下一次触发，注入第二次时间！
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(2)
    } finally {
      pulse.dispose()
    }
  })

  it("非 step.ended 事件不计数", async () => {
    const { ctx, synthetic } = fakeCtx()
    const pulse = createTimePulse(ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    try {
      await pulse.handle(failedEvent("s1"))
      await pulse.handle({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      // 只有 2 步，未达到 3 步，不注入
      expect(synthetic).not.toHaveBeenCalled()
    } finally {
      pulse.dispose()
    }
  })

  it("功能关闭时不注入", async () => {
    const { ctx, synthetic } = fakeCtx()
    const pulse = createTimePulse(ctx, roles, () =>
      Promise.resolve({ ...DEFAULT_TIME, enabled: false }),
    )
    try {
      for (let i = 0; i < 5; i++) await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).not.toHaveBeenCalled()
    } finally {
      pulse.dispose()
    }
  })

  it("子代理会话不计数且不注入", async () => {
    const { ctx, synthetic } = fakeCtx()
    // 子代理角色：parentID 非空。
    const subagentRoles = createSessionRoles({
      location: { directory: "/work" },
      storage: new MemoryStore(),
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" }, parentID: "ses_parent" }),
      },
    } as unknown as Plugin.Context)
    const pulse = createTimePulse(ctx, subagentRoles, () => Promise.resolve(DEFAULT_TIME))
    try {
      for (let i = 0; i < 5; i++) await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).not.toHaveBeenCalled()
    } finally {
      pulse.dispose()
    }
  })

  it("异 location 会话拒绝计数与注入（宁少勿重）", async () => {
    // ctx.location 是 /work，但 session.get 返回 /other 的会话 → 不属于本实例。
    const { ctx, synthetic } = fakeCtx({ directory: "/work", sessionDirectory: "/other" })
    const pulse = createTimePulse(ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    try {
      for (let i = 0; i < 5; i++) await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).not.toHaveBeenCalled()
      expect(await ownsSession(ctx, "s1")).toBe(false)
    } finally {
      pulse.dispose()
    }
  })

  it("plan 会话照常注入（不跳过 plan agent）", async () => {
    const { ctx, synthetic } = fakeCtx()
    // agent=plan 但无 parentID → 非子代理，time 不区分 agent。
    const planRoles = createSessionRoles({
      location: { directory: "/work" },
      storage: new MemoryStore(),
      session: {
        get: () => Promise.resolve({ location: { directory: "/work" }, agent: "plan" }),
      },
    } as unknown as Plugin.Context)
    const pulse = createTimePulse(ctx, planRoles, () => Promise.resolve(DEFAULT_TIME))
    try {
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(1)
    } finally {
      pulse.dispose()
    }
  })

  it("synthetic 抛错时不残留 skipNextStep", async () => {
    const { ctx, synthetic } = fakeCtx()
    let shouldFail = true
    synthetic.mockImplementation(() => {
      if (shouldFail) return Promise.reject(new Error("boom"))
      return Promise.resolve()
    })
    const pulse = createTimePulse(ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    try {
      await pulse.handle(stepEvent("s_err"))
      await pulse.handle(stepEvent("s_err"))
      await pulse.handle(stepEvent("s_err"))
      await expect(pulse.trigger("s_err")).rejects.toThrow("boom")

      shouldFail = false
      // 之后的 3 步不应被残留的 skipNextStep 吞掉第一步
      await pulse.handle(stepEvent("s_err"))
      await pulse.handle(stepEvent("s_err"))
      await pulse.handle(stepEvent("s_err"))
      await pulse.trigger("s_err")
      expect(synthetic).toHaveBeenCalledTimes(2)
    } finally {
      pulse.dispose()
    }
  })

  it("单实例 dispose 不清空共享注册表中其他实例的步数计数", async () => {
    const a = fakeCtx({ directory: "/work" })
    const b = fakeCtx({ directory: "/work" })
    const pulseA = createTimePulse(a.ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    const pulseB = createTimePulse(b.ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    try {
      await pulseB.handle(stepEvent("s_shared"))
      await pulseB.handle(stepEvent("s_shared"))
      await pulseB.handle(stepEvent("s_shared"))
      pulseA.dispose()

      await pulseB.trigger("s_shared")
      expect(b.synthetic).toHaveBeenCalledTimes(1)
    } finally {
      pulseB.dispose()
    }
  })

  it("forget 清掉会话计数；dispose 只清步数游标，保留间隔基线", async () => {
    const { ctx, synthetic } = fakeCtx()
    const pulse = createTimePulse(ctx, roles, () => Promise.resolve(DEFAULT_TIME))
    try {
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      pulse.forget("s1")
      await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).not.toHaveBeenCalled()
      // 再走 2 步满 3 步才注入，说明之前的 2 步确实被 forget 清除
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(1)
    } finally {
      pulse.dispose()
    }
    await pulse.handle(stepEvent("s1"))
    await pulse.trigger("s1")
    expect(synthetic).toHaveBeenCalledTimes(1)
  })

  it("interval 模式：按真实流逝时间触发，未达间隔不注入，达标时注入", async () => {
    let now = 1_000_000
    const { ctx, synthetic } = fakeCtx()
    const pulse = createTimePulse(
      ctx,
      roles,
      () =>
        Promise.resolve({
          enabled: true,
          mode: "interval",
          intervalSeconds: 300, // 5 分钟
          intervalSteps: 3,
          format: "YYYY-MM-DD HH:mm:ss",
          timezone: "",
        }),
      () => now,
    )
    try {
      // 首次 trigger：首次见该会话，注入当前时间并设立基线
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(1)

      // 经过 100 秒（不足 300 秒），无论调多少次 trigger 或走多少步，都不重复注入
      now += 100_000
      await pulse.handle(stepEvent("s1"))
      await pulse.handle(stepEvent("s1"))
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(1)

      // 经过 200 秒（累计 300 秒，正好达标 5 分钟），新 trigger 注入第二条
      now += 200_000
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(2)

      // 注入后立刻再 trigger（间隔未达标），不注入
      now += 10_000
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(2)

      // 跨度 301 秒后，又到达下一轮，注入第三条
      now += 301_000
      await pulse.trigger("s1")
      expect(synthetic).toHaveBeenCalledTimes(3)
    } finally {
      pulse.dispose()
    }
  })

  it("热重载后新实例保留上次注入时间，不会立刻重复注入", async () => {
    let now = 1_000_000
    const readInterval = () =>
      Promise.resolve({
        enabled: true,
        mode: "interval" as const,
        intervalSeconds: 300,
        intervalSteps: 3,
        format: "YYYY-MM-DD HH:mm:ss",
        timezone: "",
      })
    const first = fakeCtx()
    const pulse1 = createTimePulse(first.ctx, roles, readInterval, () => now)
    await pulse1.trigger("s1")
    expect(first.synthetic).toHaveBeenCalledTimes(1)

    // 模拟热重载：旧实例 dispose，随后重建新实例（共享 globalThis 状态）。
    pulse1.dispose()
    now += 10_000
    const second = fakeCtx()
    const pulse2 = createTimePulse(second.ctx, roles, readInterval, () => now)
    try {
      await pulse2.trigger("s1")
      // 只过 10 秒，未达 300 秒；因为基线跨重载保留，不应注入。
      expect(second.synthetic).not.toHaveBeenCalled()
      now += 300_000
      await pulse2.trigger("s1")
      expect(second.synthetic).toHaveBeenCalledTimes(1)
    } finally {
      pulse2.dispose()
    }
  })
})
