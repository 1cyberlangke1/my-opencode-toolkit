import { spawn } from "node:child_process"
import type { Readable } from "node:stream"
import { stripVTControlCharacters } from "node:util"

import { setBounded } from "./bounded.ts"
import { truncate } from "./format.ts"
import { capTimerDelay } from "./timer.ts"
import { PLUGIN_PACKAGE, PLUGIN_VERSION } from "./version.ts"

/** registry 查询超时；超时后按“无法检查更新”处理。 */
const UPDATE_CHECK_TIMEOUT_MS = 8_000

/** registry 默认地址；e2e 可用 MY_OPENCODE_TOOLKIT_REGISTRY_URL 指向本地假 registry。 */
const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org"
const REGISTRY_URL_ENV = "MY_OPENCODE_TOOLKIT_REGISTRY_URL"
const OPENCODE_COMMAND = "opencode"
// 固定参数里只有一个包名常量，不拼接任何用户输入。
const UPDATE_ARGS = ["plugin", "update", PLUGIN_PACKAGE] as const

/** 输入：URL 与请求参数；输出：registry 响应。测试可注入避免真实网络。 */
type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 检查结果。`failed` 的 reason 只用于测试与排查，不直接展示给用户。 */
export type UpdateCheckResult =
  | { readonly kind: "up-to-date"; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly kind: "update-available"; readonly currentVersion: string; readonly latestVersion: string }
  | { readonly kind: "failed"; readonly reason: "network" | "response" | "json" | "version" }

/** 更新执行结果；失败时也带上可直接执行的命令。 */
export type UpdateStartResult =
  | { readonly ok: true; readonly command: string }
  | { readonly ok: false; readonly command: string }

/** 更新进度回调；只接收已经去掉 ANSI 控制符的非空文本行。 */
export type UpdateProgress = (line: string) => void

/** 自动检查结果缓存时长；手动“重新检查”会显式绕过。 */
const UPDATE_CACHE_TTL_MS = 60_000

/** 按 fetcher 隔离的检查结果与在途请求，避免测试/自定义 fetcher 串味。 */
const updateCaches = new WeakMap<FetchLike, Map<string, { readonly at: number; readonly result: UpdateCheckResult }>>()
const updateInflight = new WeakMap<FetchLike, Map<string, Promise<UpdateCheckResult>>>()

/** 最小子进程形状；测试可用它注入 stdout/stderr 与完成事件。 */
export type SpawnedProcess = {
  readonly stdout: Readable | null
  readonly stderr: Readable | null
  onError(listener: (error: Error) => void): void
  onClose(listener: (code: number | null) => void): void
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: {
    readonly stdio: ["ignore", "pipe", "pipe"]
    readonly detached: boolean
    readonly shell: boolean
    readonly windowsHide: boolean
  },
) => SpawnedProcess

/**
 * 输入：可选显式地址与环境来源。
 * 输出：可用的 registry 根地址。
 * 预期：显式值优先，其次环境覆盖；只接受 http/https，异常值回退官方地址。
 */
function registryBaseUrl(
  explicit?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const candidate =
    [explicit, env[REGISTRY_URL_ENV]]
      .map((value) => value?.trim())
      .find((value) => value !== undefined && value.length > 0) ?? DEFAULT_REGISTRY_URL
  try {
    const url = new URL(candidate)
    return url.protocol === "http:" || url.protocol === "https:"
      ? candidate.replace(/\/+$/, "")
      : DEFAULT_REGISTRY_URL
  } catch {
    return DEFAULT_REGISTRY_URL
  }
}

/**
 * 输入：可选的当前版本、包名、fetch 实现与超时。
 * 输出：已是最新 / 发现新版本 / 失败。
 * 预期：网络、HTTP、JSON、版本字段异常一律收敛成 `failed`，不抛异常、不泄露原始错误；
 *       版本按数字段比较，本地领先 registry 也算已是最新。
 */
export async function checkLatestVersion(
  options: {
    readonly currentVersion?: string
    readonly packageName?: string
    readonly fetcher?: FetchLike
    readonly timeoutMs?: number
    readonly registryUrl?: string
    readonly fresh?: boolean
  } = {},
): Promise<UpdateCheckResult> {
  const currentVersion = options.currentVersion ?? PLUGIN_VERSION
  const current = parseVersion(currentVersion)
  if (current === undefined) return { kind: "failed", reason: "version" }

  const packageName = options.packageName ?? PLUGIN_PACKAGE
  const url = `${registryBaseUrl(options.registryUrl)}/${encodeURIComponent(packageName)}/latest`
  const fetcher: FetchLike = options.fetcher ?? fetch
  const key = `${url}|${currentVersion}`
  const cache = cacheFor(updateCaches, fetcher)
  const cached = cache.get(key)
  const cacheAge = cached === undefined ? -1 : Date.now() - cached.at
  if (options.fresh !== true && cached !== undefined && cacheAge >= 0 && cacheAge < UPDATE_CACHE_TTL_MS) {
    return cached.result
  }
  const inflightMap = cacheFor(updateInflight, fetcher)
  const pending = inflightMap.get(key)
  if (pending !== undefined) return pending

  const task = runUpdateCheck({
    fetcher,
    url,
    currentVersion,
    current,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  })
    .then((result) => {
      if (result.kind !== "failed") setBounded(cache, key, { at: Date.now(), result }, 32)
      return result
    })
    .finally(() => {
      inflightMap.delete(key)
    })
  inflightMap.set(key, task)
  return task
}

/** 输入：按 fetcher 隔离的注册表 + fetcher；输出：该 fetcher 的 key 表。 */
function cacheFor<T>(
  registry: WeakMap<FetchLike, Map<string, T>>,
  fetcher: FetchLike,
): Map<string, T> {
  let map = registry.get(fetcher)
  if (map === undefined) {
    map = new Map<string, T>()
    registry.set(fetcher, map)
  }
  return map
}

/** 输入：已解析参数；输出：一次真实的 registry 检查结果。 */
async function runUpdateCheck(input: {
  readonly fetcher: FetchLike
  readonly url: string
  readonly currentVersion: string
  readonly current: ParsedVersion
  readonly timeoutMs?: number
}): Promise<UpdateCheckResult> {
  const { currentVersion, current } = input
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const rawTimeout = input.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS
  const timeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout > 0 ? capTimerDelay(rawTimeout) : UPDATE_CHECK_TIMEOUT_MS
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error("update check timed out"))
    }, timeoutMs)
  })

  try {
    let response: Response
    try {
      response = await Promise.race([
        input.fetcher(input.url, {
          signal: controller.signal,
          headers: { accept: "application/json" },
        }),
        timeout,
      ])
    } catch {
      return { kind: "failed", reason: "network" }
    }
    if (!response.ok) return { kind: "failed", reason: "response" }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      return { kind: "failed", reason: "json" }
    }

    const rawVersion =
      typeof payload === "object" && payload !== null
        ? (payload as Record<string, unknown>)["version"]
        : undefined
    const latestVersion =
      typeof rawVersion === "string" && rawVersion.trim() !== "" ? rawVersion.trim() : undefined
    const latest = latestVersion === undefined ? undefined : parseVersion(latestVersion)
    if (latestVersion === undefined || latest === undefined) {
      return { kind: "failed", reason: "version" }
    }

    return compareVersions(latest, current) > 0
      ? { kind: "update-available", currentVersion, latestVersion }
      : { kind: "up-to-date", currentVersion, latestVersion }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

type ParsedVersion = {
  readonly numbers: readonly number[]
  readonly prerelease: readonly string[]
}

/**
 * 输入：版本字符串。
 * 输出：数字段数组与可选预发布段；不是 `x.y.z` 形态时返回 undefined。
 * 预期：按 SemVer 2.0.0 规则忽略 `+build`、保留 `-pre` 参与比较，不引入 semver 依赖。
 */
function parseVersion(value: string): ParsedVersion | undefined {
  const withoutBuild = value.trim().replace(/^v/i, "").split("+", 1)[0] ?? ""
  const dash = withoutBuild.indexOf("-")
  const core = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild
  const preRaw = dash >= 0 ? withoutBuild.slice(dash + 1) : ""
  const parts = core.split(".")
  if (parts.length !== 3 || !parts.every((part) => /^\d+$/.test(part))) return undefined
  const numbers = parts.map((part) => Number.parseInt(part, 10))
  if (!numbers.every(Number.isSafeInteger)) return undefined
  let prerelease: string[] = []
  if (dash >= 0) {
    if (preRaw.length === 0) return undefined
    const segs = preRaw.split(".")
    if (!segs.every((p) => /^[0-9A-Za-z-]+$/.test(p))) return undefined
    prerelease = segs
  }
  return { numbers, prerelease }
}

/** 输入：两个已解析版本；输出：正数表示 a 更新。预期：遵循 SemVer 2.0.0，正式版高于同号预发布版。 */
function compareVersions(a: ParsedVersion, b: ParsedVersion): number {
  const length = Math.max(a.numbers.length, b.numbers.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (a.numbers[index] ?? 0) - (b.numbers[index] ?? 0)
    if (diff !== 0) return diff
  }
  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1
  const preLen = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < preLen; i += 1) {
    const left = aPre[i]
    const right = bPre[i]
    if (left === undefined) return -1
    if (right === undefined) return 1
    if (left === right) continue
    const leftNum = /^\d+$/.test(left)
    const rightNum = /^\d+$/.test(right)
    if (leftNum && rightNum) {
      const diff = BigInt(left) - BigInt(right)
      if (diff !== 0n) return diff < 0n ? -1 : 1
      continue
    }
    if (leftNum) return -1
    if (rightNum) return 1
    return left < right ? -1 : 1
  }
  return 0
}

/** 输入：无；输出：失败提示里展示的固定命令。 */
export function updateCommandLine(): string {
  return `${OPENCODE_COMMAND} ${UPDATE_ARGS.join(" ")}`
}

/**
 * 输入：可选的假 spawn 与进度回调。
 * 输出：更新命令结束后的成功/失败结果。
 * 预期：只运行 `opencode plugin update <固定包名>`；stdout/stderr 按行去 ANSI 后报告；
 *       不读取 stdin、不创建可见控制台，同步抛错或异步 error 都返回失败与可执行命令。
 */
export function startUpdate(
  options: { readonly spawn?: SpawnLike; readonly onProgress?: UpdateProgress } = {},
): Promise<UpdateStartResult> {
  const command = updateCommandLine()
  const spawnProcess: SpawnLike =
    options.spawn ??
    ((program, args, spawnOptions) => {
      const child = spawn(program, args, spawnOptions)
      return {
        stdout: child.stdout,
        stderr: child.stderr,
        onError(listener) {
          child.once("error", listener)
        },
        onClose(listener) {
          child.once("close", (code) => {
            listener(code)
          })
        },
      }
    })

  return new Promise((resolve) => {
    let settled = false
    const flush: (() => void)[] = []
    const finish = (result: UpdateStartResult): void => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const emit = (line: string): void => {
      const text = truncate(stripVTControlCharacters(line).replace(/\s+/g, " ").trim(), 240, 3)
      if (text === "") return
      try {
        options.onProgress?.(text)
      } catch {
        // UI 回调失败不能中断已经开始的更新。
      }
    }
    const consume = (stream: Readable | null): void => {
      if (stream === null) return
      const decoder = new TextDecoder()
      let pending = ""
      const drain = (final: boolean): void => {
        pending += final ? decoder.decode() : ""
        const lines = pending.split(/\r\n|\r|\n/)
        pending = final ? "" : (lines.pop() ?? "")
        for (const line of lines) emit(line)
      }
      stream.on("data", (chunk: Buffer | string) => {
        pending += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
        drain(false)
      })
      stream.on("end", () => {
        drain(true)
      })
      stream.on("error", () => {
        drain(true)
      })
      flush.push(() => {
        drain(true)
      })
    }

    try {
      const child = spawnProcess(OPENCODE_COMMAND, UPDATE_ARGS, {
        stdio: ["ignore", "pipe", "pipe"],
        // Windows 的 detached 会创建独立控制台，可能闪出 cmd 窗口。
        detached: process.platform !== "win32",
        // Windows 上 opencode 通常是 .cmd，必须交给 shell 才能解析。
        shell: process.platform === "win32",
        windowsHide: true,
      })
      consume(child.stdout)
      consume(child.stderr)
      child.onError(() => {
        finish({ ok: false, command })
      })
      child.onClose((code) => {
        for (const done of flush) done()
        finish({ ok: code === 0, command })
      })
    } catch {
      finish({ ok: false, command })
    }
  })
}
