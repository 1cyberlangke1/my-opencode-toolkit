/**
 * 隔离 OpenCode 服务端 E2E 公共底座。
 *
 * 提供：
 *   - 临时 XDG/HOME/DB/config 目录隔离与清理
 *   - OpenAI-compatible 假响应 / SSE 分片 / 工具调用构造器
 *   - `opencode serve --stdio --port 0 --print-logs` 启动、就绪握手、日志收集与 authenticated `api()` / `apiJson()`
 *   - 隔离 SQLite 插件 KV 读取器 `readPluginKv()`
 */

import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { Database } from "bun:sqlite"

/** 创建隔离临时目录集合。 */
export async function createIsolatedEnv(prefix = "opencode-e2e-") {
  const root = await mkdtemp(join(tmpdir(), prefix))
  const configDir = join(root, "config")
  const dataDir = join(root, "data")
  const cacheDir = join(root, "cache")
  const stateDir = join(root, "state")
  const xdgConfigDir = join(root, "xdg-config")
  const projectDir = join(root, "workspace")
  for (const dir of [configDir, dataDir, cacheDir, stateDir, xdgConfigDir, projectDir]) {
    await mkdir(dir, { recursive: true })
  }
  return {
    root,
    configDir,
    dataDir,
    cacheDir,
    stateDir,
    xdgConfigDir,
    projectDir,
    dbPath: join(root, "opencode.db"),
  }
}

/** 构造一条 OpenAI chat.completion JSON 响应。 */
export function openAiJsonResponse({
  id = "chatcmpl-e2e",
  model = "fake",
  content = "ok",
  finishReason = "stop",
  usage = { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  toolCalls,
} = {}) {
  const message =
    toolCalls !== undefined
      ? { role: "assistant", content: content ?? null, tool_calls: toolCalls }
      : { role: "assistant", content }
  return Response.json({
    id,
    object: "chat.completion",
    created: 0,
    model,
    choices: [{ index: 0, message, finish_reason: finishReason }],
    usage,
  })
}

/** 构造 OpenAI chat.completion.chunk SSE 流式文本响应。 */
export function openAiSseResponse({
  id = "chatcmpl-e2e",
  model = "fake",
  content = "ok",
  usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
} = {}) {
  const chunk = (delta, finish, extraUsage) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(extraUsage === undefined ? {} : { usage: extraUsage }),
    })}\n\n`
  return new Response(
    `${chunk({ role: "assistant", content }, null)}${chunk({}, "stop", usage)}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" }, status: 200 },
  )
}

/** 按 `stream` 标志自动返回 SSE 或 JSON 文本响应。 */
export function openAiTextResponse({ stream = false, ...options } = {}) {
  return stream ? openAiSseResponse(options) : openAiJsonResponse(options)
}

/** 按 `stream` 标志自动返回 SSE 或 JSON 工具调用响应。 */
export function openAiToolCallResponse({
  stream = false,
  id = "chatcmpl-e2e",
  model = "fake",
  name,
  args = {},
  callID = "call_e2e",
  usage = { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
  trailingStopChunk = false,
} = {}) {
  const serializedArgs = typeof args === "string" ? args : JSON.stringify(args)
  if (!stream) {
    return openAiJsonResponse({
      id,
      model,
      content: null,
      finishReason: "tool_calls",
      usage,
      toolCalls: [{ id: callID, type: "function", function: { name, arguments: serializedArgs } }],
    })
  }
  const chunk = (delta, finish, extraUsage) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created: 0,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(extraUsage === undefined ? {} : { usage: extraUsage }),
    })}\n\n`
  const sse =
    chunk({ role: "assistant", tool_calls: [{ index: 0, id: callID, function: { name, arguments: "" } }] }, null) +
    chunk({ tool_calls: [{ index: 0, function: { arguments: serializedArgs } }] }, null) +
    (trailingStopChunk
      ? chunk({}, "tool_calls") + chunk({}, "stop", usage)
      : chunk({}, "tool_calls", usage)) +
    "data: [DONE]\n\n"
  return new Response(sse, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    status: 200,
  })
}

/** 轮询条件直到成立或超时。 */
export async function waitFor(predicate, timeoutMs, label, intervalMs = 50) {
  const started = Date.now()
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`)
    await Bun.sleep(intervalMs)
  }
}

/** 启动带 `/v1/models` 与 `/v1/chat/completions` 路由的本地假 OpenAI 服务。 */
export function createFakeOpenAiServer({ models = ["fake"], onChat } = {}) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/v1/models") {
        return Response.json({ object: "list", data: models.map((id) => ({ id, object: "model" })) })
      }
      if (url.pathname !== "/v1/chat/completions" || request.method !== "POST") {
        return new Response("not found", { status: 404 })
      }
      const body = await request.json()
      return onChat(body, request)
    },
  })
}

/** 从隔离 SQLite 数据库读取插件 KV 存储项（JSON 自动解析，不存在返回 undefined）。 */
export function readPluginKv(dbPath, pluginName, suffix) {
  const pluginHex = Array.from(pluginName)
    .map((char) => (char.codePointAt(0) ?? 0).toString(16).padStart(4, "0"))
    .join("")
  const db = new Database(dbPath, { readonly: true })
  try {
    const row = db.query("select value from kv where key = ?").get(`plugin:${pluginHex}:${suffix}`)
    return typeof row?.value === "string" ? JSON.parse(row.value) : undefined
  } finally {
    db.close()
  }
}

/**
 * 启动隔离的 OpenCode server，返回 `{ port, url, basic, password, server, api, apiJson, rpc, waitForRpc, getLogs, cleanup }`。
 * 调用方在 `finally` 中调用 `cleanup()` 即可同时停掉 server、可选 `fakeServer` 并删除临时目录。
 */
export async function startIsolatedOpencodeServer({
  dirs,
  config,
  cwd = dirs.projectDir,
  extraEnv = {},
  fakeServer,
  mirrorStderr = false,
}) {
  const password = randomBytes(24).toString("base64url")
  const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
  const isWindows = process.platform === "win32"
  const opencode = process.env.OPENCODE_BIN ?? (isWindows ? "opencode.cmd" : "opencode")

  const env = {
    ...process.env,
    HOME: dirs.root,
    USERPROFILE: dirs.root,
    OPENCODE_CONFIG_DIR: dirs.configDir,
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_DB: dirs.dbPath,
    OPENCODE_DISABLE_FILEWATCHER: "true",
    OPENCODE_DISABLE_MODELS_FETCH: "true",
    OPENCODE_PASSWORD: password,
    XDG_CACHE_HOME: dirs.cacheDir,
    XDG_CONFIG_HOME: dirs.xdgConfigDir,
    XDG_DATA_HOME: dirs.dataDir,
    XDG_STATE_HOME: dirs.stateDir,
    PWD: cwd,
    ...extraEnv,
  }

  const winBin = /\s/.test(opencode) ? `"${opencode}"` : opencode
  const server = Bun.spawn(
    isWindows
      ? ["cmd.exe", "/d", "/s", "/c", `${winBin} serve --stdio --port 0 --print-logs`]
      : [opencode, "serve", "--stdio", "--port", "0", "--print-logs"],
    { cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  )

  let stdoutText = ""
  let stderrText = ""
  const stderrReader = server.stderr.getReader()
  const drainStderr = (async () => {
    const decoder = new TextDecoder()
    for (;;) {
      const { value, done } = await stderrReader.read()
      if (done) return
      const text = decoder.decode(value)
      stderrText += text
      if (mirrorStderr) process.stderr.write(text)
    }
  })()
  void drainStderr

  const stdoutReader = server.stdout.getReader()
  const cleanup = async () => {
    try { await stderrReader.cancel() } catch { /* best effort */ }
    try { await stdoutReader.cancel() } catch { /* best effort */ }
    try {
      if (isWindows) {
        Bun.spawnSync(["taskkill", "/PID", String(server.pid), "/T", "/F"], { stdout: "ignore", stderr: "ignore" })
      } else {
        server.kill()
      }
      await Promise.race([server.exited.catch(() => undefined), Bun.sleep(1500)])
    } catch {
      // best effort
    }
    try {
      fakeServer?.stop(true)
    } catch {
      // best effort
    }
    await rm(dirs.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)
  }

  try {
    const decoder = new TextDecoder()
    let line = ""
    while (!line.includes("\n")) {
      const { value, done } = await stdoutReader.read()
      if (done) break
      line += decoder.decode(value)
    }
    stdoutText += line
    const firstLine = line.split("\n")[0] ?? ""
    let ready
    try {
      ready = JSON.parse(firstLine)
    } catch (error) {
      throw new Error(
        `Failed to parse server startup JSON: ${firstLine || "(empty)"}\nstderr:\n${stderrText.slice(-2000)}`,
        { cause: error },
      )
    }
    const url = ready.url
    const port = new URL(url).port

    void (async () => {
      for (;;) {
        const { value, done } = await stdoutReader.read()
        if (done) return
        stdoutText += decoder.decode(value)
      }
    })()

    const api = async (method, path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
          authorization: basic,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
      const text = await response.text()
      let data
      try {
        data = text.length > 0 ? JSON.parse(text) : undefined
      } catch {
        data = text
      }
      return { ok: response.ok, status: response.status, data, text }
    }

    const apiJson = async (method, path, body) => {
      const res = await api(method, path, body)
      if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${res.text}`)
      return res.data?.data ?? res.data
    }

    const rpc = async (pluginId, method, input = {}, directory = cwd) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/rpc/${pluginId}/${method}`, {
        method: "POST",
        headers: {
          authorization: basic,
          "content-type": "application/json",
          "x-opencode-directory": directory,
        },
        body: JSON.stringify({ input }),
      })
      if (!response.ok) {
        const text = await response.text()
        throw new Error(`RPC ${pluginId}/${method} failed: ${response.status} ${text}`)
      }
      const json = await response.json()
      return json.output ?? json.data ?? json
    }

    const waitForRpc = async (pluginId, method, directory = cwd, maxAttempts = 100) => {
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const response = await fetch(`http://127.0.0.1:${port}/api/rpc/${pluginId}/${method}`, {
          method: "POST",
          headers: {
            authorization: basic,
            "content-type": "application/json",
            "x-opencode-directory": directory,
          },
          body: JSON.stringify({ input: {} }),
        })
        if (response.ok) return
        const text = await response.text()
        if (!text.includes("rpc.unavailable")) {
          throw new Error(`${method} failed: ${response.status} ${text}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error(`${method} RPC did not become available`)
    }

    const getLogs = () => ({ stdout: stdoutText, stderr: stderrText })

    return { url, port, basic, password, server, api, apiJson, rpc, waitForRpc, getLogs, cleanup }
  } catch (error) {
    await cleanup()
    throw error
  }
}

/** 构造连接到本地假 OpenAI 服务的标准 provider 配置。 */
export function fakeOpenAiConfig({ port, name = "Fake", contextLimit = 1_000_000, outputLimit = 2_000, modelName = "Fake" }) {
  return {
    fake: {
      name,
      npm: "@ai-sdk/openai-compatible",
      options: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "test" },
      models: {
        fake: {
          name: modelName,
          limit: { context: contextLimit, output: outputLimit },
          capabilities: { tools: true, input: ["text"], output: ["text"] },
        },
      },
    },
  }
}

/** 封装带错误上下文与 data/output 解包的 api() 调用器。 */
export function createApiData(srv) {
  return async (method, path, body) => {
    const res = await srv.api(method, path, body)
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${res.text}`)
    return res.data?.output ?? res.data?.data ?? res.data
  }
}

