#!/usr/bin/env bun
/**
 * 验证主会话有 scheduling 工具，子代理与关闭功能后均隐藏。
 * 用法：bun scripts/e2e-tool-visibility.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createApiData,
  createFakeOpenAiServer,
  createIsolatedEnv,
  fakeOpenAiConfig,
  openAiJsonResponse,
  openAiSseResponse,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-e2e-tools-")
await writeFile(
  join(dirs.configDir, "my-opencode-toolkit.json"),
  `${JSON.stringify({ scheduling: { enabled: true } }, null, 2)}\n`,
  "utf8",
)

const requests = []
const fake = createFakeOpenAiServer({
  onChat: (body) => {
    const names = Array.isArray(body?.tools)
      ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter((name) => typeof name === "string")
      : []
    requests.push({ names })
    const usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
    return body?.stream === true
      ? openAiSseResponse({ id: "chatcmpl-tools", usage })
      : openAiJsonResponse({ id: "chatcmpl-tools", usage })
  },
})

const config = {
  compaction: { auto: false },
  plugins: [process.env.E2E_PLUGIN ?? repo],
  provider: fakeOpenAiConfig({ port: fake.port, name: "Fake Tools" }),
}

const srv = await startIsolatedOpencodeServer({ dirs, config, fakeServer: fake })
const apiData = createApiData(srv)

async function newSession(title, parentID) {
  const created = await apiData("POST", "/api/session", {
    title,
    model: { providerID: "fake", id: "fake" },
    ...(parentID === undefined ? {} : { parentID }),
  })
  const sessionID = created.id ?? created.sessionID
  assert.ok(sessionID, "session id missing")
  return sessionID
}

async function prompt(sessionID, text) {
  await apiData("POST", `/api/session/${sessionID}/prompt`, { text })
  await apiData("POST", `/api/experimental/session/${sessionID}/wait`)
}

const lastTools = () => requests.at(-1)?.names ?? []
const schedulingTools = ["cron_create", "cron_list", "cron_delete", "schedule_wakeup"]

try {
  console.log("isolated server:", srv.port)
  const parent = await newSession("tool-visibility-parent")
  await prompt(parent, "hello")
  const parentTools = lastTools()
  for (const name of schedulingTools) {
    assert.ok(parentTools.includes(name), `parent must see ${name}, got ${parentTools.join(",")}`)
  }

  const child = await newSession("tool-visibility-child", parent)
  await prompt(child, "hello from child")
  const childTools = lastTools()
  for (const name of schedulingTools) {
    assert.ok(!childTools.includes(name), `subagent must not see ${name}, got ${childTools.join(",")}`)
  }

  await writeFile(
    join(dirs.configDir, "my-opencode-toolkit.json"),
    `${JSON.stringify({ scheduling: { enabled: false } }, null, 2)}\n`,
    "utf8",
  )

  const disabled = await newSession("tool-visibility-disabled")
  await prompt(disabled, "hello disabled")
  const disabledTools = lastTools()
  for (const name of schedulingTools) {
    assert.ok(!disabledTools.includes(name), `disabled feature must not see ${name}, got ${disabledTools.join(",")}`)
  }

  console.log("parent tools:", parentTools.length, "child tools:", childTools.length, "disabled tools:", disabledTools.length)
  console.log("case passed: scheduling tools are hidden in subagents and when disabled")
} finally {
  await srv.cleanup()
}
