import { describe, expect, it } from "vitest"

import { rewriteGitCommitCommand } from "../src/commit-attribution/git-command.ts"

const CO = "Co-authored-by: opencode-gpt-5 <bot@example.com>"
const USAGE = "AI-Usage: 1K ($0.01)"

describe("v0.19.5 Shell & Git Rewriter edge-case reproductions (SH-01..SH-15)", () => {
  it("SH-01 [P1]: PowerShell 反引号续行可正确改写，且不剥离 PowerShell 中的反斜杠换行", () => {
    const res = rewriteGitCommitCommand("git `\ncommit -m 'hi'", [CO], [], { shell: "powershell" })
    expect(res.changed).toBe(true)
    expect(res.rewrittenCount).toBe(1)
    expect(res.command).toContain(`--trailer '${CO}'`)
  })

  it("SH-02 [P1]: POSIX ANSI-C $'...' 引号内的 \\' 不会破坏后续语句边界", () => {
    const res = rewriteGitCommitCommand("git commit -m $'don\\'t stop' && git commit -m 'next'", [CO])
    expect(res.changed).toBe(true)
    expect(res.rewrittenCount).toBe(2)

    const single = rewriteGitCommitCommand("git commit -m $'don\\'t'", [CO])
    expect(single.changed).toBe(true)
    expect(single.rewrittenCount).toBe(1)
  })

  it("SH-03 [P1]: 紧贴的重定向符 >/< 不得合并进 --amend 或 --help 绕过保护", () => {
    const amend = rewriteGitCommitCommand("git commit --amend>/dev/null", [CO])
    expect(amend.changed).toBe(false)
    expect(amend.rewrittenCount).toBe(0)

    const help = rewriteGitCommitCommand("git commit --help>/dev/null", [CO])
    expect(help.changed).toBe(false)
    expect(help.rewrittenCount).toBe(0)
  })

  it("SH-04 [P1]: 无空格 heredoc (git commit -F-<<EOF) 可正常改写", () => {
    const res = rewriteGitCommitCommand("git commit -F-<<EOF\nfeat: hi\nEOF", [CO])
    expect(res.changed).toBe(true)
    expect(res.rewrittenCount).toBe(1)
    expect(res.command).toContain(`--trailer '${CO}'`)
  })

  it("SH-05 [P1]: PowerShell $(...) 内双引号末尾的反斜杠不被误当转义", () => {
    const res = rewriteGitCommitCommand('git commit -m "$(Get-Content "C:\\dir\\")"', [CO], [], {
      shell: "powershell",
    })
    expect(res.changed).toBe(true)
    expect(res.rewrittenCount).toBe(1)
  })

  it("SH-06 [P1]: bash -c 双引号脚本含 $MSG 时不得改用单引号冻结变量展开", () => {
    const cmd = 'bash -c "git commit -m \\"$MSG\\""'
    const res = rewriteGitCommitCommand(cmd, [CO])
    // 要么跳过不破坏语义，要么保留双引号外层展开；绝不能变成单引号包住 "$MSG"
    if (res.changed) {
      expect(res.command).not.toMatch(/^bash -c '/)
    } else {
      expect(res.command).toBe(cmd)
    }
  })

  it("SH-07 [P1]: 带参数的壳包装标志与组合短标志 (bash -o pipefail -c / pwsh -ExecutionPolicy Bypass -Command / bash -ce) 可解包", () => {
    expect(rewriteGitCommitCommand('bash -o pipefail -c "git commit -m hi"', [CO]).changed).toBe(true)
    expect(
      rewriteGitCommitCommand('pwsh -ExecutionPolicy Bypass -Command "git commit -m hi"', [CO]).changed,
    ).toBe(true)
    expect(rewriteGitCommitCommand('bash -ce "git commit -m hi"', [CO]).changed).toBe(true)
  })

  it("SH-08 [P1]: env / timeout / command / nice 带标志时仍可穿透改写 git commit", () => {
    expect(rewriteGitCommitCommand("env -u FOO git commit -m hi", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("timeout -k 5 10 git commit -m hi", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("command -p git commit -m hi", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("nice -n 10 git commit -m hi", [CO]).changed).toBe(true)
  })

  it("SH-09 [P1]: 多重 -C 按 git 语义逐级累积目录，git -C sub/deep -C ../.. 仍在 workdir 内", () => {
    const res = rewriteGitCommitCommand("git -C sub/deep -C ../.. commit -m hi", [CO], [], {
      workdir: "/repo",
    })
    expect(res.changed).toBe(true)
    expect(res.rewrittenCount).toBe(1)
  })

  it("SH-10 [P1]: 跳过 --dry-run / --short / --porcelain / --fixup / --squash，不抢占后续真实 commit 的 onceTrailers", () => {
    const res = rewriteGitCommitCommand(
      "git commit --dry-run -m test && git commit -m real",
      [CO],
      [USAGE],
    )
    expect(res.rewrittenCount).toBe(1)
    expect(res.command).toContain("git commit --dry-run -m test && git -c")
    expect(res.command).toContain(`--trailer '${USAGE}'`)

    expect(rewriteGitCommitCommand("git commit --fixup HEAD", [CO]).changed).toBe(false)
    expect(rewriteGitCommitCommand("git commit --squash HEAD", [CO]).changed).toBe(false)
    expect(rewriteGitCommitCommand("git commit --short -m x", [CO]).changed).toBe(false)
    expect(rewriteGitCommitCommand("git commit --porcelain -m x", [CO]).changed).toBe(false)
  })

  it("SH-11 [P2]: 花括号组 { git commit ...; } 与 if/then/for/do 复合语句可正常改写", () => {
    expect(rewriteGitCommitCommand("{ git commit -m hi; }", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("if true; then git commit -m hi; fi", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("for i in 1; do git commit -m hi; done", [CO]).changed).toBe(true)
  })

  it("SH-12 [P2]: 支持全局短标志 -P 与紧贴的 -c<key>=<val>", () => {
    expect(rewriteGitCommitCommand("git -P commit -m hi", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("git -cuser.name=Alice commit -m hi", [CO]).changed).toBe(true)
  })

  it("SH-13 [P2]: isWithinWorkdir 不误拒仓内 ..cache 目录，且跨平台识别 Windows 盘符外部路径", () => {
    expect(
      rewriteGitCommitCommand("git -C ..cache commit -m hi", [CO], [], { workdir: "/repo" }).changed,
    ).toBe(true)
    expect(
      rewriteGitCommitCommand("git -C D:\\other\\repo commit -m hi", [CO], [], {
        shell: "powershell",
        workdir: "D:\\repo",
      }).changed,
    ).toBe(false)
    expect(
      rewriteGitCommitCommand("git -C D:/other/repo commit -m hi", [CO], [], {
        workdir: "D:\\repo",
      }).changed,
    ).toBe(false)
  })

  it("SH-14 [P2]: 短选项簇 -aF / -aC / -ac / -at 正确吞掉紧随参数，不把名为 --amend 的文件误判为 amend", () => {
    expect(rewriteGitCommitCommand("git commit -aF --amend", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("git commit -aC --amend", [CO]).changed).toBe(true)
    expect(rewriteGitCommitCommand("git commit -at --amend", [CO]).changed).toBe(true)
  })

  it("SH-15 [P2]: 已有 --trailer 去重应忽略键名大小写与冒号后多余空白", () => {
    const caseDup = rewriteGitCommitCommand(
      'git commit -m hi --trailer "co-authored-by: Alice <a@b.com>"',
      ["Co-authored-by: Alice <a@b.com>"],
    )
    expect(caseDup.changed).toBe(false)

    const wsDup = rewriteGitCommitCommand(
      'git commit -m hi --trailer "Co-authored-by:   Alice <a@b.com>"',
      ["Co-authored-by: Alice <a@b.com>"],
    )
    expect(wsDup.changed).toBe(false)
  })
})
