const LINE_BREAK_RE = /\r\n|\r|\n/g
function stripXmlIllegal(text: string): string {
  let out = ""
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i)
    if ((c <= 0x08) || c === 0x0b || c === 0x0c || (c >= 0x0e && c <= 0x1f) || c === 0xfffe || c === 0xffff) continue
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text.slice(i, i + 2)
        i += 1
      }
      continue
    }
    if (c >= 0xdc00 && c <= 0xdfff) continue
    out += text.charAt(i)
  }
  return out
}
const TOAST_PREFIX =
  "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; " +
  "$Template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02); " +
  "$RawXml = [xml] $Template.GetXml(); " +
  "($RawXml.toast.visual.binding.text | Where-Object {$_.id -eq '1'}).AppendChild($RawXml.CreateTextNode('"
const TOAST_MIDDLE =
  "')) | Out-Null; ($RawXml.toast.visual.binding.text | Where-Object {$_.id -eq '2'}).AppendChild($RawXml.CreateTextNode('"
const TOAST_SUFFIX =
  "')) | Out-Null; $SerializedXml = New-Object Windows.Data.Xml.Dom.XmlDocument; " +
  "$SerializedXml.LoadXml($RawXml.OuterXml); " +
  "$Toast = [Windows.UI.Notifications.ToastNotification]::new($SerializedXml); " +
  "$Notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('OpenCode'); " +
  "$Notifier.Show($Toast)"

const PS_SINGLE_QUOTE_RE = /['\u2018-\u201B]/g

/** 输入：文本；输出：PowerShell 单引号字符串里可安全使用的文本。 */
export function escapePowerShellSingleQuotedText(input: string): string {
  return input.replace(PS_SINGLE_QUOTE_RE, (ch) => ch + ch)
}

/** 输入：文本；输出：AppleScript 双引号字符串里可安全使用的文本。 */
export function escapeAppleScriptText(input: string): string {
  return input
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("\r", "\\r")
    .replaceAll("\n", "\\n")
}

/**
 * 输入：标题 + 正文。
 * 输出：一行 PowerShell 脚本，弹出 Windows toast。
 * 预期：只做 PowerShell 单引号转义；XML 实体由 `CreateTextNode` 负责，
 *       这里再转一次会变成字面量 `&amp;`（toast 里就能看到 `&amp;`）。
 */
export function buildWindowsToastScript(title: string, message: string): string {
  const flatTitle = stripXmlIllegal(title.includes("\n") || title.includes("\r") ? title.replace(LINE_BREAK_RE, " ") : title)
  const flatMessage = stripXmlIllegal(message.includes("\n") || message.includes("\r") ? message.replace(LINE_BREAK_RE, " ") : message)
  return `${TOAST_PREFIX}${escapePowerShellSingleQuotedText(flatTitle)}${TOAST_MIDDLE}${escapePowerShellSingleQuotedText(flatMessage)}${TOAST_SUFFIX}`
}
