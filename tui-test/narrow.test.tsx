import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createSignal, For } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import type { PanelData } from "../src/shared/rpc.ts"
import { ContextStats, Sidebar, type SidebarSection } from "../src/tui/main.tsx"
import { visualWidth } from "../src/tui/format.ts"
import { MAX_VISIBLE_SCHEDULES, MAX_VISIBLE_SUBAGENTS, MAX_VISIBLE_TOOLS, capList, moreLabel } from "../src/tui/layout.ts"

const SECTIONS: readonly SidebarSection[] = ["goal", "scheduling", "tools", "subagents"]

/** 窄屏与 CJK 用例的固定面板：目标、工具、子代理标题都带中文长文本。 */
const NARROW_PANEL: PanelData = {
  goal: {
    objective: "完成侧栏窄屏与中文标签渲染验证工作并发布版本",
    status: "active",
    tokensUsed: 47_013_600,
    inputTokens: 46_900_000,
    outputTokens: 113_600,
    cachedTokens: 46_700_000,
    timeUsedSeconds: 10,
    updatedAt: Math.floor(Date.now() / 1000),
  },
  loops: [{ id: "loop1", mode: "fixed", prompt: "循环提示词很长很长需要截断处理" }],
  jobs: [{ id: "job1", cron: "0 * * * *", prompt: "定时任务提示词", recurring: true }],
  stats: {
    steps: 3,
    input: 63_100_000,
    output: 64_100,
    cached: 62_400_000,
    hitRate: 98.91,
    subagents: 1,
    lastTool: "read",
    tools: [{ name: "read", count: 2 }],
  },
  subagents: [
    { id: "child1", title: "代码审查子代理任务标题很长很长", updatedAt: Date.now(), input: 1200, output: 20, cached: 500 },
  ],
}

/** 输入：面板数据；输出：只实现侧栏/底栏依赖的假上下文（主题给齐 text 语义色）。 */
function fakeContext(panel: PanelData): Context {
  return {
    client: {
      rpc: () => ({
        panelGet: () => Promise.resolve(panel),
        subagentGet: () =>
          Promise.resolve({ steps: 1, input: 1200, output: 20, cached: 500, hitRate: 41.67, tools: [{ name: "read", count: 2 }] }),
        events: { on: () => () => {} },
      }),
    },
    data: { listen: () => () => {} },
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

/** 输入：语言 + 面板 + 宽高；输出：挂载好的四分区侧栏。 */
async function mountSidebar(lang: "zh" | "en", panel: PanelData, width: number, height: number) {
  const [settings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    lang,
    sidebar: { ...DEFAULT_SETTINGS.sidebar, showTools: true, showSubagents: true },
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
    { width, height },
  )
}

/** 输入：上下文统计设置；输出：挂载好的底栏统计行。 */
async function mountStats(width: number) {
  const [settings] = createSignal<Settings>({ ...DEFAULT_SETTINGS, lang: "zh" })
  return testRender(
    () => (
      <ContextStats
        context={fakeContext(NARROW_PANEL)}
        sessionID="ses_test"
        settings={settings}
        copy={() => resolveMessages("zh")}
      />
    ),
    { width, height: 4 },
  )
}

/** 输入：app + 行内标记 + 片段文本；输出：该行里文本完全相同的 span。 */
function findSpanOnLine(
  app: Awaited<ReturnType<typeof mountSidebar>>,
  lineText: string,
  text: string,
) {
  for (const line of app.captureSpans().lines) {
    if (!line.spans.map((span) => span.text).join("").includes(lineText)) continue
    for (const span of line.spans) {
      // 箭头 span 可能带尾随空格（"▼ "），按去空格后比对。
      if (span.text.trim() === text) return span
    }
  }
  return undefined
}

/** 输入：帧文本 + 列宽；输出：是否每行可视宽度都不超宽（行尾空格不计）。 */
function fitsWidth(frame: string, width: number): boolean {
  return frame.split("\n").every((line) => visualWidth(line.trimEnd()) <= width)
}

describe("layout caps", () => {
  test("capList 截断并报告隐藏数，moreLabel 只在有隐藏时出文本", () => {
    const capped = capList([1, 2, 3, 4, 5], 2)
    expect(capped.visible).toEqual([1, 2])
    expect(capped.hidden).toBe(3)
    expect(moreLabel(capped.hidden)).toBe("+3 more")
    expect(moreLabel(0)).toBe("")
    expect(capList([1], 24).hidden).toBe(0)
    expect(capList([1, 2], -1).visible).toEqual([])
    expect(MAX_VISIBLE_TOOLS).toBeGreaterThan(0)
    expect(MAX_VISIBLE_SUBAGENTS).toBeGreaterThan(0)
    expect(MAX_VISIBLE_SCHEDULES).toBeGreaterThan(0)
  })
})

describe("narrow width + CJK", () => {
  test("30 列：中文侧栏不超宽、数字与工具计数完整、关键控件可见", async () => {
    const app = await mountSidebar("zh", NARROW_PANEL, 30, 30)
    const frame = await app.waitForFrame((text) => text.includes("目标"))

    expect(frame).toContain("目标")
    expect(frame).toContain("完成侧栏")
    expect(frame).toContain("子代理")
    expect(frame).toContain("代码审查")
    // 数字与计数不被换行切断或裁掉。
    expect(frame).toContain("46.9M")
    expect(frame).toContain("[read](2)")
    expect(frame).toContain("定时任务")
    expect(fitsWidth(frame, 30)).toBe(true)

    await app.dispose()
  })

  test("50 列：中文侧栏不超宽且工具行完整", async () => {
    const app = await mountSidebar("zh", NARROW_PANEL, 50, 30)
    const frame = await app.waitForFrame((text) => text.includes("子代理"))

    expect(frame).toContain("目标")
    expect(frame).toContain("[read](2)")
    expect(frame).toContain("46.9M")
    expect(fitsWidth(frame, 50)).toBe(true)

    await app.dispose()
  })

  test("30 列底栏统计按词换行：数字完整不被裁", async () => {
    const app = await mountStats(30)
    const frame = await app.waitForFrame((text) => text.includes("98.91%"))

    expect(frame).toContain("63.1M")
    expect(frame).toContain("64.1K")
    expect(frame).toContain("62.4M")
    expect(frame).toContain("98.91%")
    expect(fitsWidth(frame, 30)).toBe(true)

    await app.dispose()
  })

  test("50 列底栏统计单行完整呈现", async () => {
    const app = await mountStats(50)
    const frame = await app.waitForFrame((text) => text.includes("98.91%"))

    expect(frame).toContain("↑ 63.1M")
    expect(frame).toContain("↓ 64.1K")
    expect(frame).toContain("♻  62.4M")
    expect(frame).toContain("🎯 98.91%")
    expect(fitsWidth(frame, 50)).toBe(true)

    await app.dispose()
  })
})

describe("list caps rendering", () => {
  test("工具/子代理/调度超量时只渲染上限并显示 +N more", async () => {
    const panel: PanelData = {
      goal: null,
      jobs: Array.from({ length: 20 }, (_, i) => ({
        id: `job${i}`,
        cron: "0 * * * *",
        prompt: `jobprompt${i}`,
        recurring: true,
      })),
      loops: Array.from({ length: 9 }, (_, i) => ({
        id: `loop${i}`,
        mode: "fixed" as const,
        prompt: `loopprompt${i}`,
      })),
      stats: {
        steps: 40,
        input: 1000,
        output: 20,
        cached: 500,
        hitRate: 33.33,
        subagents: 15,
        lastTool: null,
        tools: Array.from({ length: 40 }, (_, i) => ({ name: `tool${i}`, count: i + 1 })),
      },
      subagents: Array.from({ length: 15 }, (_, i) => ({
        id: `child${i}`,
        title: `child${i}`,
        updatedAt: Date.now(),
        input: 1,
        output: 1,
        cached: 0,
      })),
    }
    const app = await mountSidebar("en", panel, 80, 60)
    const frame = await app.waitForFrame((text) => text.includes("+16 more"))

    // 标题仍显示总数，超出部分用 +N more 收尾。
    expect(frame).toContain("Tools (40)")
    expect(frame).toContain("[tool0](1)")
    expect(frame).not.toContain("[tool39]")
    expect(frame).toContain("+16 more")
    expect(frame).toContain("child0")
    expect(frame).not.toContain("child14")
    expect(frame).toContain("+7 more")
    expect(frame).toContain("jobprompt0")
    expect(frame).not.toContain("jobprompt19")
    expect(frame).toContain("+14 more")
    expect(frame).not.toContain("loopprompt8")
    expect(frame).toContain("+3 more")

    await app.dispose()
  })
})

describe("hover state", () => {
  test("悬停分区标题时箭头由 muted 提亮为主题 base", async () => {
    const app = await mountSidebar("en", NARROW_PANEL, 80, 20)
    await app.waitForFrame((text) => text.includes("Goal"))

    // 默认：展开箭头是 muted (#888888)。
    expect(findSpanOnLine(app, "Goal", "▼")?.fg.toInts()).toEqual([136, 136, 136, 255])

    // 目标分区标题在第一行；移动鼠标悬停后箭头应变为 base (#ffffff)。
    await app.mockMouse.moveTo(2, 0)
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await app.waitForFrame((text) => text.includes("Goal"))
      if (findSpanOnLine(app, "Goal", "▼")?.fg.toInts().join() === "255,255,255,255") break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(findSpanOnLine(app, "Goal", "▼")?.fg.toInts()).toEqual([255, 255, 255, 255])

    await app.dispose()
  })
})
