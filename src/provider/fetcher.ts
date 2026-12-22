import { asRecord, errorMessage } from "../shared/json.ts"

/**
 * 远端提供商 /v1/models 接口拉取器。
 */

/**
 * 请求提供商端点的 /models 路径，提取可用的模型 ID 清单。
 *
 * 输入：提供商 Base URL、可选 API Key。
 * 输出：提取到的模型 ID 数组，或错误信息。
 * 预期：
 *   1. 自动拼接 /models 路径（若 URL 尚未包含）。
 *   2. 携带 Authorization Bearer 头（若提供了 Key）。
 *   3. 兼容 OpenAI 的 { data: [{ id }] }、Ollama 的 { models: [{ name }] } 以及直接数组格式。
 *   4. 超时 10 秒防卡死。
 */
export async function fetchRemoteModels(
  baseURL: string,
  apiKey?: string,
): Promise<{ readonly ok: true; readonly modelIDs: string[] } | { readonly ok: false; readonly error: string }> {
  try {
    const raw = baseURL.trim()
    if (raw.length === 0) return { ok: false, error: "Empty baseURL" }
    const clean = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`
    let parsedUrl: URL
    try {
      parsedUrl = new URL(clean)
    } catch {
      return { ok: false, error: "Invalid baseURL" }
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      return { ok: false, error: `Unsupported protocol: ${parsedUrl.protocol}` }
    }
    const trimmedPath = parsedUrl.pathname.replace(/\/+$/, "")
    if (!trimmedPath.endsWith("/models")) {
      parsedUrl.pathname = `${trimmedPath}/models`
    } else if (parsedUrl.pathname !== trimmedPath) {
      parsedUrl.pathname = trimmedPath
    }
    const url = parsedUrl.toString()

    const headers: Record<string, string> = { Accept: "application/json" }
    const trimmedKey = apiKey?.trim()
    if (trimmedKey) headers["Authorization"] = `Bearer ${trimmedKey}`

    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
    }, 10000)

    // 输入：目标 URL；输出：已解析的 JSON 体。预期：超时覆盖到响应头与 body 读取结束，
    //       慢速滴灌 body 也会被同一个 AbortController 在 10 秒时掐断，且限制响应体上限防止 OOM。
    const MAX_MODELS_BODY_BYTES = 10 * 1024 * 1024
    let data: unknown
    try {
      const response = await fetch(url, { method: "GET", headers, signal: controller.signal })
      if (!response.ok) {
        return { ok: false, error: `HTTP ${response.status.toString()} ${response.statusText}` }
      }
      const contentLength = Number(response.headers.get("content-length") ?? "0")
      if (Number.isFinite(contentLength) && contentLength > MAX_MODELS_BODY_BYTES) {
        return { ok: false, error: "Response body too large" }
      }
      let rawText: string
      if (response.body !== null && typeof response.body.getReader === "function") {
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        const chunks: string[] = []
        let totalBytes = 0
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          totalBytes += value.byteLength
          if (totalBytes > MAX_MODELS_BODY_BYTES) {
            await reader.cancel().catch(() => undefined)
            return { ok: false, error: "Response body too large" }
          }
          chunks.push(decoder.decode(value, { stream: true }))
        }
        chunks.push(decoder.decode())
        rawText = chunks.join("")
      } else {
        rawText = await response.text()
        if (Buffer.byteLength(rawText, "utf8") > MAX_MODELS_BODY_BYTES) {
          return { ok: false, error: "Response body too large" }
        }
      }
      data = JSON.parse(rawText) as unknown
    } finally {
      clearTimeout(timer)
    }

    const record = Array.isArray(data) ? undefined : asRecord(data)
    const rawList = Array.isArray(data)
      ? data
      : Array.isArray(record?.["data"])
        ? record["data"]
        : Array.isArray(record?.["models"])
          ? record["models"]
          : []

    const modelIDs: string[] = []
    for (const item of rawList) {
      const entry = typeof item === "string" ? undefined : asRecord(item)
      const id = typeof item === "string"
        ? item
        : typeof entry?.["id"] === "string"
          ? entry["id"]
          : typeof entry?.["name"] === "string"
            ? entry["name"]
            : ""
      if (id.length > 0) modelIDs.push(id)
    }

    return { ok: true, modelIDs }
  } catch (err) {
    return { ok: false, error: errorMessage(err) }
  }
}
