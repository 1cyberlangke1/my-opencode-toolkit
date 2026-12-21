#!/usr/bin/env bun
/**
 * 输入：无（需要本机真实 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME + 临时 Git 仓库中启动真实 `opencode --standalone`，
 *       通过纯键盘打开 `/rules` 并用 @xterm/headless 2D 虚拟屏验证：
 *       1) 隐藏目录（.cline 等）不会被误扫；
 *       2) 左侧徽章与路径列在真实终端严格垂直对齐，右侧元数据行无碰撞粘连；
 *       3) 纯键盘 ↓/↑ 切换条目、PgDn/Ctrl+D 滚动预览、n 创建模板、e + Ctrl+S 落盘保存、/ 搜索、r 刷新、Esc 干净关闭。
 * 预期：真实宿主 + 真实 OpenTUI 渲染 + 真实文件落盘全链路通过。
 *
 * 用法：bun scripts/e2e-rules.mjs
 */

import { strict as assert } from "node:assert"
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  assertColumnsAligned,
  assertNoCollision,
  createLocaleMatcher,
  startRealOpencodeTui,
} from "./lib/real-tui-e2e.mjs"

const { shows } = createLocaleMatcher()

const longGlobalContent = [
  "# Global Rules",
  ...Array.from({ length: 42 }, (_, idx) => {
    const num = String(idx + 1).padStart(2, "0")
    return `- GLOBAL_LINE_${num}_MARKER: keep responses concise and deterministic`
  }),
].join("\n")

const claudeGlobalContent = [
  "# Claude Fallback Rules",
  "- CLAUDE_FALLBACK_MARKER: fallback instructions",
].join("\n")

const nestedWebContent = [
  "# Web Package Rules",
  "- NESTED_WEB_MARKER_2026: use strict TypeScript in packages/web",
].join("\n")

const hiddenDotDirContent = [
  "# Hidden Dir Should Never Appear",
  "- HIDDEN_DOTDIR_SHOULD_NOT_APPEAR",
].join("\n")

let nestedFilePath = ""
let projectAgentsPath = ""

const session = await startRealOpencodeTui({
  cols: 120,
  rows: 40,
  tempPrefix: "opencode-e2e-rules-",
  async setupWorkspace({ root, configDir }) {
    // 1. 写入全局规则（OPENCODE_CONFIG_DIR/AGENTS.md 与 ~/.claude/CLAUDE.md）
    await writeFile(join(configDir, "AGENTS.md"), longGlobalContent, "utf8")
    await mkdir(join(root, ".claude"), { recursive: true })
    await writeFile(join(root, ".claude", "CLAUDE.md"), claudeGlobalContent, "utf8")

    // 2. 创建独立临时 Git 仓库（故意不预建项目根目录 AGENTS.md，以测 `n` 新建模板）
    const workspace = join(root, "workspace")
    await mkdir(join(workspace, ".git"), { recursive: true })
    await mkdir(join(workspace, "packages", "web"), { recursive: true })
    await mkdir(join(workspace, ".cline", "rules"), { recursive: true })

    projectAgentsPath = join(workspace, "AGENTS.md")
    nestedFilePath = join(workspace, "packages", "web", "AGENTS.md")

    await writeFile(nestedFilePath, nestedWebContent, "utf8")
    await writeFile(join(workspace, ".cline", "rules", "AGENTS.md"), hiddenDotDirContent, "utf8")
    return workspace
  },
})

try {
  // 1. 纯键盘触发 `/rules` 打开规则管理弹窗
  await session.runSlashCommand("/rules", {
    waitDescription: (text) => shows(text, (copy) => copy.rules.commandDescription),
    timeoutMs: 12_000,
  })

  const opened = await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.rules.title) &&
      shows(text, (copy) => copy.rules.footerHint) &&
      text.includes("GLOBAL_LINE_01_MARKER"),
    12_000,
    "/rules modal open",
  )

  // 2. 扫描范围断言：隐藏目录 `.cline` 绝不能出现在列表里
  assert.ok(
    !opened.text.includes(".cline") && !opened.text.includes("HIDDEN_DOTDIR_SHOULD_NOT_APPEAR"),
    "hidden dot-directory .cline/rules/AGENTS.md must not be scanned",
  )

  // 3. 真实 2D 屏幕垂直对齐断言：全局/项目/子目录各行的路径起始视觉列号必须严格一致
  assertColumnsAligned(
    opened.lines,
    (line) => {
      if (line.includes("~/.claude/") && !line.includes("AGENTS.md")) return "~/.claude/"
      if (line.includes("packages/") && line.includes("L")) return "packages/"
      if (
        (line.includes("项目") || line.includes("Project")) &&
        line.includes("AGENTS.md")
      ) {
        return "AGENTS.md"
      }
      return null
    },
    "left list path column alignment",
  )

  // 4. 真实 2D 屏幕防碰撞断言：
  //    a) 右侧标题行路径与状态徽章（[生效中]/[Active]）不能粘连
  //    b) 右侧详情元数据行路径与 `43L ·` 之间必须有留白，不能出现 `AGEN43L` 碰撞
  const statusToken = opened.text.includes("[生效中]") ? "[生效中]" : "[Active]"
  assertNoCollision(opened.lines, "AGENTS.md", statusToken, 1, "right pane title/status spacing")
  const detailMetaRow = opened.lines.find(
    (line) =>
      line.includes("43L ·") &&
      !line.includes("全局") &&
      !line.includes("Global"),
  )
  assert.ok(detailMetaRow, "expected right pane detail metadata row containing 43L ·")
  assert.ok(
    /\s43L ·/.test(detailMetaRow),
    `right pane detail metadata collided with path: ${JSON.stringify(detailMetaRow)}`,
  )

  // 5. 纯键盘预览滚动断言：当前选中第一项（43 行全局 AGENTS.md），按 PgDn 后应滚出后续行
  assert.ok(
    opened.text.includes("GLOBAL_LINE_01_MARKER"),
    "initial preview should show top of global AGENTS.md",
  )
  await session.sendKey("pagedown", 2, 120)
  await session.waitForScreen(
    ({ text }) =>
      text.includes("GLOBAL_LINE_20_MARKER") ||
      text.includes("GLOBAL_LINE_25_MARKER") ||
      text.includes("GLOBAL_LINE_30_MARKER"),
    6_000,
    "PgDn scrolls right preview pane",
  )
  await session.sendKey("pageup", 2, 120)

  // 6. 纯键盘 ↓ 切换到项目根目录 `AGENTS.md`（未创建），验证弹窗保持固定高度不塌陷，再按 `n` 新建模板并验证落盘
  // 列表顺序：0=全局 AGENTS.md, 1=全局 CLAUDE.md, 2=项目 AGENTS.md(未创建), 3=子目录 packages/web/AGENTS.md
  const dialogBounds = (lines) => ({
    top: lines.findIndex((line) => line.includes("┌") && line.includes("┐")),
    bottom: lines.findLastIndex((line) => line.includes("└") && line.includes("┘")),
  })
  const fullBounds = dialogBounds(opened.lines)
  assert.ok(fullBounds.top >= 0 && fullBounds.bottom > fullBounds.top, "expected visible /rules border frame")

  await session.sendKey("down", 2, 120)
  const missingScreen = await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.rules.statusMissing) &&
      shows(text, (copy) => copy.rules.actionCreate),
    6_000,
    "arrow down selects missing project AGENTS.md",
  )
  const emptyBounds = dialogBounds(missingScreen.lines)
  assert.deepEqual(
    emptyBounds,
    fullBounds,
    `expected fixed /rules dialog height even when empty: full=${JSON.stringify(fullBounds)} empty=${JSON.stringify(emptyBounds)}`,
  )
  assert.equal(existsSync(projectAgentsPath), false, "project AGENTS.md should not exist before pressing n")

  await session.sendRaw("n")
  await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.rules.statusActive) &&
      !shows(text, (copy) => copy.rules.actionCreate),
    8_000,
    "pressing n creates project AGENTS.md template",
  )
  assert.equal(existsSync(projectAgentsPath), true, "project AGENTS.md must be created on disk")

  // 7. 纯键盘 ↓ 切换到 `packages/web/AGENTS.md`，验证右侧预览切到子目录正文
  await session.sendKey("down", 1, 120)
  await session.waitForScreen(
    ({ text }) => text.includes("NESTED_WEB_MARKER_2026"),
    6_000,
    "arrow down selects nested packages/web/AGENTS.md",
  )

  // 8. 纯键盘 `e` 进入编辑模式 -> 输入文本 -> `Ctrl+S` 保存到磁盘 -> 验证退出编辑且文件已更新
  await session.sendRaw("e")
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.rules.footerHintEditing),
    6_000,
    "pressing e enters inline edit mode",
  )
  await session.sendKey("enter", 1, 80)
  await session.type("- REAL_OPENCODE_E2E_SAVED", 15)
  await session.waitForScreen(({ text }) => text.includes("REAL_OPENCODE_E2E_SAVED"), 6_000, "typed text visible in editor")
  await session.sendKey("ctrl+s", 1, 200)
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.rules.footerHint),
    8_000,
    "Ctrl+S saves and exits edit mode",
  )
  const savedNested = await readFile(nestedFilePath, "utf8")
  assert.ok(
    savedNested.includes("REAL_OPENCODE_E2E_SAVED"),
    `expected saved packages/web/AGENTS.md to include REAL_OPENCODE_E2E_SAVED, got:\n${savedNested}`,
  )

  // 9. 纯键盘 `/` 搜索过滤 -> Esc 退出搜索 -> `r` 刷新
  await session.sendRaw("/")
  await session.waitForScreen(({ text }) => shows(text, (copy) => copy.rules.searchPlaceholder), 4_000, "search input focused")
  await session.type("packages/web", 15)
  await session.waitForScreen(({ text }) => text.includes("1/"), 6_000, "search filters to 1 match")
  await session.sendKey("esc", 1, 150)
  await session.sendRaw("r")
  await session.waitForScreen(({ text }) => !text.includes("1/"), 6_000, "rules list refreshed after clearing search")

  // 10. 纯键盘 Esc 干净关闭弹窗，验证 2D 虚拟屏上弹窗已彻底消失
  await session.sendKey("esc", 1, 200)
  await session.waitForScreen(
    ({ text }) =>
      !shows(text, (copy) => copy.rules.footerHint) && !shows(text, (copy) => copy.rules.title),
    8_000,
    "Esc cleanly closes /rules modal",
  )

  console.log("case passed: real OpenCode /rules pure-keyboard E2E (layout, scanning, nav, scroll, create, edit+save, search, close)")
} finally {
  await session.cleanup()
}
