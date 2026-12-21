#!/usr/bin/env bun
/**
 * 输入：无（需要本机真实 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 里启动真实 TUI，基于 @xterm/headless 2D 虚拟屏验证：
 *       纯键盘输入 `/my-opencode-toolkit` 打开设置中心 -> Tab 切分页 -> ↓ 移动光标 -> Esc 干净关闭。
 * 预期：证明 TUI 插件真的被加载、keymap 斜杠命令与模态快捷键可用、Esc 后弹窗彻底从 2D 屏幕消失。
 *
 * 用法：bun scripts/e2e-tui.mjs
 */

import { strict as assert } from "node:assert"

import { createLocaleMatcher, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const { shows } = createLocaleMatcher()

const session = await startRealOpencodeTui({
  cols: 120,
  rows: 40,
  tempPrefix: "opencode-e2e-tui-",
})

try {
  await session.runSlashCommand("/my-opencode-toolkit", {
    waitDescription: (text) => shows(text, (copy) => copy.command.description),
    timeoutMs: 12_000,
  })

  await session.waitForScreen(
    ({ text }) =>
      shows(text, (copy) => copy.menu.footerHint) ||
      (shows(text, (copy) => copy.menu.title) && shows(text, (copy) => copy.menu.appearance)),
    12_000,
    "settings menu open",
  )

  // 纯键盘 Tab 切换到下一个分页（界面 / Appearance）：语言 / 侧栏 / 上下文统计
  await session.sendKey("tab", 1, 150)
  const appearance = await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.menu.language),
    8_000,
    "appearance tab open",
  )
  assert.ok(
    shows(appearance.text, (copy) => copy.menu.footerHint),
    "settings panel footer hint remains visible",
  )

  // 纯键盘 ↓ 移动光标后按 Esc 干净关闭弹窗，验证 2D 屏幕不再残留底栏提示
  await session.sendKey("down", 1, 120)
  await session.sendKey("esc", 1, 200)
  await session.waitForScreen(
    ({ text }) => !shows(text, (copy) => copy.menu.footerHint),
    8_000,
    "Esc cleanly closes settings menu",
  )

  // 2. 纯键盘触发 `/sessions` 打开会话管理弹窗，验证弹窗打开并可按 Esc 干净关闭
  await session.runSlashCommand("/sessions", {
    waitDescription: (text) => shows(text, (copy) => copy.sessions.commandDescription),
    timeoutMs: 12_000,
  })
  const sessionsModalVisible = (text) =>
    shows(text, (copy) => copy.sessions.searchPlaceholder) ||
    shows(text, (copy) => copy.menu.footerHintPicker) ||
    text.includes("Search sessions")
  await session.waitForScreen(
    ({ text }) => sessionsModalVisible(text),
    12_000,
    "/sessions modal open",
  )
  await session.sendKey("esc", 1, 200)
  await session.waitForScreen(
    ({ text }) => !sessionsModalVisible(text),
    8_000,
    "Esc cleanly closes /sessions modal",
  )

  // 3. 纯键盘触发 `/trace`，验证在首页无会话时弹出本地化提示（证明命令已注册）
  await session.runSlashCommand("/trace", {
    waitDescription: (text) => shows(text, (copy) => copy.trace.commandDescription),
    timeoutMs: 12_000,
  })
  await session.waitForScreen(
    ({ text }) => shows(text, (copy) => copy.trace.noSession),
    8_000,
    "/trace shows noSession toast outside a session",
  )

  console.log("case passed: real TUI loads plugin, settings menu, /sessions modal, /trace guard and Esc close")
} finally {
  await session.cleanup()
}
