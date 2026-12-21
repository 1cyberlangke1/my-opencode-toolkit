#!/usr/bin/env bun
/**
 * 验证 time.enabled 且每 intervalSteps=2 步注入一条合成时间消息，并真切到达模型请求。
 * 用法：bun scripts/e2e-time.mjs
 */

import { strict as assert } from "node:assert"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { Database } from "bun:sqlite"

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
const dirs = await createIsolatedEnv("opencode-e2e-time-")
await writeFile(
  join(dirs.configDir, "my-opencode-toolkit.json"),
  `${JSON.stringify({ time: { enabled: true, mode: "steps", intervalSteps: 2 } }, null, 2)}\n`,
  "utf8",
)

let served = 0
const capturedRequests = []

const fake = createFakeOpenAiServer({
  onChat: (body) => {
    served += 1
    capturedRequests.push(body)
    const content = `reply ${served}`
    const usage = { prompt_tokens: 100, completion_tokens: 1, total_tokens: 101 }
    return body?.stream === true
      ? openAiSseResponse({ id: "chatcmpl-time", content, usage })
      : openAiJsonResponse({ id: "chatcmpl-time", content, usage })
  },
})

const config = {
  compaction: { auto: false },
  plugins: [process.env.E2E_PLUGIN ?? repo],
  provider: fakeOpenAiConfig({ port: fake.port, name: "Fake Time" }),
}

const srv = await startIsolatedOpencodeServer({ dirs, config, fakeServer: fake })
const apiData = createApiData(srv)

try {
  console.log("isolated server:", srv.port)
  const created = await apiData("POST", "/api/session", {
    title: "e2e-time",
    model: { providerID: "fake", id: "fake" },
  })
  const sessionID = created.id ?? created.sessionID
  assert.ok(sessionID, "session id missing")

  for (let i = 1; i <= 6; i++) {
    await apiData("POST", `/api/session/${sessionID}/prompt`, { text: `message ${i}` })
    await apiData("POST", `/api/experimental/session/${sessionID}/wait`)
  }
  const readPulses = () => {
    const db = new Database(dirs.dbPath, { readonly: true })
    try {
      return db
        .query("select data from session_message where session_id = ? and type = 'synthetic' order by seq")
        .all(sessionID)
        .map((row) => JSON.parse(String(row.data)))
        .filter((message) => message?.metadata?.timePulse === true)
    } finally {
      db.close()
    }
  }
  let pulses = readPulses()
  const dbDeadline = Date.now() + 5_000
  while (pulses.length < 2 && Date.now() < dbDeadline) {
    await Bun.sleep(50)
    pulses = readPulses()
  }
  assert.equal(pulses.length, 2, `expected exactly 2 time pulses in DB, got ${pulses.length}`)
  for (const pulse of pulses) {
    assert.equal(pulse.text, `${pulse.description}\n`, "time pulse text must end with newline and match description")
    assert.match(pulse.description, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]$/, `unexpected time description: ${pulse.description}`)
  }

  assert.equal(capturedRequests.length, 6, `expected exactly 6 LLM requests, got ${capturedRequests.length}`)
  const requestText = (req) => {
    const messages = Array.isArray(req?.messages) ? req.messages : []
    return messages
      .map((m) => {
        if (typeof m.content === "string") return m.content
        if (Array.isArray(m.content)) return m.content.map((p) => p.text ?? "").join("\n")
        return ""
      })
      .join("\n")
  }

  const timeRegex = /\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\]/g
  assert.equal(requestText(capturedRequests[0]).match(timeRegex), null, "request 1 must not contain time pulse")
  assert.equal(requestText(capturedRequests[1]).match(timeRegex), null, "request 2 must not contain time pulse")

  const req3Matches = requestText(capturedRequests[2]).match(timeRegex)
  assert.ok(req3Matches && req3Matches.length === 1, `request 3 must contain exactly 1 time pulse, got ${req3Matches?.length}`)
  assert.equal(req3Matches[0], pulses[0].description, "request 3 must contain the exact time pulse string")
  assert.ok(requestText(capturedRequests[2]).includes(`${pulses[0].description}\n`), "time pulse must be followed by newline")

  assert.equal(requestText(capturedRequests[3]).match(timeRegex)?.length, 1, "request 4 must only contain pulse 1")
  assert.equal(requestText(capturedRequests[4]).match(timeRegex)?.length, 1, "request 5 must only contain pulse 1")

  const req6Matches = requestText(capturedRequests[5]).match(timeRegex)
  assert.ok(req6Matches && req6Matches.length === 2, `request 6 must contain 2 time pulses, got ${req6Matches?.length}`)
  assert.equal(req6Matches[1], pulses[1].description, "request 6 must contain pulse 2 string")
  assert.ok(requestText(capturedRequests[5]).includes(`${pulses[1].description}\n`), "pulse 2 must be followed by newline")

  console.log("served:", served, "time pulses:", pulses.length)
  console.log("case passed: LLM requests received exact time pulses at correct turns with zero ghost calls")
} finally {
  await srv.cleanup()
}
