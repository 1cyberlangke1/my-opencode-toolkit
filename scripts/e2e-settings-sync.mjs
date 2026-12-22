#!/usr/bin/env bun
/**
 * 验证外部进程/编辑器修改配置文件时，OpenCode 服务端能实时感知并自动更新设置。
 * 用法：bun scripts/e2e-settings-sync.mjs
 */

import { strict as assert } from "node:assert"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  createFakeOpenAiServer,
  createIsolatedEnv,
  fakeOpenAiConfig,
  openAiJsonResponse,
  startIsolatedOpencodeServer,
} from "./lib/real-server-e2e.mjs"

const repo = process.cwd()
const dirs = await createIsolatedEnv("opencode-tk-e2e-sync-")

const fake = createFakeOpenAiServer({
  onChat: () => openAiJsonResponse({ id: "chatcmpl-sync" }),
})

const config = {
  plugins: [{ package: repo }],
  provider: fakeOpenAiConfig({ port: fake.port, contextLimit: 100_000 }),
}

const globalConfigFile = join(dirs.configDir, "my-opencode-toolkit.json")
await writeFile(
  globalConfigFile,
  JSON.stringify({ lang: "auto", scheduling: { enabled: true } }, null, 2),
  "utf8",
)

const srv = await startIsolatedOpencodeServer({ dirs, config, fakeServer: fake })
try {
  console.log("isolated server online:", srv.url)
  await srv.waitForRpc("my-opencode-toolkit", "settingsGet")

  const initial = await srv.rpc("my-opencode-toolkit", "settingsGet")
  assert.equal(initial.lang, "auto", "initial lang should be auto")
  assert.equal(initial.scheduling.enabled, true, "initial scheduling should be true")
  assert.equal(initial.commitAttribution.enabled, true, "commit attribution should default to enabled")
  assert.equal(initial.commitAttribution.rules.length, 37, "default commit attribution rules should only import LLM identities")
  console.log("case 1 passed: initial settings loaded")

  const waitForSettings = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    let latest
    while (Date.now() < deadline) {
      latest = await srv.rpc("my-opencode-toolkit", "settingsGet")
      if (predicate(latest)) return latest
      await Bun.sleep(50)
    }
    throw new Error(`timed out waiting for ${label}: ${JSON.stringify(latest)}`)
  }

  await writeFile(
    globalConfigFile,
    JSON.stringify({ lang: "zh", scheduling: { enabled: false } }, null, 2),
    "utf8",
  )
  const afterGlobalChange = await waitForSettings(
    (s) => s.lang === "zh" && s.scheduling?.enabled === false,
    "global config sync",
  )
  assert.equal(afterGlobalChange.lang, "zh", "external global config modification must update lang to zh")
  assert.equal(afterGlobalChange.scheduling.enabled, false, "external global config modification must update scheduling.enabled to false")
  console.log("case 2 passed: external global config modification synced")

  const projectOpencodeDir = join(dirs.projectDir, ".opencode")
  await mkdir(projectOpencodeDir, { recursive: true })
  await writeFile(
    join(projectOpencodeDir, "my-opencode-toolkit.json"),
    JSON.stringify({ lang: "en" }, null, 2),
    "utf8",
  )
  const afterProjectChange = await waitForSettings(
    (s) => s.lang === "en",
    "project config sync",
  )
  assert.equal(afterProjectChange.lang, "en", "project config must override global lang to en")
  assert.equal(afterProjectChange.scheduling.enabled, false, "unspecified fields in project config must inherit global")
  console.log("case 3 passed: project layer config creation synced and merged")

  const customAttribution = {
    ...afterProjectChange.commitAttribution,
    mainTemplate: "opencode-{model}-meow",
    subagentTemplate: "subagent-{model}",
    rules: [{ keywords: ["deepseek", "hy"], email: "custom@example.com" }],
  }
  const setResult = await srv.rpc("my-opencode-toolkit", "settingsSet", {
    ...afterProjectChange,
    lang: "zh",
    commitAttribution: customAttribution,
  })
  assert.equal(setResult.lang, "zh", "settingsSet should return updated settings")
  assert.equal(setResult.commitAttribution.mainTemplate, "opencode-{model}-meow")
  assert.deepEqual(setResult.commitAttribution.rules, customAttribution.rules)

  const afterSet = await srv.rpc("my-opencode-toolkit", "settingsGet")
  assert.equal(afterSet.lang, "zh", "settingsSet must be immediately visible")
  assert.equal(afterSet.commitAttribution.subagentTemplate, "subagent-{model}")
  assert.deepEqual(afterSet.commitAttribution.rules, customAttribution.rules)
  console.log("case 4 passed: internal settingsSet works seamlessly with watcher")
  console.log("all tk settings sync e2e cases passed successfully!")
} finally {
  await srv.cleanup()
}
