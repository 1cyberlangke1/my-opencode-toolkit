import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { describe, expect, test } from "bun:test"
import type { Context } from "@opencode/plugin/tui/context"
import { createMemo, createSignal, Show, type JSX } from "solid-js"

import { resolveMessages } from "../src/i18n/index.ts"
import { DEFAULT_SETTINGS, type Settings } from "../src/shared/settings.ts"
import { PLUGIN_VERSION } from "../src/shared/version.ts"
import type { HeaderUpdateBadge } from "../src/tui/settings/kit-types.ts"
import { showUnifiedSelect } from "../src/tui/settings/sub-dialogs.tsx"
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
  let captured: ReturnType<typeof app.captureSpans>
  try {
    captured = app.captureSpans()
  } catch (error) {
    if (error instanceof Error && error.message.includes("OutputBusy")) return undefined
    throw error
  }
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
  const deadline = Date.now() + 2_000
  let last: readonly number[] | undefined
  while (Date.now() < deadline) {
    await app.renderOnce()
    const got = spanFg(app, needle)
    if (got !== undefined) {
      last = got
      if (got.join(",") === target) return got
    }
    await Bun.sleep(15)
  }
  return last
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
      height: 38,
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
      expect(frame).toContain("{model}")
      expect(frame).toContain("{provider}")

      const baichuanLine = lines.find((line) => line.includes("1. baichuan")) ?? ""
      expect(baichuanLine).toContain("1. baichuan")
      expect(baichuanLine).not.toContain("@")
      expect(baichuanLine).toContain("›")

      const claudeLine = lines.find((line) => line.includes("3. claude")) ?? ""
      expect(claudeLine).toContain("3. claude")
      expect(claudeLine).not.toContain("@")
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
      await app.flush()
      const frameWithStepper = await app.waitForFrame((text) => text.includes("▶"))
      const beforeInterval = settings().time.intervalSeconds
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

      // 3. 切到共同提交页：列表不显示邮箱，点击规则行只触发一次（延迟派发）
      expect(press(captured, "tab")).toBe(true)
      const attrFrame = await app.waitForFrame((text) => text.includes("1. baichuan"))
      const baichuanRow = attrFrame.split("\n").find((line) => line.includes("1. baichuan")) ?? ""
      expect(baichuanRow).not.toContain("@")
      await app.flush()
      const rulePos = findPosition(app.captureCharFrame(), "1. baichuan")
      await app.mockMouse.click(rulePos.col + 2, rulePos.row)
      await app.waitFor(() => captured.editRuleCalls === 1)
      await Bun.sleep(40)
      expect(captured.editRuleCalls).toBe(1)

      // 4. 切到提供商页：点击新增提供商（+ 开头）按钮恰好触发 1 次
      expect(press(captured, "tab")).toBe(true)
      await app.waitForFrame((text) => text.includes("+ "))
      await app.flush()
      const addProvPos = findPosition(app.captureCharFrame(), "+ ")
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

  test("showUnifiedSelect 顶栏标题/esc、全部选项与底栏返回提示同时可见且 esc 可悬停变红点击返回", async () => {
    const [dialogContent, setDialogContent] = createSignal<(() => JSX.Element) | undefined>(undefined)
    const layers: (() => LayerSpec)[] = []
    const app = await testRender(
      () => (
        <box width="100%" height="100%">
          <Show when={dialogContent()} keyed>
            {(factory) => factory()}
          </Show>
        </box>
      ),
      { width: 84, height: 24 },
    )
    const theme = {
      background: {
        base: RGBA.fromInts(18, 18, 18, 255),
        raised: { high: RGBA.fromInts(40, 40, 40, 255) },
      },
      text: {
        base: RGBA.fromInts(240, 240, 240, 255),
        muted: RGBA.fromInts(136, 136, 136, 255),
        formfield: { base: RGBA.fromInts(240, 240, 240, 255) },
        feedback: {
          info: { base: RGBA.fromInts(51, 153, 255, 255) },
          success: { base: RGBA.fromInts(0, 204, 102, 255) },
          warning: { base: RGBA.fromInts(255, 193, 7, 255) },
          error: { base: RGBA.fromInts(255, 0, 0, 255) },
        },
      },
    }
    const ctx = {
      renderer: app.renderer,
      theme,
      keymap: {
        layer: (factory: () => LayerSpec) => {
          layers.push(factory)
        },
      },
      ui: {
        dialog: {
          show: (factory: () => JSX.Element) => {
            setDialogContent(() => factory)
          },
          set: () => undefined,
          clear: () => {
            setDialogContent(undefined)
          },
        },
      },
    } as unknown as Context
    try {
      const pending = showUnifiedSelect(ctx, {
        title: "编辑提供商: demo",
        options: [
          { title: "管理模型", value: "models", detail: "22" },
          { title: "重新拉取模型", value: "refetch" },
          { title: "显示名称", value: "name", detail: "demo" },
          { title: "Base URL", value: "url", detail: "http://127.0.0.1:8788/v1" },
          { title: "API Key", value: "key", detail: "******" },
          { title: "SDK 驱动包", value: "npm", detail: "@ai-sdk/openai-compatible" },
          { title: "删除提供商", value: "delete", tone: "danger" },
        ],
        hint: "↑↓ 选择 · Enter 确认 · Esc 返回",
      })
      const frame = await app.waitForFrame((text) => text.includes("编辑提供商: demo"))
      expect(frame).toContain("esc")
      expect(frame).toContain("管理模型")
      expect(frame).toContain("删除提供商")
      expect(frame).toContain("↑↓ 选择 · Enter 确认 · Esc 返回")

      const escPos = findPosition(frame, "esc")
      await app.mockMouse.moveTo(escPos.col, escPos.row)
      expect(await waitForFg(app, "esc", [255, 0, 0])).toEqual([255, 0, 0])
      await app.mockMouse.click(escPos.col, escPos.row)
      await expect(pending).resolves.toBeUndefined()
    } finally {
      app.renderer.destroy()
    }
  })
})
