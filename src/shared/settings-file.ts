import { readFile, stat } from "node:fs/promises"
import { resolve } from "node:path"
import { applyEdits, modify, parse, printParseErrorCode, type ParseError } from "jsonc-parser"

import { stripTrailingNulls, writeTextAtomic } from "./atomic-write.ts"
import { errorMessage, isNotFound, isRecord } from "./json.ts"
import { globalSerialRegistry, runSerial } from "./serial.ts"

const EDIT_CHAINS = globalSerialRegistry(Symbol.for("my-opencode-toolkit.settings-file.edit"))

/** 配置对象。 */
type ConfigValues = Record<string, unknown>

/** 单层读取错误。 */
type ConfigError = {
  readonly path: string
  readonly message: string
}

/** 多层合并结果。 */
type ConfigReadResult = {
  readonly values: ConfigValues
  readonly errors: readonly ConfigError[]
}

/** 写入结果。 */
type ConfigWriteResult = { readonly ok: true } | { readonly ok: false; readonly error: string }

function parseConfig(text: string, path: string): { readonly value?: ConfigValues; readonly error?: ConfigError } {
  const errors: ParseError[] = []
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true })
  const first = errors[0]
  if (first !== undefined) {
    return {
      error: {
        path,
        message: `JSONC parse error: ${printParseErrorCode(first.error)} at ${first.offset.toString()}`,
      },
    }
  }
  if (!isRecord(parsed)) return { error: { path, message: "config root must be a JSON object" } }
  return { value: parsed }
}

/**
 * 通用 JSONC AST 原子编辑辅助：前置校验 → 应用修改 → 后置内存校验 → 原子落盘。
 * 文件不存在时，若 `createIfMissing` 为 true 则以 `{}` 为底继续编辑，否则直接返回 ok。
 */
export async function editJsoncAtomic(
  path: string,
  edit: (text: string, parsed: ConfigValues) => string,
  options?: { readonly createIfMissing?: boolean },
): Promise<ConfigWriteResult> {
  return runSerial(EDIT_CHAINS, resolve(path), async () => {
    const read = await readConfigFile(path)
    if (read.error !== undefined) return { ok: false, error: read.error.message }
    if (read.text === undefined && options?.createIfMissing === false) return { ok: true }

    let nextText: string
    try {
      nextText = edit(read.text ?? "{}", read.value ?? {})
    } catch (error) {
      return { ok: false, error: errorMessage(error) }
    }
    if (read.text !== undefined && nextText === read.text) return { ok: true }
    const validated = parseConfig(nextText, path)
    if (validated.error !== undefined) return { ok: false, error: validated.error.message }
    return writeTextAtomic(path, nextText)
  })
}

async function readConfigFile(
  path: string,
): Promise<{ readonly value?: ConfigValues; readonly text?: string; readonly error?: ConfigError }> {
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if (isNotFound(error)) return { value: {} }
    return { error: { path, message: errorMessage(error) } }
  }
  const stripped = stripTrailingNulls(text)
  const parsed = parseConfig(stripped, path)
  return parsed.error !== undefined ? parsed : { ...parsed, text: stripped }
}

function isForbiddenKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype"
}

function mergeConfig(base: ConfigValues, next: ConfigValues): ConfigValues {
  const result: ConfigValues = {}
  for (const [key, value] of Object.entries(base)) {
    if (!isForbiddenKey(key)) result[key] = value
  }
  for (const [key, value] of Object.entries(next)) {
    if (isForbiddenKey(key)) continue
    const previous = Object.hasOwn(result, key) ? result[key] : undefined
    result[key] = isRecord(previous) && isRecord(value) ? mergeConfig(previous, value) : value
  }
  return result
}

/** 输入：低→高路径；输出：合并值 + 坏层错误。 */
export async function readMergedConfig(paths: readonly string[]): Promise<ConfigReadResult> {
  let values: ConfigValues = {}
  const errors: ConfigError[] = []
  for (const path of paths) {
    const read = await readConfigFile(path)
    if (read.error !== undefined) {
      errors.push(read.error)
      continue
    }
    if (read.value !== undefined) values = mergeConfig(values, read.value)
  }
  return { values, errors }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    return left.every((value, index) => deepEqual(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const keys = Object.keys(left)
    if (keys.length !== Object.keys(right).length) return false
    return keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  }
  return false
}

/** 输入：当前值 + 目标值；输出：只含变化键的补丁。 */
export function diffConfig(current: ConfigValues, next: ConfigValues): ConfigValues | undefined {
  const patch: ConfigValues = {}
  for (const [key, value] of Object.entries(next)) {
    if (isForbiddenKey(key)) continue
    const previous = Object.hasOwn(current, key) ? current[key] : undefined
    if (deepEqual(previous, value)) continue
    if (isRecord(previous) && isRecord(value)) {
      const nested = diffConfig(previous, value)
      if (nested !== undefined) patch[key] = nested
      continue
    }
    patch[key] = value
  }
  return Object.keys(patch).length === 0 ? undefined : patch
}

function flattenPatch(patch: ConfigValues, prefix: readonly string[] = []): { path: string[]; value: unknown }[] {
  const leaves: { path: string[]; value: unknown }[] = []
  for (const [key, value] of Object.entries(patch)) {
    const path = [...prefix, key]
    if (isRecord(value) && Object.keys(value).length > 0) {
      leaves.push(...flattenPatch(value, path))
      continue
    }
    leaves.push({ path, value })
  }
  return leaves
}

/** 输入：路径 + 补丁；输出：写入结果。预期：保留注释，解析失败不覆盖。 */
export async function writeConfigValues(path: string, patch: ConfigValues): Promise<ConfigWriteResult> {
  if (Object.keys(patch).length === 0) return { ok: true }
  return editJsoncAtomic(path, (text) => {
    let next = text
    for (const leaf of flattenPatch(patch)) {
      next = applyEdits(
        next,
        modify(next, leaf.path, leaf.value, {
          formattingOptions: { insertSpaces: true, tabSize: 2 },
        }),
      )
    }
    return next
  })
}

/**
 * 输入：低→高路径。
 * 输出：最近一个「存在且能解析」的文件；没有可写的就回退到全局路径。
 * 预期：写目标不能只看「文件存在」——坏掉的 JSONC 层会让保存永远失败，
 *       而写到下层本来就能生效，没必要卡死。
 */
export async function nearestExistingConfig(paths: readonly string[]): Promise<string | undefined> {
  for (let index = paths.length - 1; index >= 0; index -= 1) {
    const path = paths[index]
    if (path === undefined) continue
    try {
      await stat(path)
    } catch {
      continue
    }
    const read = await readConfigFile(path)
    // 解析失败：跳过这一层，继续往更低的层找。
    if (read.error === undefined) return path
  }
  return paths[0]
}
