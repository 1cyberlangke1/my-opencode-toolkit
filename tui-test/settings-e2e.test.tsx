import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import type { HeaderUpdateBadge } from "../src/tui/settings/kit-types.ts"
import { buildSettingsTabs } from "../src/tui/settings/tabs.ts"
import { displayWidth, fitSingleLine, SettingsPanel } from "../src/tui/settings/ui-kit.tsx"

type LayerSpec = {
  readonly enabled?: boolean
  readonly priority?: number
  readonly commands?: readonly { readonly bind?: string; readonly run: () => void }[]
}

type Captured = {
  readonly layers: (() => LayerSpec)[]
  clears: number
  addRuleCalls: number
  editRuleCalls: number
  restoreCalls: number
  addProviderCalls: number
  badgeCalls: number
}

function fakeContext(captured: Captured, width = 88, height = 28): Context {
  return {
    renderer: { width, height },
    theme: {
      text: {
        base: "#ffffff",
        muted: "#888888",
        formfield: { base: "#ffffff" },
        feedback: {
          warning: { base: "#ffcc00" },
          error: { base: "#ff0000" },
          success: { base: "#00cc66" },
          info: { base: "#3399ff" },
        },
      },
      background: {
        base: "#111111",
        raised: { high: "#222222" },
      },
    },
    keymap: {
      layer: (factory: () => LayerSpec) => {
        captured.layers.push(factory)
        return () => {}
      },
    },
    ui: {
      dialog: {
        clear: () => {
          captured.clears += 1
        },
      },
    },
  } as unknown as Context
}

function press(captured: Captured, bind: string): boolean {
  const active = captured.layers
    .map((factory) => factory())
    .filter((layer) => layer.enabled !== false)
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
  for (const layer of active) {
    const cmd = layer.commands?.find((item) => item.bind === bind)
    if (cmd !== undefined) {
      cmd.run()
      return true
    }
  }
  return false
}

function cellColumn(line: string, index: number): number {
  let width = 0
  for (const char of Array.from(line.slice(0, index))) {
    width += displayWidth(char)
  }
  return width
}

function findPosition(frame: string, needle: string): { readonly col: number; readonly row: number } {
  const lines = frame.split("\n")
  for (let row = 0; row < lines.length; row += 1) {
    const line = lines[row] ?? ""
    const idx = line.indexOf(needle)
    if (idx >= 0) {
      return { col: cellColumn(line, idx), row }
    }
  }
  throw new Error(`Needle not found in frame: ${needle}\n${frame}`)
}

function spanFg(
  app: Awaited<ReturnType<typeof testRender>>,
  needle: string,
): readonly number[] | undefined {
  const captured = app.captureSpans()
  for (const line of captured.lines) {
    for (const span of line.spans) {
      if (span.text.includes(needle)) {
        return [span.fg.r, span.fg.g, span.fg.b].map((value) => Math.round(value * 255))
      }
    }
  }
  return undefined
}

async function waitForFg(
  app: Awaited<ReturnType<typeof testRender>>,
  needle: string,
  expected: readonly [number, number, number],
): Promise<readonly number[] | undefined> {
  const target = expected.join(",")
  for (let attempt = 0; attempt < 25; attempt += 1) {
    await Bun.sleep(15)
    const got = spanFg(app, needle)
    if (got !== undefined && got.join(",") === target) return got
  }
  return spanFg(app, needle)
}

async function mountToolkitSettings(options?: {
  readonly width?: number
  readonly height?: number
  readonly lang?: Settings["lang"]
  readonly initialTabId?: string
}) {
  const width = options?.width ?? 88
  const height = options?.height ?? 28
  const captured: Captured = {
    layers: [],
    clears: 0,
    addRuleCalls: 0,
    editRuleCalls: 0,
    restoreCalls: 0,
    addProviderCalls: 0,
    badgeCalls: 0,
  }
  const context = fakeContext(captured, width, height)
  const [settings, setSettings] = createSignal<Settings>({
    ...DEFAULT_SETTINGS,
    lang: options?.lang ?? "zh",
    commitAttribution: {
      ...DEFAULT_SETTINGS.commitAttribution,
      rules: DEFAULT_SETTINGS.commitAttribution.rules.map((r) => ({
        keywords: [...r.keywords],
        email: r.email,
      })),
    },
  })
  const update = (next: Settings): Promise<void> => {
    setSettings(next)
    return Promise.resolve()
  }
  const copy = createMemo(() => resolveMessages(settings().lang))
  const tabs = createMemo(() =>
    buildSettingsTabs({
      settings: settings(),
      copy: copy(),
      providers: [],
      update,
      onOpenEditorNow: () => {},
      onAddRule: () => {
        captured.addRuleCalls += 1
      },
      onEditRule: () => {
        captured.editRuleCalls += 1
      },
      onRestoreAttribution: () => {
        captured.restoreCalls += 1
      },
      onAddProvider: () => {
        captured.addProviderCalls += 1
      },
      onEditProvider: () => {},
    }),
  )
  const updateBadge = createMemo<HeaderUpdateBadge>(() => ({
    label: `v${PLUGIN_VERSION}`,
    tone: "muted",
    onTrigger: () => {
      captured.badgeCalls += 1
    },
  }))

  const app = await testRender(
    () => (
      <SettingsPanel
        context={context}
        title={copy().menu.title}
        tabs={tabs}
        updateBadge={updateBadge}
        uiCopy={() => ({
          footerHint: copy().menu.footerHint,
          footerHintEditing: copy().menu.footerHintEditing,
          footerHintPicker: copy().menu.footerHintPicker,
          searchPlaceholder: copy().menu.searchPlaceholder,
          invalidInput: copy().menu.invalidInput,
        })}
        {...(options?.initialTabId !== undefined ? { initialTabId: options.initialTabId } : {})}
      />
    ),
    { width, height },
  )
  app.renderer.start()
  return { app, captured, settings, copy }
}

describe("SettingsPanel 单窗设置中心 E2E", () => {
  test("fitSingleLine 正确截断超长邮箱且保留首尾关键信息", () => {
    const email = "370694233+opencode-chan[bot]@users.noreply.github.com"
    const fitted = fitSingleLine(email, 28)
    expect(displayWidth(fitted)).toBeLessThanOrEqual(28)
    expect(fitted).toContain("…")
    expect(fitted.startsWith("370694233+")).toBe(true)
    expect(fitted.endsWith("github.com")).toBe(true)
  })

  test("顶栏 esc 完整显示不截断，底栏提示随中英文语言切换", async () => {
    const { app, copy } = await mountToolkitSettings({ width: 88, height: 28, lang: "zh" })
    try {
      const zhFrame = await app.waitForFrame((text) => text.includes(copy().menu.footerHint))
      const header = zhFrame.split("\n")[0] ?? ""
      expect(header).toContain("my-opencode-toolkit")
      expect(header).toContain(`v${PLUGIN_VERSION}`)
      expect(header).toContain("esc")
      expect(zhFrame).toContain("↑↓ 移动")
      expect(zhFrame).toContain("Esc 关闭")
      expect(zhFrame).not.toContain("↑↓ move")
    } finally {
      app.renderer.destroy()
    }

    const en = await mountToolkitSettings({ width: 64, height: 24, lang: "en" })
    try {
      const enFrame = await en.app.waitForFrame((text) => text.includes("↑↓ move"))
      const header = enFrame.split("\n")[0] ?? ""
      expect(header).toContain(`v${PLUGIN_VERSION}`)
      expect(header).toContain("esc")
      expect(enFrame.replace(/\s+/g, " ")).toContain("Esc close")
    } finally {
      en.app.renderer.destroy()
    }
  })

  test("共同提交页超长邮箱单行截断，不挤换行、不把标签劈成两行", async () => {
    const { app } = await mountToolkitSettings({
      width: 84,
      height: 28,
      lang: "zh",
      initialTabId: "commitAttribution",
    })
    try {
      const frame = await app.waitForFrame(
        (text) => text.includes("默认邮箱") && text.includes("1. baichuan"),
      )
      const lines = frame.split("\n")
      const defaultEmailLine = lines.find((line) => line.includes("默认邮箱")) ?? ""
      expect(defaultEmailLine).toContain("默认邮箱")
      expect(defaultEmailLine).toContain("…")
      expect(frame).not.toContain("默认邮 ")

      const baichuanLine = lines.find((line) => line.includes("1. baichuan")) ?? ""
      expect(baichuanLine).toContain("1. baichuan")
      expect(baichuanLine).toContain("›")

      const claudeLine = lines.find((line) => line.includes("2. claude")) ?? ""
      expect(claudeLine).toContain("2. claude  ")
      expect(claudeLine).toContain("›")
    } finally {
      app.renderer.destroy()
    }
  })

  test("全量走查四大分页交互与防双触发（toggle / segment / stepper / select / reorder / 子弹窗）", async () => {
    const { app, captured, settings, copy } = await mountToolkitSettings({
      width: 90,
      height: 30,
      lang: "zh",
    })
    try {
      await app.waitForFrame((text) => text.includes(copy().menu.scheduling))

      // 1. 功能页：Space 切换定时任务开关并渲染为 [○]
      const beforeSched = settings().scheduling.enabled
      expect(press(captured, "space")).toBe(true)
      await app.waitFor(() => settings().scheduling.enabled === !beforeSched)
      const frameAfterSpace = await app.waitForFrame((text) =>
        text.split("\n").some((line) => line.includes(copy().menu.scheduling) && line.includes("[○]")),
      )

      // 鼠标点击定时任务行只触发一次切换（不会双触发回弹）
      const schedPos = findPosition(frameAfterSpace, copy().menu.scheduling)
      await app.mockMouse.click(schedPos.col + 2, schedPos.row)
      await app.waitFor(() => settings().scheduling.enabled === beforeSched)

      // 下移到触发模式（segment），按 → 切换 interval -> steps
      expect(press(captured, "down")).toBe(true) // 时间感知
      expect(press(captured, "down")).toBe(true) // 触发模式
      expect(settings().time.mode).toBe("interval")
      expect(press(captured, "right")).toBe(true)
      await app.waitFor(() => settings().time.mode === "steps")

      // 下移到时间间隔（stepper），点击 ▶ 只步进一次
      expect(press(captured, "down")).toBe(true)
      await Bun.sleep(40)
      const beforeInterval = settings().time.intervalSeconds
      const frameWithStepper = app.captureCharFrame()
      const rightArrow = findPosition(frameWithStepper, "▶")
      await app.mockMouse.click(rightArrow.col, rightArrow.row)
      await app.waitFor(() => settings().time.intervalSeconds > beforeInterval)

      // 2. 切到界面页：点击语言行打开选择浮层并切到 English
      expect(press(captured, "tab")).toBe(true)
      const uiFrame = await app.waitForFrame((text) => text.includes(copy().menu.language))
      const langPos = findPosition(uiFrame, copy().menu.language)
      await app.mockMouse.click(langPos.col + 2, langPos.row)
      const pickerFrame = await app.waitForFrame((text) => text.includes("English"))
      // 点击选择 English
      const enPos = findPosition(pickerFrame, "English")
      await app.mockMouse.click(enPos.col + 1, enPos.row)
      await app.waitFor(() => settings().lang === "en")

      // 3. 切到共同提交页：K/J 重排规则 + 点击规则行只触发一次（延迟派发）
      expect(press(captured, "tab")).toBe(true)
      await app.waitForFrame((text) => text.includes("1. baichuan"))
      const firstRuleEmail = settings().commitAttribution.rules[0]?.email
      const secondRuleEmail = settings().commitAttribution.rules[1]?.email
      // 共同提交页前 6 个可聚焦项之后即是 1. baichuan
      for (let i = 0; i < 6; i += 1) {
        expect(press(captured, "down")).toBe(true)
      }
      await app.waitForFrame((text) =>
        text.split("\n").some((l) => l.includes("▸") && l.includes("1. baichuan")),
      )
      expect(press(captured, "shift+down")).toBe(true)
      await app.waitFor(() => settings().commitAttribution.rules[0]?.email === secondRuleEmail)
      expect(settings().commitAttribution.rules[1]?.email).toBe(firstRuleEmail)

      // 点击 1. claude 规则行，延迟触发 onEditRule 恰好 1 次
      await Bun.sleep(40)
      const attrFrame = await app.waitForFrame((text) => text.includes("1. claude"))
      const rulePos = findPosition(attrFrame, "1. claude")
      await app.mockMouse.click(rulePos.col + 2, rulePos.row)
      await app.waitFor(() => captured.editRuleCalls === 1)
      await Bun.sleep(40)
      expect(captured.editRuleCalls).toBe(1)

      // 4. 切到提供商页：点击新增提供商（+ 开头）按钮恰好触发 1 次
      expect(press(captured, "tab")).toBe(true)
      const provFrame = await app.waitForFrame((text) => text.includes("+ "))
      await Bun.sleep(40)
      const addProvPos = findPosition(provFrame, "+ ")
      await app.mockMouse.click(addProvPos.col + 1, addProvPos.row)
      await app.waitFor(() => captured.addProviderCalls === 1)
      await Bun.sleep(40)
      expect(captured.addProviderCalls).toBe(1)
    } finally {
      app.renderer.destroy()
    }
  })

  test("鼠标悬停反馈：esc 变红、版本徽章变蓝、标签变白、+ 按钮变绿、步进箭头变蓝", async () => {
    const { app, copy } = await mountToolkitSettings({ width: 90, height: 30, lang: "zh" })
    try {
      const frame = await app.waitForFrame(
        (text) => text.includes("esc") && text.includes("界面") && text.includes("▶"),
      )

      // 1. esc 悬停变红 (#ff0000)
      expect(spanFg(app, "esc")).toEqual([136, 136, 136])
      const escPos = findPosition(frame, "esc")
      await app.mockMouse.moveTo(escPos.col, escPos.row)
      expect(await waitForFg(app, "esc", [255, 0, 0])).toEqual([255, 0, 0])

      // 2. 版本徽章悬停变 info 蓝 (#3399ff)
      const badgeLabel = `v${PLUGIN_VERSION}`
      const badgePos = findPosition(frame, badgeLabel)
      await app.mockMouse.moveTo(badgePos.col, badgePos.row)
      expect(await waitForFg(app, badgeLabel, [51, 153, 255])).toEqual([51, 153, 255])

      // 3. 未激活分页标签「界面」悬停变 info 蓝 (#3399ff)
      const tabPos = findPosition(frame, "界面")
      await app.mockMouse.moveTo(tabPos.col, tabPos.row)
      expect(await waitForFg(app, "界面", [51, 153, 255])).toEqual([51, 153, 255])

      // 4. 步进器 ▶ 悬停变 info 蓝 (#3399ff)
      const arrowPos = findPosition(frame, "▶")
      await app.mockMouse.moveTo(arrowPos.col, arrowPos.row)
      expect(await waitForFg(app, "▶", [51, 153, 255])).toEqual([51, 153, 255])

      // 5. 切到提供商页，悬停新增提供商（+ 开头）按钮变绿 (#00cc66)
      const provTabPos = findPosition(frame, "提供商")
      await app.mockMouse.click(provTabPos.col, provTabPos.row)
      const provFrame = await app.waitForFrame((text) => text.includes("+ 添加新提供商"))
      const addPos = findPosition(provFrame, "+ 添加新提供商")
      await app.mockMouse.moveTo(addPos.col + 1, addPos.row)
      expect(await waitForFg(app, "+ 添加新提供商", [0, 204, 102])).toEqual([0, 204, 102])
    } finally {
      app.renderer.destroy()
    }
  })
})
