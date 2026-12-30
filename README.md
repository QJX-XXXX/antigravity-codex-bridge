# antigravity-codex-bridge

轻量、零依赖的 **Antigravity + OpenAI Codex CLI** 单目录双 Agent 协作桥接工具与 Skill。

让 **Antigravity** 担任主控（需求分析、架构规划、任务拆解、前端设计与视觉把控、代码审核、Unity MCP / 浏览器验收），按需调度本地 **Codex CLI (`codex exec` / `resume`)** 承担主力编码、重构、性能优化、Bug 修复、测试与深度只读评审。

## 核心特点

- **按需激活，低干扰**：封装为标准 Antigravity Skill（`codex-worker`），仅在用户明确委派或项目规则开启协作时加载（用户禁止指令始终优先），不污染普通对话与全局提示词。
- **分级工作区安全，兼顾 Unity 单目录与轻量项目 Worktree**：默认强制在主仓库具名本地分支以单写者秩序工作；对 Unity 项目（含子目录嵌套 Unity 工程）硬禁止 Git Worktree，保护 `Library/` 缓存与唯一 Editor / MCP 连接；对 Web 前端、Node.js、后端等轻量项目，支持在预建的独立 linked worktree 中显式通过 `--allow-worktree` 隔离运行（每个物理工作区独立持锁），同时始终禁止 Codex 在执行中自行新建或切换 worktree。
- **前台阻塞优先，兼容宿主异步唤醒**：`run.mjs` 默认前台阻塞运行，直接配合支持后台任务自动唤醒的宿主（如 Antigravity）；结束后向 stdout 输出完整 JSON 摘要（含 `integrity_ok` 与解析后的 `result`），同时保留 `--detach` 供人工终端后台调用。
- **零依赖确定性包装器**：单文件 Node.js（ESM）封装 UTF-8 stdin 投喂（避免任务正文经过 shell 参数转义）、全局优先直连原生 `codex.exe` / `codex` 二进制、`active.lock` + `worker.claim` 双重防重入、Windows 孙进程管道有界排空与截断观测、`--output-schema` 校验及项目外日志落盘；不做脆弱的错误文案正则状态机，所有原始异常透传主控。
- **双 Agent 对话可视化（无黑盒）**：前台执行时通过 `stderr` 实时输出精简进度流（不污染 `stdout` 纯净 JSON），每轮自动生成安全有界的 Markdown 对话实录 `transcript.md`，并提供零依赖只读本地实时看板 `scripts/monitor.mjs`（按项目与 `thread_id` 自动串联多轮对话，支持 SSE 实时直播与一键复制 `codex resume`）。
- **严格主控验收**：内置三态结构化交付（`ready_for_review` / `blocked` / `incomplete`），支持显式线程 ID 续接（禁止 `--last`），严禁自动 `git commit` / `git push`。

## 安全边界与前置前提（必读）

- **沙箱不隔离外部 MCP**：`review` 模式的 `--sandbox read-only` 仅限制 Codex 本地 shell 的文件系统写入，**不会自动隔离 Codex 已配置的写入型 MCP Server 或外部服务**。执行任务前务必确认 Codex 侧未挂载与任务边界冲突的写入型工具（在 Unity 项目中，请将 Unity MCP 仅留给 Antigravity）。
- **协作约束与系统边界**：可写路径白名单、禁止 Git 写操作与 Unity 资源禁令属于协作与提示词约束；Git 前后快照（`before.txt` / `after.txt`）仅作审查辅助，不能单独证明已有脏文件或被忽略文件未被改写；零依赖包装器只能确认直接子进程退出，不能无条件保证完整孙进程树已停止。

## 仓库结构

```text
antigravity-codex-bridge/
├── skills/
│   └── codex-worker/
│       ├── SKILL.md               # Antigravity 按需 Skill 规范与多平台约束
│       ├── run.mjs                # 零依赖 Node.js 执行包装器
│       ├── delivery.schema.json   # 三态结构化交付 JSON Schema
│       └── README.md              # Skill 内部速查与排错手册
├── scripts/
│   ├── install.mjs                # 跨平台安全安装与卸载脚本（含受管清单校验）
│   └── monitor.mjs                # 零依赖只读本地实时对话看板（127.0.0.1 + SSE）
├── test/
│   └── codex-worker.test.mjs      # 零依赖 node:test 自动化回归测试套
├── LICENSE                        # MIT License
└── README.md
```

## 前置要求

- **Node.js**：v22+（零第三方 npm 依赖）
- **Git**：目标仓库为标准主仓库（非 Worktree）、位于具名本地分支且已有至少一次 `HEAD` 提交
- **OpenAI Codex CLI**：已安装并登录（已实测 `codex-cli 0.154.0`，其他版本请先自测），可通过 `codex --version` 与 `codex login status` 验证

## 快速安装

### 方式一：全局安装（推荐，所有工作区可用）

安装到 Antigravity 全局 Skill 目录 `~/.gemini/config/skills/codex-worker`：

```bash
# 复制安装（自动写入 .codex-worker-install.json 受管清单）
node scripts/install.mjs --global

# 或使用目录链接（Windows 下使用 Junction，无需管理员权限；拉取仓库更新即生效）
node scripts/install.mjs --global --link
```

### 方式二：项目级安装（仅针对单个仓库）

安装到目标项目的 `.agents/skills/codex-worker`：

```bash
node scripts/install.mjs --project /path/to/your-repo
```

> 若不想将本机 Skill 文件提交到团队仓库，可在目标项目将 `/.agents/skills/codex-worker`（**注意不要加末尾斜杠**，以同时兼容普通目录与符号链接）加入 `.git/info/exclude`。

### 覆盖更新与安全卸载

```bash
# 仅在确认原目录受本安装器管理且无用户修改/自定义文件时替换（带临时目录与备份回滚）
node scripts/install.mjs --global --force

# 安全卸载（仅移除未修改的受管文件或指向本仓库的链接，保留用户自定义文件并保护源目录）
node scripts/install.mjs --uninstall --global
# 或
node scripts/install.mjs --uninstall --project /path/to/your-repo
```

## 使用方式

### 在 Antigravity 中协作

安装后在 Antigravity 对话中用自然语言委派即可按需激活 `codex-worker`，例如：

- “先让 Codex 只读评审一下 `src/core` 的状态机设计，列出问题和改进建议，不要改文件。”
- “把任务交给 Codex 实现，允许修改 `Assets/Scripts/Combat/DamageCalculator.cs`。”

工作流闭环：
1. Antigravity 确认基线与工具边界，将目标、可写路径白名单、平台禁令与验收标准写入项目外 UTF-8 任务书；
2. Antigravity 在目标项目根目录执行 `run.mjs`（默认前台阻塞，配合宿主后台唤醒）；
3. Codex 在沙箱中执行并按 `delivery.schema.json` 输出结构化结果；
4. 主控先验执行完整性（`integrity_ok`），再验三态语义一致性；若返回 `blocked`，决策后带上一轮 `id` 续接同一线程；
5. 返回 `ready_for_review` 后，主控独立核对真实 `git diff`、未跟踪文件与测试证据，再完成 Unity MCP 刷新编译 / Web 浏览器实机检查 / 微信开发者工具验收。

#### 在目标项目中启用默认委派（可选项目规则模板）

将以下 Markdown 规则复制到目标项目的 `GEMINI.md` 或 `.agents/rules/codex-worker.md`：

```markdown
## 默认编码委派规则

- Antigravity 负责需求分析、架构规划、任务书编写、Code Review、编译/界面验收与 Git 提交/推送。
- 所有非微小的编码、重构、修复与测试，一律通过 `codex-worker` 的 `write` 模式委派给 Codex CLI 执行；用户明确禁止委派时，以用户指令为准。
- Codex 严禁执行 `git commit`、`git push`、`git checkout`、`git switch`、`git reset`、`git stash` 等 Git 写操作。
- Unity 项目始终禁止 Git worktree（含嵌套 Unity 工程）；非 Unity 轻量项目仅在显式授权 `--allow-worktree` 时才可使用预建外部 worktree，Codex 不得自行创建或切换 worktree。
```

### 直接通过命令行调用

在目标 Git 仓库根目录执行：

```bash
# 只读评审（read-only 沙箱）
node ~/.gemini/config/skills/codex-worker/run.mjs review /path/to/task.md

# 沙箱写入（workspace-write 沙箱）
node ~/.gemini/config/skills/codex-worker/run.mjs write /path/to/task.md

# 续接上一轮对话线程（自动校验仓库、分支、完整性并提取 thread_id）
node ~/.gemini/config/skills/codex-worker/run.mjs write /path/to/followup.md "$PREV_RUN_UUID"

# 非 Unity 轻量项目：在预先创建的 Git linked worktree 中显式隔离运行（Unity 项目始终硬拦截）
node ~/.gemini/config/skills/codex-worker/run.mjs --allow-worktree write /path/to/task.md
node ~/.gemini/config/skills/codex-worker/run.mjs --allow-worktree handoff "$STOPPED_RUN_UUID" /path/to/handoff.md

# 手动终端后台运行（立即返回回执 JSON）
node ~/.gemini/config/skills/codex-worker/run.mjs --detach review /path/to/task.md

# 查看当前仓库对应的项目外运行日志目录
node ~/.gemini/config/skills/codex-worker/run.mjs dir

# 按任务复杂度动态调整推理强度（默认始终动态沿用 ~/.codex/config.toml 当前模型，不写死模型名、不开启 fast 计费档）
node ~/.gemini/config/skills/codex-worker/run.mjs --tier light --title "核对导出接口" review /path/to/simple-task.md
node ~/.gemini/config/skills/codex-worker/run.mjs --tier deep --title "架构评审" review /path/to/arch-review.md

# 也可显式指定模型、推理强度或 Profile（仅当次生效）
node ~/.gemini/config/skills/codex-worker/run.mjs --reasoning high review /path/to/task.md

# 额度耗尽后换号无缝续接（生成交接任务书 -> 用新账号开新线程继续，看板自动串联时间线）
node ~/.gemini/config/skills/codex-worker/run.mjs handoff "$STOPPED_RUN_UUID" /path/to/handoff.md
node ~/.gemini/config/skills/codex-worker/run.mjs --handoff-from "$STOPPED_RUN_UUID" write /path/to/handoff.md
# 若在 ~/.codex-worker.json 配置了多账号 accounts 映射，可直接用 --account 一秒切号：
node ~/.gemini/config/skills/codex-worker/run.mjs --account acct2 --handoff-from "$STOPPED_RUN_UUID" write /path/to/handoff.md
```

## 双 Agent 实时可视化看板（`monitor.mjs`）

为了避免派单过程变成黑盒，仓库内置三层零依赖可视化能力（原始日志仍是唯一事实来源，展示层异常绝不影响执行完整性与锁状态）：

1. **实时终端进度流**：`run.mjs` 前台模式默认开启 `--progress=auto`，向 `stderr` 实时打印脱敏后的 Codex 消息与命令退出码（`--detach` 默认关闭，`--progress=off` 可手动关闭），`stdout` 始终保持 100% 纯净 JSON。
2. **自动生成单轮对话实录**：每轮结束在运行目录原子生成 `transcript.md`（支持 `--title "<核心主题>"` 或任务书首行 `# <核心主题>` 命名，含任务书、Codex 执行轨迹、结构化交付表与交互回看命令），可直接在编辑器中点击打开。
3. **本地实时 Web 对话看板（推荐分屏常驻）**：

```bash
# 仅观察当前项目（随机端口，自动输出带随机访问令牌的本机 URL，--open 自动打开浏览器）
node scripts/monitor.mjs --open

# 跨项目浏览 CodexWorkerRuns 下的全部记录
node scripts/monitor.mjs --all-projects --open
```

看板安全边界：仅监听 `127.0.0.1`、强制 `Host` / `Origin` 同源校验、高熵随机令牌通过 URL fragment 注入并由前端立即从地址栏清除、全页面零 `innerHTML` + 严格 CSP、严格只读（不启停 Codex、不触碰 `active.lock`）。

## 自动化回归测试

仓库内置零依赖 `node:test` 回归测试套（使用本地模拟 Codex 脚本，不消耗真实 Codex 额度；测试仅在系统临时目录创建与清理临时 Git 仓库、worktree 与本地回环监听）：

```bash
node --test test/codex-worker.test.mjs
```

## 运行日志与故障排查

所有运行产物保存在项目外目录（Windows：`%LOCALAPPDATA%\CodexWorkerRuns\<repo-hash>\`；macOS/Linux：`$XDG_STATE_HOME/CodexWorkerRuns/<repo-hash>/`，并强制校验物理路径不落入仓库内部）。

更多关于 `integrity_ok`、退出码语义、`launcher_kind`、有界 drain 诊断字段、陈旧锁排查、`CODEX_WORKER_BIN` 覆盖及在 CLI 回看历史线程（`codex resume <thread_id>`）的说明，见 [skills/codex-worker/README.md](skills/codex-worker/README.md)。

## 开源协议

[MIT](LICENSE)
