#!/usr/bin/env bun
/**
 * 真实 OpenCode 2.x 全特性交互式 TUI E2E 测试（零固定等待，全谓词驱动）。
 *
 * 覆盖：
 *   1) 窄屏 76x28：`/my-opencode-toolkit` 设置中心切换分页与关闭、
 *      `/rules` 不透明遮罩防透字 + 列表→详情→返回→关闭、
 *      `/provider` 打开与关闭、`/sessions` 打开与关闭、`/trace` 无会话提示；
 *   2) 宽屏 120x40：`/my-opencode-toolkit` 多分页巡检、
 *      `/rules` 搜索 Return 保留过滤 / Esc 清空过滤。
 *
 * 用法：bun scripts/e2e-interactive-all.mjs
 */

import { strict as assert } from "node:assert"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { createLocaleMatcher, startRealOpencodeTui } from "./lib/real-tui-e2e.mjs"

const { shows } = createLocaleMatcher()

async function seedRulesWorkspace({ root, configDir }) {
  await writeFile(join(configDir, "AGENTS.md"), "# Global\n- GLOBAL_INTERACTIVE_MARKER\n", "utf8")
  const workspace = join(root, "workspace")
  await mkdir(join(workspace, ".git"), { recursive: true })
  await mkdir(join(workspace, "packages", "web"), { recursive: true })
  await writeFile(join(workspace, "AGENTS.md"), "# Project\n- PROJECT_INTERACTIVE_MARKER\n", "utf8")
  await writeFile(join(workspace, "packages", "web", "AGENTS.md"), "# Web\n- WEB_INTERACTIVE_MARKER\n", "utf8")
  return workspace
}

async function runNarrowScenario() {
  const session = await startRealOpencodeTui({
    cols: 76,
    rows: 28,
    tempPrefix: "opencode-e2e-narrow-",
    setupWorkspace: seedRulesWorkspace,
  })
  try {
    // 1. 窄屏 `/my-opencode-toolkit` 打开、切分页、Esc 关闭
    await session.runSlashCommand("/my-opencode-toolkit", {
      waitDescription: (text) => shows(text, (copy) => copy.command.description),
      timeoutMs: 12_000,
    })
    await session.waitForScreen(
      ({ text }) =>
        shows(text, (copy) => copy.menu.footerHint) ||
        (shows(text, (copy) => copy.menu.title) && shows(text, (copy) => copy.menu.appearance)),
      12_000,
      "narrow settings menu open",
    )
    await session.sendKey("tab", 1, 0)
    await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.menu.language),
      8_000,
      "narrow settings appearance tab",
    )
    await session.sendKey("esc", 1, 200)
    const closedScreen = await session.waitForScreen(
      ({ text }) => !shows(text, (copy) => copy.menu.footerHint),
      8_000,
      "narrow settings menu closed",
    )
    const hostVersion = closedScreen.text.match(/\b\d+\.\d+\.\d+\b/)?.[0]

    // 2. 窄屏 `/rules`：验证外层遮罩不透出宿主版本号、Enter 进详情、Esc 回列表、再 Esc 关闭
    await session.runSlashCommand("/rules", {
      waitDescription: (text) => shows(text, (copy) => copy.rules.commandDescription),
      timeoutMs: 12_000,
    })
    const narrowRules = await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.rules.title) && text.includes("AGENTS.md"),
      12_000,
      "narrow /rules list open",
    )
    if (hostVersion !== undefined) {
      assert.ok(
        !narrowRules.text.includes(hostVersion),
        `narrow /rules opaque backdrop must hide underlying host version footer (${hostVersion})`,
      )
    }

    await session.sendKey("enter", 1, 0)
    await session.waitForScreen(
      ({ text }) => text.includes("GLOBAL_INTERACTIVE_MARKER"),
      8_000,
      "narrow /rules detail pane open",
    )
    await session.sendKey("esc", 1, 200)
    await session.waitForScreen(
      ({ text }) =>
        shows(text, (copy) => copy.rules.title) &&
        !text.includes("GLOBAL_INTERACTIVE_MARKER"),
      8_000,
      "narrow /rules Esc returns to list",
    )
    await session.sendKey("esc", 1, 200)
    await session.waitForScreen(
      ({ text }) => !shows(text, (copy) => copy.rules.title),
      8_000,
      "narrow /rules second Esc closes dialog",
    )

    // 3. 窄屏 `/provider` 打开与关闭
    await session.runSlashCommand("/provider", {
      waitDescription: (text) => shows(text, (copy) => copy.provider.commandDescription),
      timeoutMs: 12_000,
    })
    const providerVisible = (text) =>
      shows(text, (copy) => copy.provider.searchPlaceholder) ||
      shows(text, (copy) => copy.menu.footerHintPicker)
    await session.waitForScreen(
      ({ text }) => providerVisible(text),
      12_000,
      "narrow /provider modal open",
    )
    await session.sendKey("esc", 1, 200)
    await session.waitForScreen(
      ({ text }) => !providerVisible(text),
      8_000,
      "narrow /provider modal closed",
    )

    // 4. 窄屏 `/tk-sessions`（规避 OpenCode 2.6.6 内置 `/sessions` 抢占）打开插件会话管理弹窗与关闭
    await session.runSlashCommand("/tk-sessions", {
      waitDescription: (text) => shows(text, (copy) => copy.sessions.commandDescription),
      timeoutMs: 12_000,
    })
    const sessionsVisible = (text) =>
      shows(text, (copy) => copy.sessions.searchPlaceholder) ||
      shows(text, (copy) => copy.menu.footerHintPicker)
    await session.waitForScreen(
      ({ text }) => sessionsVisible(text),
      12_000,
      "narrow /tk-sessions modal open",
    )
    await session.sendKey("esc", 1, 200)
    await session.waitForScreen(
      ({ text }) => !sessionsVisible(text),
      8_000,
      "narrow /tk-sessions modal closed",
    )

    // 5. 窄屏 `/trace` 首页无会话提示
    await session.runSlashCommand("/trace", {
      waitDescription: (text) => shows(text, (copy) => copy.trace.commandDescription),
      timeoutMs: 12_000,
    })
    await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.trace.noSession),
      8_000,
      "narrow /trace noSession guard",
    )
  } finally {
    await session.cleanup()
  }
}

async function runWideScenario() {
  const session = await startRealOpencodeTui({
    cols: 120,
    rows: 40,
    tempPrefix: "opencode-e2e-wide-",
    setupWorkspace: seedRulesWorkspace,
  })
  try {
    // 1. 宽屏 `/my-opencode-toolkit` 连续切换多个分页并 Esc 关闭
    await session.runSlashCommand("/my-opencode-toolkit", {
      waitDescription: (text) => shows(text, (copy) => copy.command.description),
      timeoutMs: 12_000,
    })
    await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.menu.footerHint),
      12_000,
      "wide settings menu open",
    )
    await session.sendKey("tab", 1, 0)
    await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.menu.language),
      8_000,
      "wide settings tab 2 (appearance)",
    )
    await session.sendKey("tab", 1, 0)
    await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.menu.commitAttribution) && !shows(text, (copy) => copy.menu.language),
      8_000,
      "wide settings tab 3",
    )
    await session.sendKey("esc", 1, 200)
    await session.waitForScreen(
      ({ text }) => !shows(text, (copy) => copy.menu.footerHint),
      8_000,
      "wide settings menu closed",
    )

    // 2. 宽屏 `/rules` 搜索：Return 保留过滤；重新 `/` + Esc 清空过滤
    await session.runSlashCommand("/rules", {
      waitDescription: (text) => shows(text, (copy) => copy.rules.commandDescription),
      timeoutMs: 12_000,
    })
    await session.waitForScreen(
      ({ text }) => shows(text, (copy) => copy.rules.title) && text.includes("GLOBAL_INTERACTIVE_MARKER"),
      12_000,
      "wide /rules open",
    )
    await session.sendRaw("/")
    await session.waitForScreen(
      ({ text }) => text.includes("▍ ⌕"),
      6_000,
      "wide /rules search focused",
    )
    await session.type("packages/web", 15)
    await session.waitForScreen(
      ({ text }) => text.includes("1/"),
      6_000,
      "wide /rules search filtered to 1 match",
    )
    await session.sendKey("return", 1, 0)
    await session.waitForScreen(
      ({ text }) => text.includes("1/") && text.includes("WEB_INTERACTIVE_MARKER"),
      6_000,
      "Return preserves /rules search filter",
    )
    await session.sendRaw("/")
    await session.waitForScreen(
      ({ text }) => text.includes("packages/web") && text.includes("1/"),
      6_000,
      "re-focus /rules search bar",
    )
    await session.sendKey("esc", 1, 200)
    await session.waitForScreen(
      ({ text }) => !text.includes("1/") && text.includes("GLOBAL_INTERACTIVE_MARKER"),
      6_000,
      "Esc clears /rules search filter",
    )
    await session.sendKey("esc", 1, 0)
    await session.waitForScreen(
      ({ text }) => !shows(text, (copy) => copy.rules.title),
      8_000,
      "wide /rules closed",
    )
  } finally {
    await session.cleanup()
  }
}

await runNarrowScenario()
await runWideScenario()
console.log("case passed: real OpenCode interactive all-feature E2E (narrow 76x28 + wide 120x40)")
