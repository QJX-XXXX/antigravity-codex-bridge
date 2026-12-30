# codex-worker Skill 速查手册

适用于 **Antigravity 主控 + OpenAI Codex CLI (`codex exec`)** 单目录协作，支持 Windows（PowerShell 5.1+）、macOS、Linux、Node.js 22+、Git 与已验证版本 `codex-cli 0.154.0`（其他版本请先跑回归测试与小任务自测）。零 npm 依赖。

必须在**已有至少一次 `HEAD` 提交的具名本地分支**上，从**Git 工作区根目录**运行（默认仅允许主工作区，自动拦截游离 HEAD、子模块与 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` / `GIT_COMMON_DIR` 环境变量覆盖）。对于**非 Unity 轻量项目**，若已预先创建独立 Git linked worktree，可显式传 `--allow-worktree` 在该 worktree 根目录运行（`handoff` 同样支持 `--allow-worktree handoff`）；Unity 项目（含子目录嵌套工程）始终硬禁止 worktree。若项目位于仓库子目录，任务书里的路径一律从仓库根目录算起。

## 前置安全条件（必读）

- `review`（`--sandbox read-only`）仅限制 Codex 本地 shell 的文件系统写权限，**不会自动隔离 Codex 已配置的写入型 MCP Server 或外部服务**。
- 在 Unity 项目中使用时，请确保 Codex 侧未挂载具有写权限的 Unity MCP，把 Unity MCP 留给 Antigravity 主控使用。

## 安装与卸载

可使用仓库根目录提供的安全安装脚本（零依赖 Node.js，复制安装带受管文件哈希清单，卸载与 `--force` 仅操作确认受管且未被用户修改的文件，防止误删用户自定义文件或源目录）：

```bash
# 全局安装到 ~/.gemini/config/skills/codex-worker（所有项目可用）
node scripts/install.mjs --global

# 或使用目录链接/Windows Junction（修改仓库立即生效）
node scripts/install.mjs --global --link

# 项目级安装到 <project>/.agents/skills/codex-worker
node scripts/install.mjs --project /path/to/your-repo

# 安全卸载
node scripts/install.mjs --uninstall --global
```

## 在 Antigravity 中触发

本 Skill 遵循 Antigravity 的按需渐进加载机制，在用户明确委派或项目规则开启协作时加载（用户明确禁止使用 Codex 的指示始终优先），例如：
- “交给 Codex 对 `src/` 入口架构做一次只读评审，列出依据，不改文件。”
- “用 codex-worker 让 Codex 按方案实现 `Assets/Scripts/Inventory.cs` 的重构。”

## 命令行直接使用（PowerShell 5.1 示例）

以下示例会调用真实的 `codex` CLI 并消耗额度。先确认 `codex --version` 与 `codex login status` 正常。

> PowerShell 5.1 提示：`run.mjs` 通过 UTF-8 文件与 stdin 投喂任务正文，避免 shell 参数转义问题；但管道接收 Node stdout 的中文 JSON 时，若终端当前代码页非 UTF-8，请先执行 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8`，或直接用 `-Encoding UTF8` 读取落盘的 `exit.json` / `result.json`。

### 1. 前台阻塞模式（默认，推荐）

脚本等待直接子进程退出、完成有界日志排空、校验结构化输出并释放锁后，向 stdout 输出完整 JSON（启动信息输出到 stderr，不污染 stdout JSON）：

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$run = "$env:USERPROFILE\.gemini\config\skills\codex-worker\run.mjs"
$task = Join-Path $env:TEMP ("codex-task-" + [guid]::NewGuid() + ".md")
Set-Content -LiteralPath $task -Encoding UTF8 -Value '只读检查：说明本仓库的核心入口与职责分工，列出代码依据，不修改任何文件。'

$res = (node $run review $task) -join "`n" | ConvertFrom-Json
$res.id
$res.integrity_ok
$res.result
```

### 2. 续接同一线程（`resume`）

传入上一轮返回的 `$res.id`，脚本会校验同仓库、同分支及上一轮完整性后自动提取对应的 `thread_id`：

```powershell
Set-Content -LiteralPath $task -Encoding UTF8 -Value '继续只读：针对上一轮发现，指出最值得补充的一个边界测试及理由。'
$next = (node $run review $task $res.id) -join "`n" | ConvertFrom-Json
$next.result
```

若确需从失败/异常中断的上一轮恢复，可在核查日志后显式追加 `--allow-failed-resume`。

### 3. 手动后台模式（`--detach`）

在交互式终端希望立即拿回命令行控制权时，可追加 `--detach`：

```powershell
$receipt = (node $run --detach review $task) | ConvertFrom-Json
$done = Join-Path $receipt.dir 'exit.json'
$lockFile = Join-Path (node $run dir) 'active.lock'
if ((Test-Path -LiteralPath $done) -and -not (Test-Path -LiteralPath $lockFile)) {
    Get-Content -LiteralPath $done -Raw -Encoding UTF8
    $result = Join-Path $receipt.dir 'result.json'
    if (Test-Path -LiteralPath $result) { Get-Content -LiteralPath $result -Raw -Encoding UTF8 }
} else {
    $ev = Join-Path $receipt.dir 'events.jsonl'
    $er = Join-Path $receipt.dir 'stderr.log'
    if (Test-Path -LiteralPath $ev) { Get-Content -LiteralPath $ev -Tail 3 -Encoding UTF8 }
    if (Test-Path -LiteralPath $er) { Get-Content -LiteralPath $er -Tail 10 -Encoding UTF8 }
}
```

### 4. 可视化进度、对话实录与本地看板

- **实时 `stderr` 进度**：前台模式默认开启 `--progress=auto`（可用 `--progress=off` 关闭，`--detach` 默认关闭），在 `stderr` 实时输出 `[codex]` / `[cmd exit=...]` 精简摘要并脱敏常见令牌，不污染 `stdout` JSON。
- **单轮 Markdown 实录**：每轮自动在运行目录生成 `transcript.md`（路径记录在返回 JSON 的 `transcript_path` 中；支持通过 `--title "<核心主题>"` 或任务书首行 `# <核心主题>` 指定主题标题，写入失败仅记入 `presentation_warning`，不影响 `integrity_ok`）。
- **本地实时 Web 看板**：在仓库目录运行 `node scripts/monitor.mjs --open`（或 `--all-projects --open`），即可在浏览器实时查看多轮串联的双 Agent 对话流。
- **终端交互回看**：非交互式 `codex exec` 会话默认不会列在 Codex 桌面客户端侧边栏，可随时用 `thread_id.txt` 原生接管：

```powershell
codex resume (Get-Content -LiteralPath (Join-Path $res.dir 'thread_id.txt') -Raw).Trim()
```

### 5. 模型路由与额度耗尽换号无缝续接

- **按任务动态调整推理强度 / 临时指定模型**（默认动态沿用用户 `~/.codex/config.toml` 当前模型与 `service_tier`，不写死模型名、不开启高消耗 `service_tier="fast"`）：
  ```powershell
  node $run --tier light review $task       # 简单任务：低推理 low，省额度
  node $run --tier standard write $task     # 常规开发：中推理 medium
  node $run --tier deep review $task        # 复杂架构/疑难排查：高推理 high
  node $run --profile custom write $task    # 可选复用 Codex profile
  ```
- **额度耗尽换号续接（不丢半成品、不报跨号线程错误）**：
  1. 切换账号：在终端运行 `codex logout` 后 `codex login`；或者为不同账号准备独立的 `CODEX_HOME` 目录（首次用 `$env:CODEX_HOME="D:\codex-acct2"; codex login` 登录），派单时直接加 `--codex-home D:\codex-acct2`（或环境变量 `CODEX_WORKER_HOME`）一秒切号。
  2. 生成交接任务书并由新号开启新线程续跑（`monitor.mjs` 看板会自动把前后两段串联成同一对话流）：
     ```powershell
     $handoff = Join-Path $env:TEMP ("codex-handoff-" + [guid]::NewGuid() + ".md")
     node $run handoff $stoppedRunId $handoff
     node $run --handoff-from $stoppedRunId write $handoff
     # 若使用独立多账号目录：
     node $run --codex-home D:\codex-acct2 --handoff-from $stoppedRunId write $handoff
     ```

- **实时 `stderr` 进度**：前台模式默认开启 `--progress=auto`（可用 `--progress=off` 关闭，`--detach` 默认关闭），在 `stderr` 实时输出 `[codex]` / `[cmd exit=...]` 精简摘要并脱敏常见令牌，不污染 `stdout` JSON。
- **单轮 Markdown 实录**：每轮自动在运行目录生成 `transcript.md`（路径记录在返回 JSON 的 `transcript_path` 中；支持通过 `--title "<核心主题>"` 或任务书首行 `# <核心主题>` 指定主题标题，写入失败仅记入 `presentation_warning`，不影响 `integrity_ok`）。
- **本地实时 Web 看板**：在仓库目录运行 `node scripts/monitor.mjs --open`（或 `--all-projects --open`），即可在浏览器实时查看多轮串联的双 Agent 对话流。
- **终端交互回看**：非交互式 `codex exec` 会话默认不会列在 Codex 桌面客户端侧边栏，可随时用 `thread_id.txt` 原生接管：

```powershell
codex resume (Get-Content -LiteralPath (Join-Path $res.dir 'thread_id.txt') -Raw).Trim()
```

## 三种执行模式

| 模式 | Codex 参数 | 适用场景 |
| --- | --- | --- |
| `review` | `--sandbox read-only -c approval_policy="never" -c approvals_reviewer="user"` | 只读架构讨论、风险排查、代码审阅 |
| `write` | `--sandbox workspace-write -c approval_policy="never" -c approvals_reviewer="user"` | 标准编码、重构、修复与测试（默认写模式） |
| `write-auto` | `--approve-for-me` | 仅限用户明确授权自动审批时使用（自动审批复核 + workspace-write），可能扩大实际访问范围 |

- **二进制查找**：优先直连原生 `codex.exe` / `codex`（发现 npm 入口 `codex.js` 时会自动解析对应平台子包内的原生二进制，消除中间层 Node 启动器），解析不到时再回退 `npm-js` 模式，并在 `pid.json` 与 `exit.json` 中记录 `launcher_kind`（`native` / `npm-js`）。如需显式指定，设置环境变量 `CODEX_WORKER_BIN`（兼容旧名 `UNITY_CODEX_BIN`）为绝对路径。

## 运行记录、退出码与故障排查

执行 `node "<skill-dir>/run.mjs" dir` 输出当前仓库对应的项目外日志目录（强制校验为绝对路径且物理位置在仓库外部）：
- Windows：`%LOCALAPPDATA%\CodexWorkerRuns\<repo-hash>\`
- macOS / Linux：`$XDG_STATE_HOME/CodexWorkerRuns/<repo-hash>/`（默认 `~/.local/state/CodexWorkerRuns/<repo-hash>/`）

日志目录按执行阶段依次生成 `run.json`、`task.md`、`worker.claim`、`before.txt`、`pid.json`、`events.jsonl`、`stderr.log`、`thread_id.txt`、`result.json`、`after.txt`、`transcript.md`、`exit.json`（`--detach` 另有 `wrapper.log`）。早期失败时部分文件可能尚未生成。日志可能包含源码片段、任务正文与命令输出，请仅本地留存并按需手工清理（不要随意删除仍在续接中的运行目录）。

- **三层状态与退出码**：
  - **执行完整性（`integrity_ok`）**：要求 `exit_code === 0`、`signal === null`、无 `wrapper_error`/`stdin_error`/`git_error`/`log_error`/`stream_error`/`write_ownership_uncertain`，且 `same_branch`、`same_head`、`thread_match`、`schema_ok` 全为 `true`。前台模式下 `integrity_ok === false` 时 `run.mjs` 必返回非零退出码；
  - **错误隔离**：`wrapper_error`（包装器/启动失败）、`schema_error`（`result.json` 缺失或结构不符）、`log_error`/`stream_error`（日志写入或流异常）、`git_error`（快照失败）各自独立记录，不互相覆盖；
  - **有界排空观测**：直接子进程退出后采用目标 1000ms 的有界 drain（防止 Windows `conhost.exe` 等孙进程继承管道导致永久挂死），通过 `drain_timed_out`、`stdout_ended`、`stderr_ended`、`logs_may_be_truncated`、`jsonl_parse_errors`、`turn_completed_seen` 透明报告日志完整性。
- **陈旧锁 `active.lock` 与一次性认领 `worker.claim`**：
  - `active.lock` 互斥同一用户、同一状态目录下的并发任务；`<run-id>/worker.claim` 防止同一运行 ID 被重复执行。
  - 若因断电、强杀或 `npm-js` 启动器被外部信号中止（`write_ownership_uncertain: true`）遗留 `active.lock`，先读 `active.lock` 中的 ID（注意异常中断时可能为空或缺少 `pid.json`），核查对应 `runner`、`codex` 及（`npm-js` 模式下）底层原生 `codex.exe` 均已停止（留意 PID 复用），确认 Git 工作区现状后再由用户手工删除 `active.lock`；脚本绝不按超时自动解锁。
- **边界声明**：路径白名单、禁止 Git 写操作与 Unity 文件禁令属于协作与提示词约束；包装器仅能确认直接子进程退出，不能保证完整孙进程树已停止；`before.txt` / `after.txt` 仅作审查辅助，不能单独证明已存在未提交改动的文件或 `.gitignore` 忽略文件未被改写。
