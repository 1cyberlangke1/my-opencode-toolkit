#!/usr/bin/env bun
/**
 * 输入：无（需要本机 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 里启动 opencode，用假 provider 驱动五次工具调用。
 * 预期：工具表包含四个 scheduling 工具；cron_create / cron_list 依次执行成功；
 *       durable cron 任务写入隔离数据库。不会读写日常使用的 OpenCode 数据。
 *
 * 用法：bun scripts/e2e-load.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createIsolatedEnv,
  openAiTextResponse,
  openAiToolCallResponse,
  readPluginKv,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-e2e-load-")
// time 关掉：本脚本按请求数断言，周期时间注入会多出请求——功能测试互不干扰。
await writeFile(
  join(dirs.configDir, "my-opencode-toolkit.json"),
  `${JSON.stringify({ time: { enabled: false } }, null, 2)}\n`,
  "utf8",
)

/** 已服务的请求数：0 创建目标，1 读取目标，2 收尾。 */
let served = 0
/** 首轮请求里看到的工具名。 */
let toolNames = []
/** 最后一轮请求里看到的工具结果文本。 */
let toolResultText = ""

/**
 * 输入：OpenAI chat 请求体。
 * 输出：流式/非流式响应。
 * 预期：第 1 轮调用 cron_create，第 2 轮调用 cron_list，第 3 轮返回 done。
 */
function handle(body) {
  const stream = body?.stream === true
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const usage = { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 }

  if (served === 0) {
    served = 1
    toolNames = Array.isArray(body?.tools)
      ? body.tools.map((tool) => tool?.function?.name ?? tool?.name).filter((name) => typeof name === "string")
      : []
    return openAiToolCallResponse({
      stream,
      id: "chatcmpl-load",
      name: "cron_create",
      args: { cron: "*/5 * * * *", prompt: "e2e cron", durable: true },
      callID: `call_${String(served)}`,
      usage,
      trailingStopChunk: true,
    })
  }

  if (served === 1) {
    served = 2
    return openAiToolCallResponse({
      stream,
      id: "chatcmpl-load",
      name: "cron_list",
      args: {},
      callID: `call_${String(served)}`,
      usage,
      trailingStopChunk: true,
    })
  }

  served = 3
  toolResultText = messages
    .filter((message) => message?.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))
    .join("\n")

  return openAiTextResponse({ stream, id: "chatcmpl-load", content: "done", usage })
}

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: "fake", object: "model" }] })
    }
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
      return new Response("not found", { status: 404 })
    }
    const body = await request.json()
    try {
      return handle(body)
    } catch (error) {
      console.log("provider error", error)
      return new Response(String(error), { status: 500 })
    }
  },
})

const config = {
  compaction: { auto: false },
  plugins: [process.env.E2E_PLUGIN ?? repo],
  provider: {
    fake: {
      name: "Fake Load",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${fake.port}/v1`, apiKey: "test" },
      models: {
        fake: {
          name: "Fake",
          limit: { context: 1_000_000, output: 2_000 },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
    },
  },
}

const { port, apiJson, getLogs, cleanup } = await startIsolatedOpencodeServer({
  dirs,
  config,
  cwd: repo,
  fakeServer: fake,
})
console.log("isolated server:", port)

try {
  const created = await apiJson("POST", "/api/session", {
    title: "e2e-load",
    model: { providerID: "fake", id: "fake" },
  })
  const sessionID = created.id ?? created.sessionID
  assert.ok(sessionID, "session id missing")

  await apiJson("POST", `/api/session/${sessionID}/prompt`, { text: "create a cron then list it" })
  await apiJson("POST", `/api/experimental/session/${sessionID}/wait`)

  const readValue = (suffix) => readPluginKv(dirs.dbPath, "my-opencode-toolkit", suffix)
  const settings = readValue("settings")
  const schedule = readValue(`schedule:${sessionID}`)
  // session.idle 触发异步 stats.flush(sessionID)；/wait 返回后等短暂刷盘窗口再读最终状态，避免与落盘竞态。
  let status = readValue(`status:${sessionID}`)
  const statusDeadline = Date.now() + 2_000
  while (status?.lastTool !== "cron_list" && Date.now() < statusDeadline) {
    await Bun.sleep(50)
    status = readValue(`status:${sessionID}`)
  }

  if (!toolNames.includes("cron_create")) {
    const logs = getLogs()
    await Bun.write(join(dirs.root, "stdout.log"), logs.stdout)
    await Bun.write(join(dirs.root, "stderr.log"), logs.stderr)
    console.log("logs saved to:", dirs.root)
  }

  assert.equal(served, 3, "provider must serve three requests (cron_create, cron_list, finish)")
  for (const name of ["cron_create", "cron_list", "cron_delete", "schedule_wakeup"]) {
    assert.ok(toolNames.includes(name), `tool table must include ${name}, got ${toolNames.join(",")}`)
  }
  assert.ok(
    toolResultText.includes("e2e cron") && toolResultText.includes("every 5 minutes"),
    `cron_list result missing schedule summary, got ${toolResultText}`,
  )
  assert.equal(settings, undefined, "settings must not be written to plugin storage (JSONC only)")
  assert.equal(schedule?.jobs?.length, 1, "durable cron job must be persisted")
  assert.equal(schedule?.jobs?.[0]?.cron, "*/5 * * * *", "cron expression must round-trip")
  assert.equal(status?.lastTool, "cron_list", "lastTool must record the most recently executed tool")
  assert.equal(status?.tools?.cron_list, 1, "tool counts must persist per session")

  console.log("tools:", toolNames.length)
  console.log("schedule:", JSON.stringify(schedule))
  console.log("status:", JSON.stringify(status))
  console.log("case passed: plugin loads, tools execute, and cron persists")
} finally {
  await cleanup()
}
process.exit(0)
