#!/usr/bin/env bun
/**
 * 输入：无（需要本机 opencode 2.x 与 bun）。
 * 输出：在隔离的临时 HOME/DB/config 里启动真实 opencode 服务端，用假 provider 驱动主代理实际调用 `subagent` 工具：
 *       1) 默认关闭（未配置 subagentModelGuard）：零 synthetic 策略注入，任意模型 `fake/blocked-sub` 正常放行；
 *       2) 开启白名单 `["fake/allowed-sub"]`：
 *          - 首次 prompt 尾部追加一次性 `[Subagent Model Policy]`，且 system prompt 与关闭态完全一致（不破坏前缀缓存）；
 *          - 主代理调用 `subagent(model: "fake/blocked-sub")` 被 `execute.before` 硬拒绝（绝不访问 blocked-sub），
 *            工具错误把完整白名单返回给主代理；
 *          - 主代理改传 `model: "fake/allowed-sub"` 重试成功；
 *          - 同会话再次提问（白名单未变）不重复追加 synthetic；
 *       3) 会话中途把 `fake/blocked-sub` 加入白名单：
 *          - 下一次 prompt 追加一次性 `[Subagent Model Policy Updated]`，随后调用 `fake/blocked-sub` 成功。
 *
 * 用法：bun scripts/e2e-subagent-model-guard.mjs
 */

import { strict as assert } from "node:assert"
import { Database } from "bun:sqlite"
import { randomBytes } from "node:crypto"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const repo = process.cwd()
const root = await mkdtemp(join(tmpdir(), "opencode-e2e-subagent-guard-"))
const configDir = join(root, "config")
const dataDir = join(root, "data")
const projectDir = join(root, "project")
for (const dir of [configDir, dataDir, projectDir, join(root, "xdg-config"), join(root, "state"), join(root, "cache")]) {
  await mkdir(dir, { recursive: true })
}

const toolkitConfigPath = join(configDir, "my-opencode-toolkit.json")
// Phase 1：不写 subagentModelGuard，验证默认关闭与原生完全一致（同时关闭 time/notification 排除干扰）。
await writeFile(
  toolkitConfigPath,
  `${JSON.stringify({ notification: { enabled: false }, scheduling: { enabled: false }, time: { enabled: false } }, null, 2)}\n`,
  "utf8",
)

function chunker(model) {
  return (delta, finish, usage) =>
    `data: ${JSON.stringify({
      id: "chatcmpl-guard",
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage === undefined ? {} : { usage }),
    })}\n\n`
}

function toolCallResponse(stream, model, name, args, callID) {
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
  if (!stream) {
    return Response.json({
      id: "chatcmpl-guard",
      object: "chat.completion",
      created: 0,
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: callID, type: "function", function: { name, arguments: JSON.stringify(args) } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage,
    })
  }
  const chunk = chunker(model)
  const sse =
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: callID, function: { name, arguments: "" } }] }, null) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }, null) +
    chunk({}, "tool_calls", usage) +
    "data: [DONE]\n\n"
  return new Response(sse, { headers: { "content-type": "text/event-stream" }, status: 200 })
}

function textResponse(stream, model, text) {
  const usage = { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 }
  if (!stream) {
    return Response.json({
      id: "chatcmpl-guard",
      object: "chat.completion",
      created: 0,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
      usage,
    })
  }
  const chunk = chunker(model)
  return new Response(
    `${chunk({ role: "assistant", content: text }, null)}${chunk({}, "stop", usage)}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" }, status: 200 },
  )
}

function extractText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages
    .map((m) => {
      if (typeof m.content === "string") return m.content
      if (Array.isArray(m.content)) return m.content.map((p) => p?.text ?? "").join("\n")
      return ""
    })
    .join("\n")
}

function extractSystemText(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages
    .filter((m) => m?.role === "system")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
    .join("\n")
}

let phase = "off"
let phaseStep = 0
const calls = { primary: 0, allowedSub: 0, blockedSub: 0 }
const primaryRequestsByPhase = { off: [], guarded: [], unchanged: [], updated: [] }

const fake = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url)
    if (url.pathname === "/v1/models") {
      return Response.json({
        object: "list",
        data: [
          { id: "primary-model", object: "model" },
          { id: "allowed-sub", object: "model" },
          { id: "blocked-sub", object: "model" },
        ],
      })
    }
    if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
      return new Response("not found", { status: 404 })
    }
    const body = await request.json()
    const stream = body?.stream === true
    const model = String(body?.model ?? "")

    if (model === "allowed-sub") {
      calls.allowedSub += 1
      return textResponse(stream, model, "allowed subagent finished")
    }
    if (model === "blocked-sub") {
      calls.blockedSub += 1
      return textResponse(stream, model, "blocked subagent finished")
    }
    if (model === "primary-model") {
      const lastMsg = Array.isArray(body?.messages) ? body.messages[body.messages.length - 1] : undefined
      const lastText = typeof lastMsg?.content === "string"
        ? lastMsg.content
        : Array.isArray(lastMsg?.content)
          ? lastMsg.content.map((part) => part?.text ?? "").join("\n")
          : ""
      if (lastText.includes("<background-result")) {
        return textResponse(stream, model, "background result acknowledged")
      }
      calls.primary += 1
      phaseStep += 1
      primaryRequestsByPhase[phase].push(body)

      if (phase === "off") {
        if (phaseStep === 1) {
          return toolCallResponse(
            stream,
            model,
            "subagent",
            {
              agent: "general",
              description: "phase off task",
              prompt: "say ok",
              model: "fake/blocked-sub",
            },
            "call_off_sub",
          )
        }
        return textResponse(stream, model, "phase off done")
      }

      if (phase === "guarded") {
        if (phaseStep === 1) {
          // 第 1 步故意尝试调用不在白名单内的模型
          return toolCallResponse(
            stream,
            model,
            "subagent",
            {
              agent: "general",
              description: "disallowed attempt",
              prompt: "should be rejected",
              model: "fake/blocked-sub",
            },
            "call_guarded_bad",
          )
        }
        if (phaseStep === 2) {
          // 第 2 步收到拒绝错误与可用列表后，改传允许的模型重试
          return toolCallResponse(
            stream,
            model,
            "subagent",
            {
              agent: "general",
              description: "allowed retry",
              prompt: "should succeed",
              model: "fake/allowed-sub",
            },
            "call_guarded_ok",
          )
        }
        return textResponse(stream, model, "phase guarded done")
      }

      if (phase === "unchanged") {
        return textResponse(stream, model, "phase unchanged done")
      }

      if (phase === "updated") {
        if (phaseStep === 1) {
          return toolCallResponse(
            stream,
            model,
            "subagent",
            {
              agent: "general",
              description: "now allowed after update",
              prompt: "should succeed now",
              model: "fake/blocked-sub",
            },
            "call_updated_ok",
          )
        }
        return textResponse(stream, model, "phase updated done")
      }
    }

    return textResponse(stream, model, "fallback")
  },
})

const password = randomBytes(24).toString("base64url")
const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
const modelConfig = (name) => ({
  name,
  limit: { context: 1_000_000, output: 2_000 },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
})

const config = {
  compaction: { auto: false },
  plugins: [process.env.E2E_PLUGIN ?? repo],
  provider: {
    fake: {
      name: "Fake Guard",
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${fake.port}/v1`, apiKey: "test" },
      models: {
        "primary-model": modelConfig("Fake Primary"),
        "allowed-sub": modelConfig("Fake Allowed Sub"),
        "blocked-sub": modelConfig("Fake Blocked Sub"),
      },
    },
  },
}

const env = {
  ...process.env,
  HOME: root,
  USERPROFILE: root,
  OPENCODE_CONFIG_DIR: configDir,
  OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  OPENCODE_DB: join(root, "opencode.db"),
  OPENCODE_DISABLE_FILEWATCHER: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_PASSWORD: password,
  XDG_CACHE_HOME: join(root, "cache"),
  XDG_CONFIG_HOME: join(root, "xdg-config"),
  XDG_DATA_HOME: dataDir,
  XDG_STATE_HOME: join(root, "state"),
}

const opencode = process.env.OPENCODE_BIN ?? (process.platform === "win32" ? "opencode.cmd" : "opencode")
const server = Bun.spawn(
  process.platform === "win32"
    ? ["cmd.exe", "/d", "/s", "/c", `${opencode} serve --stdio --port 0 --print-logs`]
    : [opencode, "serve", "--stdio", "--port", "0", "--print-logs"],
  { cwd: projectDir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
)

let stdoutText = ""
let stderrText = ""

try {
  const stdoutReader = server.stdout.getReader()
  const stdoutDecoder = new TextDecoder()
  let port
  {
    let line = ""
    while (!line.includes("\n")) {
      const { value, done } = await stdoutReader.read()
      if (done) break
      line += stdoutDecoder.decode(value)
    }
    stdoutText += line
    port = new URL(JSON.parse(line).url).port
    console.log("isolated server:", port)
  }
  void (async () => {
    for (;;) {
      const { value, done } = await stdoutReader.read()
      if (done) return
      stdoutText += stdoutDecoder.decode(value)
    }
  })()
  void (async () => {
    const reader = server.stderr.getReader()
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      stderrText += decoder.decode(value)
    }
  })()

  const api = async (method, path, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: basic, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${await response.text()}`)
    const text = await response.text()
    const json = text.length === 0 ? undefined : JSON.parse(text)
    return json?.data ?? json
  }

  const waitForCount = async (readCount, target, label, timeoutMs = 15_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (readCount() >= target) return
      await Bun.sleep(50)
    }
    throw new Error(`timed out waiting for ${label}: got ${readCount()}, want ${target}`)
  }

  // ===== Phase 1：默认关闭 =====
  phase = "off"
  phaseStep = 0
  const offSession = await api("POST", "/api/session", {
    title: "e2e-guard-off",
    model: { providerID: "fake", id: "primary-model" },
  })
  const offSessionID = offSession.id ?? offSession.sessionID
  await api("POST", `/api/session/${offSessionID}/prompt`, { text: "run subagent while guard is off" })
  await api("POST", `/api/experimental/session/${offSessionID}/wait`)
  await waitForCount(() => calls.blockedSub, 1, "phase off blockedSub")
  await Bun.sleep(200)
  await api("POST", `/api/experimental/session/${offSessionID}/wait`)

  assert.equal(calls.blockedSub, 1, "guard OFF must allow any subagent model")
  assert.ok(primaryRequestsByPhase.off.length >= 1, "phase off should capture primary LLM request")
  assert.equal(
    extractText(primaryRequestsByPhase.off[0]).includes("[Subagent Model Policy"),
    false,
    "guard OFF must NOT inject any subagent policy text",
  )

  // ===== Phase 2：开启白名单 ["fake/allowed-sub"] =====
  await writeFile(
    toolkitConfigPath,
    `${JSON.stringify(
      {
        notification: { enabled: false },
        scheduling: { enabled: false },
        time: { enabled: false },
        subagentModelGuard: { enabled: true, allowedModels: ["fake/allowed-sub", "fake/delisted-sub"] },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )

  phase = "guarded"
  phaseStep = 0
  const guardedSession = await api("POST", "/api/session", {
    title: "e2e-guard-on",
    model: { providerID: "fake", id: "primary-model" },
  })
  const guardedSessionID = guardedSession.id ?? guardedSession.sessionID
  await api("POST", `/api/session/${guardedSessionID}/prompt`, { text: "spawn subagents with guard enabled" })
  await api("POST", `/api/experimental/session/${guardedSessionID}/wait`)
  await waitForCount(() => calls.allowedSub, 1, "phase guarded allowedSub")
  await Bun.sleep(200)
  await api("POST", `/api/experimental/session/${guardedSessionID}/wait`)

  assert.equal(calls.blockedSub, 1, "disallowed model fake/blocked-sub MUST be blocked before reaching provider")
  assert.equal(calls.allowedSub, 1, "allowed model fake/allowed-sub MUST succeed after retry")
  assert.ok(primaryRequestsByPhase.guarded.length >= 2, "guarded phase must have attempt + retry steps")

  // 验证前缀缓存安全：system prompt 未被篡改，策略声明只出现在尾部对话消息里
  assert.equal(
    extractSystemText(primaryRequestsByPhase.guarded[0]),
    extractSystemText(primaryRequestsByPhase.off[0]),
    "subagentModelGuard must NOT mutate system prompt (prompt cache safety)",
  )
  const firstGuardedText = extractText(primaryRequestsByPhase.guarded[0])
  assert.ok(
    firstGuardedText.includes("[Subagent Model Policy]") &&
      firstGuardedText.includes("fake/allowed-sub") &&
      firstGuardedText.includes("Removed unavailable models") &&
      firstGuardedText.includes("fake/delisted-sub"),
    "first guarded LLM request must contain initial tail policy notice and pruned delisted model",
  )

  // 验证第 2 步工具报错完整返回给主代理（包含被拒模型和允许列表）
  const retryText = extractText(primaryRequestsByPhase.guarded[1])
  assert.ok(
    retryText.includes("fake/blocked-sub") && retryText.includes("- fake/allowed-sub"),
    "rejected subagent tool call must return disallowed model & allowlist to primary agent",
  )

  // ===== Phase 3：白名单未变更的后续轮次，绝不重复注入 =====
  phase = "unchanged"
  phaseStep = 0
  await api("POST", `/api/session/${guardedSessionID}/prompt`, { text: "second turn with same allowlist" })
  await api("POST", `/api/experimental/session/${guardedSessionID}/wait`)

  // ===== Phase 4：会话中途新增允许模型，尾部追加更新声明并放行 =====
  await writeFile(
    toolkitConfigPath,
    `${JSON.stringify(
      {
        notification: { enabled: false },
        scheduling: { enabled: false },
        time: { enabled: false },
        subagentModelGuard: { enabled: true, allowedModels: ["fake/blocked-sub"] },
      },
      null,
      2,
    )}\n`,
    "utf8",
  )

  phase = "updated"
  phaseStep = 0
  await api("POST", `/api/session/${guardedSessionID}/prompt`, { text: "third turn after allowlist expanded" })
  await api("POST", `/api/experimental/session/${guardedSessionID}/wait`)
  await waitForCount(() => calls.blockedSub, 2, "phase updated blockedSub")
  await Bun.sleep(200)
  await api("POST", `/api/experimental/session/${guardedSessionID}/wait`)

  assert.equal(calls.blockedSub, 2, "expanded allowlist must now allow fake/blocked-sub")
  const updatedText = extractText(primaryRequestsByPhase.updated[0])
  assert.ok(
    updatedText.includes("[Subagent Model Policy Updated]") &&
      updatedText.includes("Removed:") &&
      updatedText.includes("fake/allowed-sub") &&
      updatedText.includes("Added:") &&
      updatedText.includes("fake/blocked-sub"),
    "mid-session allowlist update must append one updated tail policy notice describing removed & added models",
  )

  // 查库验证 synthetic 数量精确为：offSession=0, guardedSession=2（初始 1 条 + 更新 1 条）
  await Bun.sleep(300)
  const db = new Database(join(root, "opencode.db"), { readonly: true })
  const readGuardNotices = (sid) =>
    db
      .query("select data from session_message where session_id = ? and type = 'synthetic' order by seq")
      .all(sid)
      .map((row) => JSON.parse(String(row.data)))
      .filter((msg) => msg?.metadata?.subagentModelGuard === true)
  const offNotices = readGuardNotices(offSessionID)
  const guardedNotices = readGuardNotices(guardedSessionID)
  db.close()

  assert.equal(offNotices.length, 0, "off session must have 0 guard synthetic messages")
  assert.equal(guardedNotices.length, 2, `guarded session must have exactly 2 guard synthetic messages, got ${guardedNotices.length}`)

  console.log("calls:", calls)
  console.log("guard notices (off / guarded):", offNotices.length, "/", guardedNotices.length)
  console.log("case passed: real opencode subagent model guard E2E verified")
} catch (error) {
  await Bun.write(join(root, "stdout.log"), stdoutText).catch(() => undefined)
  await Bun.write(join(root, "stderr.log"), stderrText).catch(() => undefined)
  console.log("logs saved to:", root)
  throw error
} finally {
  server.kill()
  fake.stop(true)
  await rm(root, { recursive: true, force: true }).catch(() => undefined)
}
