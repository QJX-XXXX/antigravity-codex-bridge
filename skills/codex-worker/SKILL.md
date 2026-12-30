---
name: codex-worker
description: "仅供 Antigravity 主控在用户明确要求委派 Codex（例如“交给 Codex 实现/修复/重构/评审”）或项目规则明确开启双 Agent 协作时按需激活。用于调用本地 Codex CLI（codex exec / resume）承担主力编码与只读架构评审，支持符合前置要求的 Unity、Web 前端、微信小游戏与通用 Git 主仓库。普通小修补、浏览器操作、纯咨询、用户禁止使用 Codex，或当前执行者本身是 Codex 时均不触发。"
---

# Codex Worker 双 Agent 单目录协作

本 Skill 定义 **Antigravity（主控）+ Codex CLI（主力执行）** 的单目录协作规范。执行者若是 Codex 自身，禁止用本 Skill 递归派发，直接遵照当前任务。明确禁止使用 Codex 的用户指示始终优先；本轮任务结束即解除本次委派。

## 1. 角色分工

- **Antigravity（主控）**：需求分析、架构规划、技术选型、任务拆解、前端设计与视觉把控、代码审查、运行/编译/MCP 验收与简单浏览器验证。
- **Codex CLI（执行）**：核心业务逻辑、大规模编码与重构、性能优化、Bug 修复、单元测试编写，以及必要时的 1～2 轮只读架构讨论。

## 2. 交接前检查（通用）

1. **工作区与单写者边界（含 Worktree 策略）**：
   - 默认在目标项目 Git 主工作区的具名本地分支上工作（需已有至少一次 `HEAD` 提交，且未设置 `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE` / `GIT_COMMON_DIR`）。
   - **区分两种 Worktree 场景**：
     - **外部预建 worktree（非 Unity 项目可选）**：对于 Web、Node.js、后端、小工具等轻量项目，用户或主控预先创建好独立 Git linked worktree 后，可显式传 `--allow-worktree` 在该 worktree 根目录运行 `run.mjs`（每个物理工作区独立持锁，支持跨 worktree 并行，但共享端口/数据库/外部资源仍由主控协调）。
     - **Unity 项目始终禁止 worktree**：无论根目录或子目录嵌套 Unity 工程，`run.mjs` 均硬拦截 worktree（不可被 `--allow-worktree` 绕过），以保护 `Library/` 缓存与唯一 Editor / MCP 连接。
     - **Codex 内部自建 worktree 始终禁止**：绝不允许 Codex 自身执行 `git worktree add` 或 `codex exec --worktree`，也不允许切分支、篡改 Git 暂存区、丢弃原有改动或自动 `git commit` / `git push`。
2. **工具与沙箱前置检查**：`review`（`--sandbox read-only`）仅限制 Codex 本地 shell 的文件系统写入，**不会自动隔离 Codex 已配置的写入型 MCP Server 或外部服务**。执行任务前务必确认 Codex 侧未挂载与当前任务边界冲突的写入型工具（尤其是 Unity MCP 必须只留给 Antigravity）。
3. **记录基线**：结束主控自身对仓库的所有写入并确认无其他写入者。记录当前分支、`HEAD`、已暂存/未暂存改动和未跟踪文件；若本轮允许修改的文件已有未提交改动，先明确边界或在项目外备份只读基线（Git 摘要无法单独证明已有脏文件或被忽略文件未被改写）。
4. **编写项目外任务书**：在系统临时目录（或项目外目录）创建 UTF-8 任务文件（`.md`），明确写出：
   - **首行简短语义标题**（`# <核心主题>`，6～24 字），或在调用 `run.mjs` 时显式传 `--title "<核心主题>"`，确保 `transcript.md` 与 `monitor.mjs` 看板直接显示清晰主题而非模板开头；
   - 目标与必要背景；
   - **明确允许修改/创建的仓库相对路径列表**（写模式未列路径时 Codex 必须返回 `blocked`）；
   - 接口约束与禁止事项（按下方项目类型补充专项禁令）；
   - 验收条件与可运行的检查命令。
5. **评审与实施切换**：仅在存在实质架构争议或风险评估时，先用 `review` 进行 1～2 轮只读讨论并要求给出代码证据与取舍；需求清晰时可直接 `write`。由 `review` 切到 `write` 时，在新任务书中重列授权可写路径与最终决定，并明确上一轮只读限制不再适用。

## 3. 项目类型专项约束

### Unity 项目
- **单目录单 Editor**：交接前等待 Unity Editor 导入、编译及 Play Mode 切换彻底完成，确认没有其他写入者。
- **写入边界**：仅把纯代码/脚本任务（优先现有 `.cs` 文件，新增脚本或 `.asmdef` 需显式授权）交给 Codex。任务书中必须明确禁止 Codex 操作 Unity Editor、调用 Unity MCP、启动 Editor 进程，以及修改 `.unity`、`.prefab`、`.asset`、`.meta`、`ProjectSettings/`、`Packages/` 或生成目录。
- **验收**：收回写权后由 Antigravity 通过 Unity MCP 刷新资源、等待编译结束、为新增脚本生成 `.meta`、检查 Console 新增报错，并按需执行测试。

### Web 前端 / Node.js / 全栈项目
- Antigravity 负责视觉方向、布局层次、交互规范与浏览器实机验收；Codex 负责组件逻辑、状态管理、API/服务端实现与自动化测试。
- 任务书中明确允许修改的源码目录/文件，禁止擅自改写包锁文件（除非任务明确要求增删依赖）、部署密钥或 `.env` 配置，并给出可执行的检查命令（如 `tsc --noEmit`、`npm test`、`npm run build`）。

### 微信小游戏 / 小程序项目
- 任务书中明确允许修改的业务脚本、页面或样式路径，禁止擅自修改 `project.config.json`、`appid`、打包产物、构建脚本或发布配置（除非明确授权）。
- 收回写权后由 Antigravity 或用户通过微信开发者工具（或项目既有工具链）完成编译预览、Console/Network 检查与模拟器/真机验收。

## 4. 执行命令

`run.mjs` 位于本 `SKILL.md` 同级目录（无论是全局安装于 `~/.gemini/config/skills/codex-worker/run.mjs`，还是项目级安装于 `.agents/skills/codex-worker/run.mjs`）。务必在**目标项目 Git 根目录**执行，`TASK` 为项目外 UTF-8 任务文件路径，`PREV_RUN_UUID` 为同一任务上一轮返回的回执 `id`（首次省略；脚本会自动校验并提取 `thread_id`，严禁使用 `--last`）。

```bash
node "<skill-dir>/run.mjs" review "<TASK>"
node "<skill-dir>/run.mjs" write "<TASK>"
node "<skill-dir>/run.mjs" write "<TASK>" "$PREV_RUN_UUID"
```

- **默认前台阻塞模式（推荐）**：在 Antigravity `run_command` 中直接执行，脚本保持前台阻塞直到直接子进程退出、完成有界日志排空、落盘 `transcript.md` 与 `exit.json` 并按安全策略释放 `active.lock`，随后向 stdout 输出包含 `exit.json` 字段与解析后 `result` 的完整 JSON。前台默认开启 `--progress=auto` 将脱敏后的实时进度打印到 `stderr`（不污染 `stdout` JSON），方便用户随时展开后台任务查看直播；若宿主支持异步后台任务（如 Antigravity 终端超时转后台），可在完成后自动唤醒。
- **过程透明约定**：Antigravity 派单前应向用户简要说明本轮交给 Codex 的目标与可写文件范围，并始终为新任务指定简短核心主题（`--title "<核心主题>"` 或任务书首行 `# <核心主题>`）；收单后在汇报中附带可点击的 `transcript_path`（`transcript.md`）链接，方便用户随时审阅完整来回。
- **手动后台模式**：仅在人工终端操作需要立即返回时追加 `--detach`，脚本立即输出 `{ id, dir, runner_pid, detached: true }`。
- **失败任务续接**：默认仅允许续接 `integrity_ok === true` 的上一轮记录；确需从异常中断的线程恢复时，主控须先核查日志并显式传入 `--allow-failed-resume`。
- **动态模型跟随、推理强度分级（`--tier`）与子代理策略**：
  - **动态跟随最新模型、不写死模型名、不开启高消耗 `service_tier="fast"`**：默认不覆盖用户 `~/.codex/config.toml` 当前选定的模型与 `service_tier`（用户随时切到新发布模型即可自动生效，零配置维护）。
  - Antigravity 按任务复杂度动态调整推理强度（`--tier`，仅调整 `model_reasoning_effort`，也可由用户可选在 `~/.codex-worker.json` 覆盖）：
    - `--tier light`（低推理 `low`）：单文件小修补、简单定位/查询、局部轻度只读检查 → 省额度提速；
    - `--tier standard`（中推理 `medium`，默认）：常规功能开发、多文件重构、标准测试与审阅；
    - `--tier deep`（高推理 `high`）：复杂架构设计、跨模块疑难 Bug、安全/并发深度评审。
  - 仅在用户当次明确指定模型或 Profile 时才临时传 `--model` / `--profile`，严禁修改用户全局 `config.toml`。
  - **子代理沿用 Codex 原生配置**：不额外叠加第二套多 Agent 编排器；只读评审允许 Codex 原生子代理并行探索，写模式须保持单目录、禁用 worktree 并严格遵守可写路径白名单。
- **外部 Worktree 模式（仅非 Unity 项目）**：在预先建好的独立 Git linked worktree 根目录运行时，显式追加 `--allow-worktree`（`handoff` 同样支持 `--allow-worktree handoff`）；切勿透传为 `codex exec --worktree`，且 Unity 项目始终禁止。
- **权限模式**：默认只用 `review`（`read-only`）或 `write`（`workspace-write`）。仅在用户明确授权自动审批时才可使用 `write-auto`（`--approve-for-me`），严禁默认扩大权限或改写用户全局配置。
- **等待期禁令**：Codex 运行期间，主控可做只读分析，但严禁写入目标项目文件、切分支、操作 Unity MCP 或重复派发任务。若进程意外中断留下 `active.lock`，按同目录 `README.md` 排查后再由用户确认清理，严禁私自删锁。

## 5. 收回写权、异常处理与验收

严格按以下顺序执行验收，不得跳过前置阶段：

1. **收回前提**：仅当进程已退出、`exit.json` 已生成、`active.lock` 已释放且 `write_ownership_uncertain` 不为 `true` 时重新取得写权。
2. **第一阶段：执行完整性检查（`integrity_ok`）**
   - 仅当 `integrity_ok === true`（即 `exit_code === 0`、`signal === null`、无 `wrapper_error`/`stdin_error`/`git_error`/`log_error`/`stream_error`/`write_ownership_uncertain`，且 `same_branch`、`same_head`、`thread_match`、`schema_ok` 全为 `true`）时，才允许进入正常三态交付验收。
   - 任意完整性条件不通过时，必须检查 `dir` 下的 `stderr.log`、`events.jsonl`、`before.txt` 与 `after.txt`（若存在 `result.json` 仅作诊断参考，不得作正常交付判定），向用户说明不确定性；保留半成品，不自动重试也不自动回滚。
   - 若 `logs_may_be_truncated === true` 或 `drain_timed_out === true`，须提示用户日志可能在孙进程占用管道期间被有界截断，并结合 `result.json` 与真实 Git 状态复核。
3. **额度耗尽、换号无缝续接与兜底边界**：
   - 若日志证据表明当前 Codex 账号额度耗尽（例如 429 / usage limit / quota exhausted），立即暂停并**保留工作区全部半成品改动，严禁自动回滚**。
   - **优先支持换号无缝续接**（切勿跨账号强行 `resume` 原线程，因为不同账号间线程可能受 `account_scoped` 限制报错）：
     1. 提示用户切换账号：原地执行 `codex logout` 后 `codex login`，或直接切换到已登录另一账号的独立目录（传入 `--codex-home <DIR>` 或设置 `CODEX_WORKER_HOME`）；
     2. 由主控执行 `node "<skill-dir>/run.mjs" handoff <STOPPED_RUN_UUID> "<HANDOFF_TASK_MD>"`，自动生成包含**原任务书白名单与禁令 + 上一号已完成进度轨迹 + 当前工作区真实 `git status`/`git diff` 半成品**的交接任务书；
     3. 用新账号执行 `node "<skill-dir>/run.mjs" write "<HANDOFF_TASK_MD>" --handoff-from <STOPPED_RUN_UUID>` 开启全新线程无缝继续（`monitor.mjs` 看板会自动将新旧两段串联为同一条连续对话流）。
   - **不换号时的兜底边界**：仅当用户暂不换号、日志证据确凿表明额度耗尽、且剩余未完成工作明确属于前端实现时，Antigravity 才可在核查已有改动后接手剩余前端编码；其他场景一律记录进度并向用户汇报等待指示。
4. **第二阶段：三态语义一致性检查**（`integrity_ok === true` 后读取 `result` / `result.json`）
   - `blocked`：必须包含非空且具体的 `blocked_questions`；若问题列表为空则不予接受。主控（或询问用户）决策后，另写答复任务文件并携带上一轮 `id` 续接原线程。
   - `incomplete`：必须说明 `remaining` 与失败/未运行测试证据，分析原因后再决定是否续接返工。
   - `ready_for_review`：`blocked_questions` 必须为空，`summary` 非空，`changed_files` 仅含仓库相对路径（无绝对路径或 `../` 越界）；只读模式 `changed_files` 必须为空。
5. **第三阶段：独立事实与平台验收**
   - `ready_for_review` 仅表示待审而非通过。主控必须独立核对真实 `git status`、`git diff`、未跟踪文件与测试依据；若与 `changed_files` 不符或存在越界修改，不予接受。
   - 按项目类型执行刷新编译/测试/界面验证（Unity MCP 刷新编译与 Console 检查、Web 构建与浏览器验证、微信开发者工具预览等）。返工前先停止 Editor 或其他写入者，另写反馈任务文件并续接原线程。最终清晰汇报已验证项、未验证项与剩余风险。
