import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, For } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import type { PanelData } from "../src/shared/rpc.ts"
import { Sidebar, type SidebarSection } from "../src/tui/main.tsx"
import { shouldFetchSubagentDetail } from "../src/tui/sidebar.tsx"

const SECTIONS: readonly SidebarSection[] = ["goal", "scheduling", "tools", "subagents"]

/** 侧栏测试用的固定面板数据。 */
const PANEL: PanelData = {
  goal: {
    objective: "ship it",
    status: "active",
    tokensUsed: 47_013_600,
    inputTokens: 46_900_000,
    outputTokens: 113_600,
    cachedTokens: 46_700_000,
    timeUsedSeconds: 10,
  },
  loops: [{ id: "loop1", mode: "fixed", prompt: "loop prompt" }],
  jobs: [
    { id: "job1", cron: "0 * * * *", prompt: "job prompt", recurring: true, expiresAt: Date.now() + 3 * 86_400_000 },
    { id: "job2", cron: "45 21 25 10 *", prompt: "one shot", recurring: false, nextRunAt: Date.now() + 60_000 },
  ],
  stats: {
    steps: 3,
    input: 1000,
    output: 20,
    cached: 500,
    hitRate: 33.33,
    subagents: 1,
    lastTool: "read",
    tools: [
      { name: "read", count: 2 },
      { name: "zero", count: 0 },
      { name: "very_long_tool_name", count: 1 },
    ],
  },
  subagents: [
    { id: "child1", title: "review", updatedAt: Date.now(), input: 1200, output: 20, cached: 500 },
  ],
}

/** 输入：面板数据；输出：只实现侧栏依赖的假上下文。 */
function fakeContext(panel: PanelData = PANEL): Context {
  return {
    client: {
      rpc: () => ({
        panelGet: () => Promise.resolve(panel),
        subagentGet: () =>
          Promise.resolve({ steps: 1, input: 1200, output: 20, cached: 500, hitRate: 41.67, tools: [{ name: "read", count: 2 }] }),
        events: { on: () => () => {} },
      }),
    },
    data: {
      listen: () => () => {},
    },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        feedback: {
          success: { base: "#00ff00" },
          warning: { base: "#ffff00" },
          error: { base: "#ff0000" },
          info: { base: "#00aaff" },
        },
      },
    },
  } as unknown as Context
}

/** 输入：语言 + 面板；输出：挂载好的侧栏。 */
async function mount(lang: "zh" | "en", panel: PanelData = PANEL) {
  const [settings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    lang,
    // 多数用例断言工具与子代理分区内容；默认关闭的行为由独立用例验证。
    sidebar: { ...DEFAULT_SETTINGS.sidebar, showTools: true, showSubagents: true },
    // goal 默认关闭（官方 /goal 已内置）；渲染用例显式开启，验证的是侧栏渲染本身。
    goal: { ...DEFAULT_SETTINGS.goal, enabled: true },
  })
  return testRender(
    () => (
      <box gap={1}>
        <For each={SECTIONS}>
          {(section) => (
            <Sidebar
              context={fakeContext(panel)}
              sessionID="ses_test"
              settings={settings}
              copy={() => resolveMessages(lang)}
              section={section}
            />
          )}
        </For>
      </box>
    ),
    { width: 80, height: 20 },
  )
}

/** 输入：app + 行内标记 + 片段文本；输出：该行里文本完全相同的 span；找不到返回 undefined。 */
function findSpanOnLine(app: Awaited<ReturnType<typeof mount>>, lineText: string, text: string) {
  for (const line of app.captureSpans().lines) {
    if (!line.spans.map((span) => span.text).join("").includes(lineText)) continue
    for (const span of line.spans) {
      if (span.text === text) return span
    }
  }
  return undefined
}

describe("sidebar panel", () => {

  test("子代理灯：运行=绿呼吸、失败=红常亮，标题两盏计数灯", async () => {
    const panel: PanelData = {
      ...PANEL,
      subagents: [
        { id: "run1", title: "running", updatedAt: Date.now(), input: 1, output: 1, cached: 0 },
        {
          id: "bad1",
          title: "broken",
          outcome: "failed",
          updatedAt: Date.now(),
          input: 1,
          output: 1,
          cached: 0,
        },
      ],
    }
    const app = await mount("en", panel)
    const frame = await app.waitForFrame((text) => text.includes("broken"))

    expect(frame).toContain("Subagents (● 1 ● 1)")

    // 失败的灯是主题 error 色常亮。
    expect(findSpanOnLine(app, "broken", "● ")?.fg.toInts()).toEqual([255, 0, 0, 255])

    // 运行中的灯是 success 绿被呼吸压暗：红/蓝通道为 0，绿色在 0 与 255 之间。
    const running = findSpanOnLine(app, "running", "● ")?.fg.toInts() ?? []
    expect(running[0]).toBe(0)
    expect(running[2]).toBe(0)
    expect(running[1] ?? 0).toBeGreaterThan(0)
    expect(running[1] ?? 255).toBeLessThan(255)

    await app.dispose()
  })

  test("完成的子代理单独一盏青灯，不出现空括号", async () => {
    const panel: PanelData = {
      ...PANEL,
      subagents: [
        {
          id: "done1",
          title: "finished",
          outcome: "succeeded",
          updatedAt: Date.now(),
          input: 1,
          output: 1,
          cached: 0,
        },
      ],
    }
    const app = await mount("en", panel)
    const frame = await app.waitForFrame((text) => text.includes("finished"))

    expect(frame).toContain("Subagents (● 1)")
    expect(frame).not.toContain("Subagents ()")
    // 完成的灯是主题 info 青。
    expect(findSpanOnLine(app, "finished", "● ")?.fg.toInts()).toEqual([0, 170, 255, 255])

    await app.dispose()
  })

  test("最近调用的工具计数用成功绿，其余保持 muted", async () => {
    const app = await mount("en")
    await app.waitForFrame((text) => text.includes("[read](2)"))

    // 主题里 success=#00ff00、muted=#888888；只验证计数片段，工具名不算。
    expect(findSpanOnLine(app, "[read](2)", "(2)")?.fg.toInts()).toEqual([0, 255, 0, 255])
    expect(findSpanOnLine(app, "[very_long_tool_name](1)", "(1)")?.fg.toInts()).toEqual([136, 136, 136, 255])

    await app.dispose()
  })


  test("showTools 默认关闭：不显式开启时工具分区不渲染", async () => {
    // DEFAULT_SETTINGS 中 showTools=false 且 showSubagents=false；验证默认均不渲染。
    const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, lang: "en" })
    const app = await testRender(
      () => (
        <box gap={1}>
          <For each={SECTIONS}>
            {(section) => (
              <Sidebar
                context={fakeContext(PANEL)}
                sessionID="ses_test"
                settings={settings}
                copy={() => resolveMessages("en")}
                section={section}
              />
            )}
          </For>
        </box>
      ),
      { width: 80, height: 20 },
    )
    try {
      // 默认设置下：Scheduled 正常渲染，Goal、Tools 和 Subagents 均默认关闭不渲染。
      const frame = await app.waitForFrame((text) => text.includes("Scheduled"))
      expect(frame).not.toContain("Goal")
      expect(frame).not.toContain("Tools (2)")
      expect(frame).not.toContain("[read](2)")
      expect(frame).not.toContain("Subagents")
    } finally {
      await app.dispose()
    }
  })

  test("子代理详情失败态允许重试拉取", () => {
    // 从未拉取与拉取失败（error）都应重新拉；加载中与已有详情不重复拉喵。
    expect(shouldFetchSubagentDetail(undefined)).toBe(true)
    expect(shouldFetchSubagentDetail("error")).toBe(true)
    expect(shouldFetchSubagentDetail("loading")).toBe(false)
    expect(
      shouldFetchSubagentDetail({ steps: 1, input: 0, output: 0, cached: 0, hitRate: 0, tools: [] }),
    ).toBe(false)
  })

  test("自动清理倒计时默认关闭，显式开启且自动清理启用时在侧栏显示", async () => {
    const emptySchedulePanel: PanelData = {
      ...PANEL,
      jobs: [],
      loops: [],
      sessionPruneNextAt: Date.now() + 90 * 60_000,
    }

    // 1. 默认 showInSidebar=false：即使 sessionCleanup.enabled=true 也不显示倒计时
    const [hiddenSettings] = createSignal<Settings>({
      ...DEFAULT_SETTINGS,
      lang: "en",
      sessionCleanup: { enabled: true, retentionDays: 30, showInSidebar: false },
    })
    const hiddenApp = await testRender(
      () => (
        <Sidebar
          context={fakeContext({ ...PANEL, sessionPruneNextAt: Date.now() + 90 * 60_000 })}
          sessionID="ses_test"
          settings={hiddenSettings}
          copy={() => resolveMessages("en")}
          section="scheduling"
        />
      ),
      { width: 80, height: 20 },
    )
    try {
      const frame = await hiddenApp.waitForFrame((text) => text.includes("Scheduled"))
      expect(frame).not.toContain("Auto-prune")
    } finally {
      await hiddenApp.dispose()
    }

    // 2. 开启 showInSidebar=true 且 sessionCleanup.enabled=true：即便无 cron/loop 也渲染倒计时
    const [shownSettings] = createSignal<Settings>({
      ...DEFAULT_SETTINGS,
      lang: "en",
      sessionCleanup: { enabled: true, retentionDays: 30, showInSidebar: true },
    })
    const shownApp = await testRender(
      () => (
        <Sidebar
          context={fakeContext(emptySchedulePanel)}
          sessionID="ses_test"
          settings={shownSettings}
          copy={() => resolveMessages("en")}
          section="scheduling"
        />
      ),
      { width: 80, height: 20 },
    )
    try {
      const frame = await shownApp.waitForFrame((text) => text.includes("Auto-prune"))
      expect(frame).toContain("Scheduled")
      expect(frame).toContain("Auto-prune")
      expect(frame).toContain("next")
    } finally {
      await shownApp.dispose()
    }

    // 3. sessionCleanup.enabled=false 时即使 showInSidebar=true 也不显示倒计时
    const [disabledSettings] = createSignal<Settings>({
      ...DEFAULT_SETTINGS,
      lang: "en",
      sessionCleanup: { enabled: false, retentionDays: 30, showInSidebar: true },
    })
    const disabledApp = await testRender(
      () => (
        <Sidebar
          context={fakeContext({ ...PANEL, sessionPruneNextAt: Date.now() + 90 * 60_000 })}
          sessionID="ses_test"
          settings={disabledSettings}
          copy={() => resolveMessages("en")}
          section="scheduling"
        />
      ),
      { width: 80, height: 20 },
    )
    try {
      const frame = await disabledApp.waitForFrame((text) => text.includes("Scheduled"))
      expect(frame).not.toContain("Auto-prune")
    } finally {
      await disabledApp.dispose()
    }
  })

})
