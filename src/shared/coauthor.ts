import { asRecord, dedupeTrimmedStrings } from "./json.ts"

/** 一个邮箱对应的关键词组；任一关键词命中 modelID（大小写不敏感）即选中该邮箱。 */
export type CoauthorRule = {
  readonly keywords: readonly string[]
  readonly email: string
}

/** 提交共作者署名设置。 */
export type CommitAttributionSettings = {
  /** 功能总开关。 */
  readonly enabled: boolean
  /** 主代理共同提交开关。 */
  readonly mainEnabled: boolean
  /** 子代理共同提交开关。 */
  readonly subagentEnabled: boolean
  /** 距离上次成功提交期间若切换过模型，是否为全部使用过的模型署名。 */
  readonly includeSwitchedModels: boolean
  /** 主代理署名模板，默认 opencode-{model}。 */
  readonly mainTemplate: string
  /** 子代理署名模板，默认 opencode-subagent-{model}。 */
  readonly subagentTemplate: string
  /** 是否在提交前统计并注入 token 消耗（含输入、输出、缓存与子代理，独立开关，默认开启）。 */
  readonly showTokenUsage: boolean
  /** 是否在提交前统计并注入模型花费（支持多币种，独立开关，默认开启）。 */
  readonly showCost: boolean
  /** 花费显示币种（ISO 4217 3 位大写代码，默认 USD）。 */
  readonly costCurrency: string
  /** 用量/花费自定义 trailer 模板；留空表示使用内置多语言 i18n 模板。 */
  readonly usageTemplate: string
  /** 所有规则都未命中时回落的邮箱；空字符串表示跳过该条 trailer。 */
  readonly defaultEmail: string
  /** 关键词 → 邮箱规则，按数组顺序首条命中。 */
  readonly rules: readonly CoauthorRule[]
}

/** 默认回落邮箱：框架拟人 opencode-chan（仅作为回落，不导入框架规则）。 */
export const DEFAULT_COAUTHOR_EMAIL = "370694233+opencode-chan[bot]@users.noreply.github.com"
/** 默认主代理模板。 */
export const DEFAULT_MAIN_TEMPLATE = "opencode-{model}"
/** 默认子代理模板。 */
export const DEFAULT_SUBAGENT_TEMPLATE = "opencode-subagent-{model}"
/** 默认花费显示币种。 */
export const DEFAULT_COST_CURRENCY = "USD"
/** TUI 下拉选项内置的常见 ISO 4217 币种（配置文件同时接受任意 3 位字母 ISO 代码）。 */
export const SUPPORTED_CURRENCIES = [
  "USD",
  "CNY",
  "EUR",
  "JPY",
  "GBP",
  "HKD",
  "TWD",
  "KRW",
  "SGD",
  "CAD",
  "AUD",
  "CHF",
] as const

/**
 * 内置常见模型身份的默认规则。
 * 输入：无。
 * 输出：仅模型身份的规则列表；不包含 框架拟人（claude-code / codex / opencode 等）。
 * 预期：只匹配 modelID；含厂商与子品牌别名（如 hy/tencent、doubao/seedream/seed、step、space-bunny 等）。
 */
export const DEFAULT_COAUTHOR_RULES: readonly CoauthorRule[] = [
  { keywords: ["baichuan"], email: "370984567+baichuan-moe[bot]@users.noreply.github.com" },
  { keywords: ["claude"], email: "370742378+claude-moe[bot]@users.noreply.github.com" },
  { keywords: ["deepseek"], email: "370757360+deepseek-moe[bot]@users.noreply.github.com" },
  { keywords: ["ernie"], email: "370802832+ernie-moe[bot]@users.noreply.github.com" },
  { keywords: ["gemini"], email: "370713483+gemini-moe[bot]@users.noreply.github.com" },
  { keywords: ["gemma"], email: "370766846+gemma-moe[bot]@users.noreply.github.com" },
  { keywords: ["glm"], email: "370750183+glm-moe[bot]@users.noreply.github.com" },
  { keywords: ["gpt", "o1", "o3", "o4"], email: "370745680+gpt-moe[bot]@users.noreply.github.com" },
  { keywords: ["granite", "ibm"], email: "371093312+granite-moe[bot]@users.noreply.github.com" },
  { keywords: ["grok"], email: "370784352+grok-moe[bot]@users.noreply.github.com" },
  { keywords: ["hunyuan", "hy", "tencent"], email: "370988466+hunyuan-moe[bot]@users.noreply.github.com" },
  { keywords: ["inkling", "thinkingmachines"], email: "371066415+inkling-moe[bot]@users.noreply.github.com" },
  { keywords: ["internlm", "internvl"], email: "371085499+internlm-moe[bot]@users.noreply.github.com" },
  { keywords: ["kimi", "moonshot"], email: "370777285+kimi-moe[bot]@users.noreply.github.com" },
  { keywords: ["laguna", "poolside"], email: "371092961+laguna-moe[bot]@users.noreply.github.com" },
  { keywords: ["lfm", "liquid"], email: "371090760+lfm-moe[bot]@users.noreply.github.com" },
  { keywords: ["nemotron", "nvidia"], email: "370973269+nemotron-moe[bot]@users.noreply.github.com" },
  { keywords: ["llama"], email: "370981290+llama-moegirl[bot]@users.noreply.github.com" },
  { keywords: ["beam", "reflection"], email: "372104223+beam-moe[bot]@users.noreply.github.com" },
  { keywords: ["inclusionai", "ling"], email: "371066699+ling-moegirl[bot]@users.noreply.github.com" },
  { keywords: ["longcat", "meituan"], email: "370968265+longcat-moe[bot]@users.noreply.github.com" },
  { keywords: ["mai", "iceman"], email: "372104722+mai-moe[bot]@users.noreply.github.com" },
  { keywords: ["mimo"], email: "370734138+mimo-moe[bot]@users.noreply.github.com" },
  { keywords: ["minicpm"], email: "371085917+minicpm-moe[bot]@users.noreply.github.com" },
  { keywords: ["minimax", "space-bunny", "spacebunny"], email: "370799183+minimax-moe[bot]@users.noreply.github.com" },
  {
    keywords: ["mistral", "ministral", "codestral", "devstral", "magistral", "voxtral", "pixtral"],
    email: "370797822+mistral-moe[bot]@users.noreply.github.com",
  },
  { keywords: ["muse"], email: "370977881+muse-moe[bot]@users.noreply.github.com" },
  { keywords: ["north", "cohere", "command-a", "command-r", "aya"], email: "371093125+north-moe[bot]@users.noreply.github.com" },
  { keywords: ["ornith", "deepreinforce"], email: "371066982+ornith-moe[bot]@users.noreply.github.com" },
  { keywords: ["pangu", "openpangu"], email: "371085191+pangu-moe[bot]@users.noreply.github.com" },
  { keywords: ["phi"], email: "372100674+phi-moe[bot]@users.noreply.github.com" },
  { keywords: ["qwen"], email: "370771971+qwen-moe[bot]@users.noreply.github.com" },
  { keywords: ["rwkv"], email: "370990980+rwkv-moe[bot]@users.noreply.github.com" },
  { keywords: ["seedance", "doubao", "seedream", "seed"], email: "370793921+seedance-moe[bot]@users.noreply.github.com" },
  { keywords: ["sensenova", "sensechat"], email: "371084618+sensenova-moe[bot]@users.noreply.github.com" },
  { keywords: ["skywork"], email: "371084789+skywork-moe[bot]@users.noreply.github.com" },
  { keywords: ["iflytek", "xunfei", "spark"], email: "371084383+spark-moe[bot]@users.noreply.github.com" },
  { keywords: ["stepfun", "step"], email: "371009006+stepfun-moe[bot]@users.noreply.github.com" },
  { keywords: ["subq", "subquadratic"], email: "372104413+subq-moe[bot]@users.noreply.github.com" },
  { keywords: ["yi"], email: "370985571+yi-moegirl[bot]@users.noreply.github.com" },
]

/** 默认提交共作者设置。 */
export const DEFAULT_COMMIT_ATTRIBUTION_SETTINGS: CommitAttributionSettings = {
  enabled: true,
  mainEnabled: true,
  subagentEnabled: true,
  includeSwitchedModels: true,
  mainTemplate: DEFAULT_MAIN_TEMPLATE,
  subagentTemplate: DEFAULT_SUBAGENT_TEMPLATE,
  showTokenUsage: true,
  showCost: true,
  costCurrency: "USD",
  usageTemplate: "",
  defaultEmail: DEFAULT_COAUTHOR_EMAIL,
  rules: DEFAULT_COAUTHOR_RULES,
}

/** 模板渲染上下文。 */
export type CoauthorContext = {
  /** 模型 ID（原始值，可能带 org/ 前缀）。 */
  readonly modelID: string
  readonly providerID?: string
  readonly agent?: string
  /** 子代理 ID；缺省时回落 agent。 */
  readonly subagent?: string
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function compileCoauthorMatcher(keyword: string): (target: string) => boolean {
  if (/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(keyword)) {
    // 末尾是数字的关键词（如 o1/o3/o4/glm4）后边界仅禁止紧跟数字，防止 o10/glm40 误判，同时允许 o3mini/o1pro；
    // 末尾是字母的关键词（如 hy/step/seed/north/spark）后边界禁止紧跟字母，防止 stepwise/northern/sparkle 误判，同时允许 HY3/gpt4。
    const trailing = /[0-9]$/.test(keyword) ? "(?=$|[^0-9])" : "(?=$|[^a-z])"
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(keyword)}${trailing}`)
    return (target) => re.test(target)
  }
  return (target) => target.includes(keyword)
}

const COMPILED_DEFAULT_COAUTHOR_RULES = DEFAULT_COAUTHOR_RULES.map((rule) => ({
  matchers: rule.keywords
    .map((keyword) => keyword.trim().toLowerCase())
    .filter((keyword) => keyword.length > 0)
    .map(compileCoauthorMatcher),
  email: rule.email.trim(),
}))

function matchCompiledRules(rawTarget: string, camelTarget: string): string | undefined {
  const hasCamel = camelTarget !== rawTarget
  for (const rule of COMPILED_DEFAULT_COAUTHOR_RULES) {
    for (const match of rule.matchers) {
      if (match(rawTarget) || (hasCamel && match(camelTarget))) return rule.email
    }
  }
  return undefined
}

function matchCustomRules(
  rules: readonly CoauthorRule[],
  rawTarget: string,
  camelTarget: string,
): string | undefined {
  const hasCamel = camelTarget !== rawTarget
  for (const rule of rules) {
    for (const raw of rule.keywords) {
      const normalized = raw.trim().toLowerCase()
      if (normalized.length === 0) continue
      const match = compileCoauthorMatcher(normalized)
      if (match(rawTarget) || (hasCamel && match(camelTarget))) return rule.email.trim()
    }
  }
  return undefined
}

/**
 * 输入：规则列表 + modelID + 默认邮箱。
 * 输出：首个命中规则的邮箱；没有命中则默认邮箱；空字符串表示不生成 trailer。
 * 预期：优先匹配去掉 org/ 前缀的模型基名，未命中时再回退匹配完整 modelID，避免 nvidia/qwen-2.5 被 nvidia 误判。
 */
function splitCamelLower(value: string): string {
  // 保留驼峰词边界（如 DeepSeek-R1 → deep-seek-r1），同时保留原始小写匹配完整词（deepseek）
  return value.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()
}

export function resolveCoauthorEmail(
  rules: readonly CoauthorRule[],
  modelID: string,
  defaultEmail: string,
): string {
  const baseRaw = modelBaseName(modelID)
  const fullTarget = modelID.toLowerCase()
  const baseTarget = baseRaw.toLowerCase()
  const fullCamel = splitCamelLower(modelID)
  const baseCamel = splitCamelLower(baseRaw)
  const hasSlash = baseTarget !== fullTarget
  if (rules === DEFAULT_COAUTHOR_RULES) {
    const baseHit = matchCompiledRules(baseTarget, baseCamel)
    if (baseHit !== undefined) return baseHit
    if (hasSlash) {
      const fullHit = matchCompiledRules(fullTarget, fullCamel)
      if (fullHit !== undefined) return fullHit
    }
    return defaultEmail.trim()
  }
  const baseHit = matchCustomRules(rules, baseTarget, baseCamel)
  if (baseHit !== undefined) return baseHit
  if (hasSlash) {
    const fullHit = matchCustomRules(rules, fullTarget, fullCamel)
    if (fullHit !== undefined) return fullHit
  }
  return defaultEmail.trim()
}

/**
 * 输入：modelID；输出：去掉 org/ 前缀的最后一段模型名。
 * 预期：保留原始大小写；没有斜杠时原样返回。
 */
function modelBaseName(modelID: string): string {
  const trimmed = modelID.replace(/\/+$/, "")
  const slash = trimmed.lastIndexOf("/")
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/**
 * 输入：modelID；输出：小写、仅保留字母数字点连字符的 slug。
 * 预期：用于模板里的 {model_slug}，其它字符折叠成单个连字符并去掉首尾连字符。
 */
function modelSlug(modelID: string): string {
  return modelBaseName(modelID)
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
}

const COAUTHOR_TEMPLATE_RE = /\{\{|\}\}|\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/**
 * 输入：模板字符串 + 上下文。
 * 输出：替换占位符后的名字。
 * 预期：支持 {model}、{model_id}、{model_slug}、{provider}、{agent}、{subagent}；
 *       {{ / }} 输出字面量花括号；未知占位符原样保留。
 */
export function renderCoauthorTemplate(template: string, context: CoauthorContext): string {
  if (!template.includes("{") && !template.includes("}")) return template
  let cachedBase: string | undefined
  let cachedSlug: string | undefined
  return template.replace(COAUTHOR_TEMPLATE_RE, (match, token: string | undefined) => {
    if (match === "{{") return "{"
    if (match === "}}") return "}"
    if (token === undefined) return match
    switch (token) {
      case "model":
        return (cachedBase ??= modelBaseName(context.modelID))
      case "model_id":
        return context.modelID
      case "model_slug":
        return (cachedSlug ??= modelSlug(context.modelID))
      case "provider":
        return context.providerID ?? ""
      case "agent":
        return context.agent ?? ""
      case "subagent":
        return context.subagent ?? context.agent ?? ""
      default:
        return match
    }
  })
}

const COAUTHOR_CONTROL_RE = /[\p{Cc}\u2028\u2029]+/gu
const ANGLE_EMAIL_RE = /<([^<>@\s]+@[^<>@\s]+)>/

/** 清洗并校验共作者邮箱：剥离控制字符、解包 `Name <email>`，并要求包含有效 `@`。 */
function sanitizeCoauthorEmail(email: string): string {
  const stripped = email.replace(COAUTHOR_CONTROL_RE, "").trim()
  const angleMatch = ANGLE_EMAIL_RE.exec(stripped)
  const candidate = (angleMatch?.[1] ?? stripped).replace(/[<>\s]+/g, "")
  return /^[^@\s]+@[^@\s]+$/.test(candidate) ? candidate : ""
}

/**
 * 输入：名字 + 邮箱。
 * 输出：标准 Co-authored-by trailer 行；名字或邮箱为空/非法时返回 undefined。
 */
export function formatCoauthorTrailer(name: string, email: string): string | undefined {
  const sanitizedName = name
    .replace(COAUTHOR_CONTROL_RE, " ")
    .replace(/[<>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const sanitizedEmail = sanitizeCoauthorEmail(email)
  if (sanitizedName.length === 0 || sanitizedEmail.length === 0) return undefined
  return `Co-authored-by: ${sanitizedName} <${sanitizedEmail}>`
}

/**
 * 输入：设置 + 主代理上下文 + 按派发顺序排列的子代理上下文。
 * 输出：去重后的 trailer 行列表，主代理在最上面，子代理按顺序在下面。
 * 预期：每条按自己的 modelID 选邮箱；空邮箱或空名字跳过；完全相同的行只保留一条。
 */
export function buildCoauthorTrailers(
  settings: CommitAttributionSettings,
  main: CoauthorContext | undefined,
  subagents: readonly CoauthorContext[],
  switchedMains: readonly CoauthorContext[] = [],
): readonly string[] {
  const trailers: string[] = []
  const seen = new Set<string>()
  const push = (context: CoauthorContext, template: string): void => {
    const email = resolveCoauthorEmail(settings.rules, context.modelID, settings.defaultEmail)
    const name = renderCoauthorTemplate(template, context)
    const trailer = formatCoauthorTrailer(name, email)
    if (trailer === undefined) return
    const key = trailer.normalize("NFC").replace(/\s+/g, " ").toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    trailers.push(trailer)
  }

  if (switchedMains.length > 0) {
    for (const model of switchedMains) push(model, settings.mainTemplate)
  }
  if (main !== undefined) push(main, settings.mainTemplate)
  for (const subagent of subagents) push(subagent, settings.subagentTemplate)
  return trailers
}

/**
 * 输入：原始 rules 值 + 缺失/非法时使用的默认规则。
 * 输出：清洗后的规则列表。
 * 预期：非数组回退 fallback；数组逐项清洗（去空白、去空关键词、大小写不敏感去重、跳过非法项）；
 *       显式空数组保留为空，便于用户在 TUI 清空规则。
 */
export function normalizeCoauthorRules(value: unknown, fallback: readonly CoauthorRule[]): readonly CoauthorRule[] {
  if (!Array.isArray(value)) return fallback
  const rules: CoauthorRule[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (record === undefined) continue
    const rawKeywords = record["keywords"]
    const rawEmail = record["email"]
    if (!Array.isArray(rawKeywords) || typeof rawEmail !== "string") continue
    const email = sanitizeCoauthorEmail(rawEmail)
    if (email.length === 0) continue
    const keywords = dedupeTrimmedStrings(rawKeywords)
    if (keywords.length === 0) continue
    rules.push({ keywords, email })
  }
  return rules
}
