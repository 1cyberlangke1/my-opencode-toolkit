import { describe, expect, it } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"

const A = "Co-authored-by: opencode-deepseek <d@example.com>"
const B = "Co-authored-by: opencode-subagent-hunyuan <h@example.com>"
const PREFIX = "git -c trailer.ifExists=addIfDifferentNeighbor commit"

describe("rewriteGitCommitCommand", () => {
  it("给普通 git commit 注入去重配置与多个按顺序的 trailer", () => {
    const result = rewriteGitCommitCommand('git commit -m "feat: test"', [A, B])
    expect(result).toEqual({
      changed: true,
      command: `${PREFIX} --trailer '${A}' --trailer '${B}' -m "feat: test"`,
      rewrittenCount: 1,
    })
  })

  it("支持 -F 文件、--file=文件 与 -F - heredoc，且不改 heredoc 正文", () => {
    const file = rewriteGitCommitCommand("git commit -F msg.txt", [A])
    expect(file.command).toBe(`${PREFIX} --trailer '${A}' -F msg.txt`)

    const fileEq = rewriteGitCommitCommand("git commit --file=msg.txt", [A])
    expect(fileEq.command).toBe(`${PREFIX} --trailer '${A}' --file=msg.txt`)

    const heredoc = "git commit -F - <<'EOF'\nfeat: heredoc\n\nbody && git commit -m nope\nEOF\n"
    const rewritten = rewriteGitCommitCommand(heredoc, [A])
    expect(rewritten.changed).toBe(true)
    expect(rewritten.command).toBe(
      `${PREFIX} --trailer '${A}' -F - <<'EOF'\nfeat: heredoc\n\nbody && git commit -m nope\nEOF\n`,
    )
  })

  it("支持链式命令、包装前缀、git 全局参数与提交消息里的 shell 字符", () => {
    expect(rewriteGitCommitCommand('git add a && git commit -m "a && b; git commit"', [A]).command).toBe(
      `git add a && ${PREFIX} --trailer '${A}' -m "a && b; git commit"`,
    )
    expect(rewriteGitCommitCommand('env FOO=1 git commit -m "x"', [A]).command).toBe(
      `env FOO=1 ${PREFIX} --trailer '${A}' -m "x"`,
    )
    expect(rewriteGitCommitCommand('timeout 10 git commit -m "x"', [A]).command).toBe(
      `timeout 10 ${PREFIX} --trailer '${A}' -m "x"`,
    )
    expect(rewriteGitCommitCommand('git -C repo commit -m "x"', [A]).command).toBe(
      `git -C repo -c trailer.ifExists=addIfDifferentNeighbor commit --trailer '${A}' -m "x"`,
    )
    expect(rewriteGitCommitCommand('git --no-pager commit -am "x"', [A]).command).toBe(
      `git --no-pager -c trailer.ifExists=addIfDifferentNeighbor commit --trailer '${A}' -am "x"`,
    )
  })

  it("支持命令替换与 --trailer= 形式并保持原有参数", () => {
    expect(rewriteGitCommitCommand('git commit -m "$(cat msg.txt)"', [A]).command).toBe(
      `${PREFIX} --trailer '${A}' -m "$(cat msg.txt)"`,
    )
    expect(rewriteGitCommitCommand('git commit --no-verify -m "x"', [A]).command).toBe(
      `${PREFIX} --trailer '${A}' --no-verify -m "x"`,
    )
    expect(rewriteGitCommitCommand("git commit", [A]).command).toBe(`${PREFIX} --trailer '${A}'`)
  })

  it("已存在相同 --trailer 时不重复添加", () => {
    const command = `git commit --trailer '${A}' -m "x"`
    expect(rewriteGitCommitCommand(command, [A])).toEqual({ changed: false, command, rewrittenCount: 0 })

    const withNew = rewriteGitCommitCommand(command, [A, B])
    expect(withNew.changed).toBe(true)
    expect(withNew.command).toBe(
      `git -c trailer.ifExists=addIfDifferentNeighbor commit --trailer '${B}' --trailer '${A}' -m "x"`,
    )
  })

  it("跳过 --amend、帮助、子 shell、反引号、纯文本与无法解析的引号", () => {
    const unchanged = [
      "git commit --amend --no-edit",
      "git commit 2>&1 --amend --no-edit",
      'git commit --amend -m "new message"',
      "git commit --help",
      "git commit -h",
      "echo 'git commit -m x'",
      "(git commit -m x)",
      "echo $(git commit -m x)",
      "echo `git commit -m x`",
      'git commit -m "unterminated',
      "git --unknown commit -m x",
      "git push origin master",
    ]
    for (const command of unchanged) {
      expect(rewriteGitCommitCommand(command, [A])).toEqual({ changed: false, command, rewrittenCount: 0 })
    }
  })

  it("选项值看起来像 --amend 时不会误判为 amend", () => {
    expect(rewriteGitCommitCommand('git commit -m "--amend"', [A]).changed).toBe(true)
    expect(rewriteGitCommitCommand('git commit --message="--amend"', [A]).changed).toBe(true)
    expect(rewriteGitCommitCommand('git commit --author "--amend <a@b>" -m x', [A]).changed).toBe(true)
  })

  it("多个语句只改写真正的 git commit 并保留其余语句", () => {
    const result = rewriteGitCommitCommand("echo hi; git status && git commit -m 'x' && git log -1", [A])
    expect(result.changed).toBe(true)
    expect(result.command).toBe(
      `echo hi; git status && ${PREFIX} --trailer '${A}' -m 'x' && git log -1`,
    )
  })

  it("没有 trailers 时不改写", () => {
    expect(rewriteGitCommitCommand("git commit -m x", [])).toEqual({
      changed: false,
      command: "git commit -m x",
      rewrittenCount: 0,
    })
  })
})
