import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { StringDecoder } from 'node:string_decoder';
import assert from 'node:assert/strict';

const self = fileURLToPath(import.meta.url);
const schema = path.join(path.dirname(self), 'delivery.schema.json');
const root = fs.realpathSync('.');
const win = process.platform === 'win32';
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const VALID_MODES = new Set(['review', 'write', 'write-auto']);
const VALID_REASONING = new Set(['low', 'medium', 'high', 'xhigh']);
const VALID_TIERS = new Set(['light', 'standard', 'deep']);
const DEFAULT_TIERS = {
    light: { reasoning: 'low' },
    standard: { reasoning: 'medium' },
    deep: { reasoning: 'high' }
};
const GIT_TIMEOUT_MS = 30_000;
const DRAIN_TIMEOUT_MS = 1_000;
const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;
const MAX_PROGRESS_CHARS = 240;
const MAX_TRANSCRIPT_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_EVENTS = 300;
const MAX_HANDOFF_DIFF_CHARS = 32 * 1024;
const VALID_PROGRESS = new Set(['auto', 'on', 'off']);

let stderrBroken = false;
process.stderr.on('error', () => { stderrBroken = true; });

function stripControlChars(text) {
    if (typeof text !== 'string') return '';
    return text
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function redactSecrets(text) {
    if (typeof text !== 'string') return '';
    return text
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
        .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
        .replace(/(Authorization\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]');
}

function safeOneLine(text, maxLen = MAX_PROGRESS_CHARS) {
    const clean = redactSecrets(stripControlChars(text)).replace(/\s+/g, ' ').trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function fenceFor(text) {
    const matches = String(text || '').match(/`+/g);
    const maxRun = matches ? Math.max(...matches.map(m => m.length)) : 0;
    return '`'.repeat(Math.max(3, maxRun + 1));
}

function writeProgressLine(enabled, line) {
    if (!enabled || stderrBroken || !process.stderr.writable) return;
    try {
        // Drop progress instead of buffering unboundedly under backpressure
        if (process.stderr.writableLength > 64 * 1024) return;
        process.stderr.write(`${line}\n`);
    } catch {
        stderrBroken = true;
    }
}

function extractTaskTitle(taskText) {
    const clean = stripControlChars(String(taskText || ''));
    for (const rawLine of clean.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const h1 = /^#\s+(.+)$/.exec(line);
        if (h1) {
            const candidate = h1[1].trim();
            if (candidate && !/^跨账号\s*\/\s*中断任务无缝交接书/.test(candidate)) {
                return safeOneLine(candidate, 80);
            }
        }
        break;
    }
    return null;
}

function resolveCodexHomeDir(cfgCodexHome) {
    return cfgCodexHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

function readCodexConfigDefaults(codexHomeDir) {
    const empty = { model: null, reasoning: null };
    try {
        const configPath = path.join(codexHomeDir, 'config.toml');
        const stat = fs.statSync(configPath);
        if (!stat.isFile() || stat.size > 256 * 1024) return empty;
        let model = null;
        let reasoning = null;
        for (const line of fs.readFileSync(configPath, 'utf8').split(/\r?\n/)) {
            if (/^\s*\[/.test(line)) break;
            model = line.match(/^\s*model\s*=\s*["']([^"'\r\n]+)["']/)?.[1] || model;
            reasoning = line.match(/^\s*model_reasoning_effort\s*=\s*["']([^"'\r\n]+)["']/)?.[1] || reasoning;
        }
        return { model, reasoning };
    } catch {
        return empty;
    }
}

async function readCodexThreadEffective(codexHomeDir, threadId) {
    const empty = { model: null, reasoning: null };
    if (!threadId || !uuid.test(threadId)) return empty;
    try {
        const dbPath = path.join(codexHomeDir, 'state_5.sqlite');
        if (!fs.existsSync(dbPath)) return empty;
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
            const row = db.prepare('SELECT model, reasoning_effort FROM threads WHERE id = ?').get(threadId);
            return { model: row?.model || null, reasoning: row?.reasoning_effort || null };
        } finally {
            db.close();
        }
    } catch {
        return empty;
    }
}

function buildTranscriptMarkdown({ cfg, out, taskText, traceEvents, result }) {
    const parts = [];
    parts.push(`# ${out.title ? safeOneLine(out.title, 100) : 'Codex Worker 运行实录'}\n`);
    parts.push([
        `- **运行 ID**：\`${out.id}\``,
        ...(out.title ? [`- **任务主题**：${safeOneLine(out.title, 120)}`] : []),
        `- **线程 ID**：${out.thread_id ? `\`${out.thread_id}\`` : '（未建立）'}`,
        `- **上一轮 ID**：${out.previous_run_id ? `\`${out.previous_run_id}\`` : '（首轮）'}`,
        ...(out.handoff_from_run_id ? [`- **换号交接来源**：\`${out.handoff_from_run_id}\``] : []),
        `- **项目路径**：\`${out.root}\``,
        `- **分支 / 模式 / 启动器**：\`${out.branch}\` / \`${out.mode}\` / \`${out.launcher_kind}\``,
        `- **模型 / 推理强度**：\`${out.effective_model || out.model || 'default'}\` / \`${out.effective_reasoning || out.reasoning || 'default'}\`${out.tier ? `（tier=\`${out.tier}\`）` : ''}`,
        ...(out.usage && Object.keys(out.usage).length ? [`- **Token 用量**：${Object.entries(out.usage).map(([key, count]) => `\`${key}=${count}\``).join(' / ')}`] : []),
        ...(out.model || out.reasoning || out.profile
            ? [`- **模型配置**：\`model=${out.model || 'default'}\` / \`reasoning=${out.reasoning || 'default'}\` / \`profile=${out.profile || 'default'}\``]
            : []),
        `- **时间**：\`${out.started_at || ''}\` → \`${out.finished_at || ''}\``,
        `- **执行完整性**：\`integrity_ok=${out.integrity_ok}\`（\`exit_code=${out.exit_code}\`，\`same_branch=${out.same_branch}\`，\`same_head=${out.same_head}\`，\`schema_ok=${out.schema_ok}\`）`,
        `- **交付状态**：${result?.status ? `\`${result.status}\`` : '（无有效交付）'}`,
        ...(out.thread_id ? [`- **终端交互回看**：\`codex resume ${out.thread_id}\``] : [])
    ].join('\n'));

    const cleanTask = stripControlChars(taskText || '').trim();
    const taskFence = fenceFor(cleanTask);
    parts.push(`\n## 1. Antigravity → Codex 派单任务书\n\n${taskFence}text\n${cleanTask}\n${taskFence}`);

    parts.push(`\n## 2. Codex 执行过程轨迹\n`);
    if (traceEvents.length === 0) {
        parts.push('（无公开消息或命令事件）');
    } else {
        let filtered = traceEvents;
        if (result && filtered.length > 0) {
            const last = filtered[filtered.length - 1];
            if (last.kind === 'message') {
                try {
                    const p = JSON.parse(last.text.trim());
                    if (p && p.status === result.status && typeof p.summary === 'string') {
                        filtered = filtered.slice(0, -1);
                    }
                } catch { /* keep */ }
            }
        }
        for (const ev of filtered) {
            if (ev.kind === 'message') {
                const f = fenceFor(ev.text);
                parts.push(`### Codex 消息\n\n${f}text\n${ev.text}\n${f}`);
            } else if (ev.kind === 'command') {
                const outSnippet = ev.output ? `\n\n输出预览：\n${fenceFor(ev.output)}text\n${ev.output}\n${fenceFor(ev.output)}` : '';
                parts.push(`- **命令**（\`exit=${ev.exit_code}\`）：\`${safeOneLine(ev.command, 300)}\`${outSnippet}`);
            } else if (ev.kind === 'notice') {
                parts.push(`- **提示**：${safeOneLine(ev.text, 400)}`);
            }
        }
    }

    parts.push(`\n## 3. 结构化交付与诊断\n`);
    if (result) {
        const sumFence = fenceFor(result.summary || '');
        parts.push(`**状态**：\`${result.status}\`\n\n${sumFence}text\n${stripControlChars(result.summary || '')}\n${sumFence}`);
        if (Array.isArray(result.blocked_questions) && result.blocked_questions.length > 0) {
            parts.push('\n### 阻塞问题\n' + result.blocked_questions.map(q => `- ${safeOneLine(q, 500)}`).join('\n'));
        }
        if (Array.isArray(result.changed_files) && result.changed_files.length > 0) {
            parts.push('\n### 声明改动文件\n' + result.changed_files.map(f => `- \`${safeOneLine(f, 300)}\``).join('\n'));
        }
        if (Array.isArray(result.tests) && result.tests.length > 0) {
            parts.push('\n### 测试记录\n' + result.tests.map(t =>
                `- \`[${t.result}]\` ${safeOneLine(t.check, 200)} — ${safeOneLine(t.evidence, 400)}`
            ).join('\n'));
        }
        if (Array.isArray(result.remaining) && result.remaining.length > 0) {
            parts.push('\n### 剩余项 / 建议\n' + result.remaining.map(r => `- ${safeOneLine(r, 500)}`).join('\n'));
        }
    } else {
        parts.push(`（未获得合法交付 JSON：\`schema_error=${out.schema_error || 'none'}\`，\`wrapper_error=${out.wrapper_error || 'none'}\`）`);
    }

    if (out.drain_timed_out || out.logs_may_be_truncated || out.write_ownership_uncertain) {
        parts.push(`\n> 诊断标记：\`drain_timed_out=${out.drain_timed_out}\`，\`logs_may_be_truncated=${out.logs_may_be_truncated}\`，\`write_ownership_uncertain=${Boolean(out.write_ownership_uncertain)}\``);
    }

    let doc = parts.join('\n\n') + '\n';
    const buf = Buffer.from(doc, 'utf8');
    if (buf.length > MAX_TRANSCRIPT_BYTES) {
        const note = '\n\n---\n（实录超过 512 KiB，已截断；完整原始记录请查阅同目录 events.jsonl 与 result.json）\n';
        const limit = MAX_TRANSCRIPT_BYTES - Buffer.byteLength(note, 'utf8');
        doc = new StringDecoder('utf8').write(buf.subarray(0, Math.max(0, limit))) + note;
    }
    return doc;
}

const read = f => new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(f));
const json = f => JSON.parse(read(f));
const save = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2));

function normalizeForCompare(p) {
    const resolved = path.resolve(p);
    return win ? resolved.toLowerCase() : resolved;
}

function resolveNearestRealpath(targetPath) {
    const resolved = path.resolve(targetPath);
    const missing = [];
    let current = resolved;
    while (true) {
        try {
            const real = fs.realpathSync(current);
            return missing.length ? path.join(real, ...missing.reverse()) : real;
        } catch (e) {
            if (e.code !== 'ENOENT') throw e;
            const parent = path.dirname(current);
            if (parent === current) return resolved;
            missing.push(path.basename(current));
            current = parent;
        }
    }
}

function isInsideOrEqual(parentPath, childPath) {
    const rel = path.relative(normalizeForCompare(parentPath), normalizeForCompare(childPath));
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function resolveHomeDir() {
    const envOverride = win ? process.env.LOCALAPPDATA : process.env.XDG_STATE_HOME;
    let stateRoot;
    if (envOverride) {
        assert(path.isAbsolute(envOverride),
            `${win ? 'LOCALAPPDATA' : 'XDG_STATE_HOME'} must be an absolute path`);
        stateRoot = envOverride;
    } else {
        stateRoot = win ? os.homedir() : path.join(os.homedir(), '.local', 'state');
    }
    const key = createHash('sha256').update(win ? root.toLowerCase() : root).digest('hex').slice(0, 20);
    const candidate = path.join(stateRoot, 'CodexWorkerRuns', key);
    const physicalHome = resolveNearestRealpath(candidate);
    assert(!isInsideOrEqual(root, physicalHome),
        `Run state directory must be outside the repository: ${physicalHome}`);
    return candidate;
}

const home = resolveHomeDir();
const lock = path.join(home, 'active.lock');

const git = (...args) => execFileSync('git', ['--no-optional-locks', '-c', 'core.quotePath=false', ...args],
    { encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: GIT_TIMEOUT_MS }).trimEnd();
const branch = () => git('symbolic-ref', '--short', 'HEAD');
const headRev = () => git('rev-parse', '--verify', 'HEAD');
const snapshot = () => [
    'BRANCH ' + branch(),
    'HEAD ' + headRev(),
    'STATUS', git('status', '--porcelain=v1', '-uall'),
    'DIFF HEAD', git('diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD', '--'),
    'STAGED', git('diff', '--cached', '--no-ext-diff', '--no-textconv', '--stat', '--')
].join('\n') + '\n';

function listRegisteredWorktrees() {
    const raw = git('worktree', 'list', '--porcelain');
    const paths = [];
    for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) {
            const p = line.slice('worktree '.length).trim();
            if (p) {
                try { paths.push(fs.realpathSync(p)); } catch { paths.push(path.resolve(p)); }
            }
        }
    }
    return paths;
}

function inspectWorkspace({ allowWorktree = false } = {}) {
    assert(
        !process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE && !process.env.GIT_COMMON_DIR,
        'Unset GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, and GIT_COMMON_DIR before running codex-worker'
    );
    assert(git('rev-parse', '--is-inside-work-tree') === 'true', 'Not inside a Git working tree');
    assert(git('rev-parse', '--show-prefix') === '', 'Run from the Git working tree root');
    const toplevel = fs.realpathSync(git('rev-parse', '--show-toplevel'));
    assert(normalizeForCompare(toplevel) === normalizeForCompare(root),
        'Current working directory does not match Git working tree root');

    const superproject = git('rev-parse', '--show-superproject-working-tree');
    assert(!superproject, 'Git submodules are not supported by codex-worker');

    const gitDirReal = fs.realpathSync(git('rev-parse', '--absolute-git-dir'));
    const commonDirReal = fs.realpathSync(git('rev-parse', '--path-format=absolute', '--git-common-dir'));
    const dotGitStat = fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false });
    assert(dotGitStat, 'Missing .git entry at working tree root');

    const registeredWorktrees = listRegisteredWorktrees();
    let worktreeKind;
    if (dotGitStat.isDirectory() && normalizeForCompare(gitDirReal) === normalizeForCompare(commonDirReal)) {
        worktreeKind = 'primary';
    } else if (dotGitStat.isFile() && normalizeForCompare(gitDirReal) !== normalizeForCompare(commonDirReal)) {
        const isRegistered = registeredWorktrees.some(wt => normalizeForCompare(wt) === normalizeForCompare(root));
        assert(isRegistered, 'Unrecognized .git file layout (not a registered Git linked worktree)');
        worktreeKind = 'linked';
    } else {
        throw new Error('Unsupported Git repository layout (separate-git-dir or malformed .git)');
    }

    const head = headRev();
    const currentBranch = branch();

    if (worktreeKind === 'linked') {
        assert(allowWorktree, 'Git linked worktrees require explicit --allow-worktree');
    }

    const repositoryKey = createHash('sha256')
        .update(win ? commonDirReal.toLowerCase() : commonDirReal)
        .digest('hex')
        .slice(0, 20);

    return {
        root,
        branch: currentBranch,
        head,
        worktree_kind: worktreeKind,
        git_dir: gitDirReal,
        git_common_dir: commonDirReal,
        repository_key: repositoryKey,
        protected_dirs: [root, gitDirReal, commonDirReal, ...registeredWorktrees]
    };
}

function assertOutsideProtectedDirs(targetPath, protectedDirs, label) {
    const physical = resolveNearestRealpath(targetPath);
    for (const dir of protectedDirs) {
        assert(!isInsideOrEqual(dir, physical),
            `${label} must be outside all repository worktrees and Git metadata dirs: ${physical}`);
    }
}

function isUsableBinary(filePath, isJs) {
    try {
        if (!path.isAbsolute(filePath)) return false;
        if (!fs.statSync(filePath, { throwIfNoEntry: false })?.isFile()) return false;
        if (!win) {
            fs.accessSync(filePath, isJs ? fs.constants.R_OK : fs.constants.X_OK);
        }
        return true;
    } catch {
        return false;
    }
}

function resolveNativeFromNpmEntry(codexJsPath) {
    const targetMap = {
        'linux:x64': ['x86_64-unknown-linux-musl', '@openai/codex-linux-x64'],
        'linux:arm64': ['aarch64-unknown-linux-musl', '@openai/codex-linux-arm64'],
        'darwin:x64': ['x86_64-apple-darwin', '@openai/codex-darwin-x64'],
        'darwin:arm64': ['aarch64-apple-darwin', '@openai/codex-darwin-arm64'],
        'win32:x64': ['x86_64-pc-windows-msvc', '@openai/codex-win32-x64'],
        'win32:arm64': ['aarch64-pc-windows-msvc', '@openai/codex-win32-arm64']
    };
    const match = targetMap[`${process.platform}:${process.arch}`];
    if (!match) return null;
    const [triple, pkgName] = match;
    const binName = win ? 'codex.exe' : 'codex';
    const vendorRoots = [];
    try {
        const req = createRequire(codexJsPath);
        const pkgJson = req.resolve(`${pkgName}/package.json`);
        vendorRoots.push(path.join(path.dirname(pkgJson), 'vendor'));
    } catch {
        // Fallback to bundled vendor directory next to codex.js
    }
    vendorRoots.push(path.join(path.dirname(codexJsPath), '..', 'vendor'));
    for (const vendorRoot of vendorRoots) {
        const nativePath = path.join(vendorRoot, triple, 'bin', binName);
        if (isUsableBinary(nativePath, false)) return nativePath;
    }
    return null;
}

// Resolve direct native executable first, or fall back to npm JS entry point.
// Never interpolate task text into a shell.
function cli() {
    const explicit = process.env.CODEX_WORKER_BIN;
    const candidates = explicit
        ? [explicit]
        : (process.env.PATH || '').split(path.delimiter)
            .map(p => p.replace(/^"|"$/g, ''))
            .filter(p => path.isAbsolute(p) && !isInsideOrEqual(root, resolveNearestRealpath(p)))
            .flatMap(p => win
                ? [path.join(p, 'codex.exe'), path.join(p, 'node_modules/@openai/codex/bin/codex.js')]
                : [path.join(p, 'codex'), path.join(p, 'node_modules/@openai/codex/bin/codex.js')]);

    let jsFallback = null;
    for (const candidate of candidates) {
        let resolvedCandidate = candidate;
        try { resolvedCandidate = fs.realpathSync(candidate); } catch { /* keep candidate */ }
        const isJs = /\.m?js$/i.test(resolvedCandidate);
        if (win && !isJs && !/\.exe$/i.test(resolvedCandidate)) continue;
        if (!isUsableBinary(candidate, isJs)) continue;
        if (!explicit && isInsideOrEqual(root, resolvedCandidate)) continue;
        if (isJs) {
            if (!explicit) {
                const nativeBin = resolveNativeFromNpmEntry(resolvedCandidate);
                if (nativeBin) {
                    let nativeReal = nativeBin;
                    try { nativeReal = fs.realpathSync(nativeBin); } catch { /* keep nativeBin */ }
                    if (!isInsideOrEqual(root, nativeReal)) {
                        return { argv: [nativeBin], launcher_kind: 'native' };
                    }
                }
                if (!jsFallback) {
                    jsFallback = { argv: [process.execPath, candidate], launcher_kind: 'npm-js' };
                }
                continue;
            }
            return { argv: [process.execPath, candidate], launcher_kind: 'npm-js' };
        }
        return { argv: [candidate], launcher_kind: 'native' };
    }
    if (jsFallback) return jsFallback;
    throw new Error('Codex binary not found. Set CODEX_WORKER_BIN to an absolute codex executable or codex.js path');
}

// Validate only the JSON Schema subset used in delivery.schema.json. No business decisions.
function conforms(v, s) {
    if (s.type === 'string') return typeof v === 'string' && (!s.enum || s.enum.includes(v));
    if (s.type === 'array') return Array.isArray(v) && v.every(x => conforms(x, s.items));
    return s.type === 'object' && v !== null && typeof v === 'object' && !Array.isArray(v) &&
        Object.keys(v).every(k => Object.hasOwn(s.properties, k)) &&
        s.required.every(k => Object.hasOwn(v, k) && conforms(v[k], s.properties[k]));
}

function buildHandoffMarkdown(runId, ws) {
    assert(uuid.test(runId), 'Invalid run UUID for handoff');
    const file = fileFor(runId);
    const runDir = file('.');
    assert(fs.statSync(runDir, { throwIfNoEntry: false })?.isDirectory(), `Run directory not found: ${runId}`);

    const runCfg = fs.existsSync(file('run.json')) ? json(file('run.json')) : null;
    const exitData = fs.existsSync(file('exit.json')) ? json(file('exit.json')) : null;
    const resultData = fs.existsSync(file('result.json')) ? json(file('result.json')) : null;
    const origRoot = exitData?.root || runCfg?.root;
    const origBranch = exitData?.branch || runCfg?.branch;
    const origGitDir = exitData?.git_dir || runCfg?.git_dir || null;
    assert(origRoot === ws.root, 'Handoff source run does not belong to the current working tree');
    assert(origBranch === ws.branch, `Handoff source branch (${origBranch}) does not match current branch (${ws.branch})`);
    if (origGitDir) {
        assert(normalizeForCompare(origGitDir) === normalizeForCompare(ws.git_dir),
            'Handoff source run belongs to a different Git worktree instance');
    }

    const origTask = fs.existsSync(file('task.md')) ? stripControlChars(read(file('task.md'))).trim() : '';
    const origThreadId = exitData?.thread_id ||
        (fs.existsSync(file('thread_id.txt')) ? read(file('thread_id.txt')).trim() : null) ||
        runCfg?.resume || null;

    // Extract recent Codex progress from events.jsonl (bounded)
    const progressItems = [];
    if (fs.existsSync(file('events.jsonl'))) {
        try {
            const rawBuf = fs.readFileSync(file('events.jsonl'));
            const text = rawBuf.subarray(0, Math.min(rawBuf.length, 2 * 1024 * 1024)).toString('utf8');
            for (const line of text.split(/\r?\n/)) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                let ev;
                try { ev = JSON.parse(trimmed); } catch { continue; }
                if (ev?.type === 'item.completed' && ev.item) {
                    const it = ev.item;
                    if (it.type === 'agent_message' && typeof it.text === 'string') {
                        const clean = safeOneLine(it.text, 500);
                        if (!(clean.startsWith('{') && clean.includes('"status"'))) {
                            progressItems.push(`- [Codex] ${clean}`);
                        }
                    } else if (it.type === 'command_execution') {
                        progressItems.push(`- [命令 exit=${it.exit_code ?? '?'}] \`${safeOneLine(String(it.command || ''), 260)}\``);
                    }
                }
            }
        } catch { /* ignore unreadable events */ }
    }
    const recentProgress = progressItems.slice(-30);

    const stderrTail = exitData?.stderr_tail
        ? safeOneLine(exitData.stderr_tail, 600)
        : (fs.existsSync(file('stderr.log'))
            ? safeOneLine(fs.readFileSync(file('stderr.log'), 'utf8').slice(-2048), 600)
            : '');

    const currentBranch = branch();
    const currentHead = headRev();
    const statusText = git('status', '--porcelain=v1', '-uall') || '（工作区干净）';
    const diffStat = git('diff', '--no-ext-diff', '--no-textconv', '--stat', 'HEAD', '--') || '（无已跟踪文件改动）';
    let diffBody = git('diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--');
    let diffTruncated = false;
    if (diffBody.length > MAX_HANDOFF_DIFF_CHARS) {
        diffBody = diffBody.slice(0, MAX_HANDOFF_DIFF_CHARS);
        diffTruncated = true;
    }

    const parts = [];
    parts.push('# 跨账号 / 中断任务无缝交接书（Handoff）');
    parts.push([
        `- **交接来源运行 ID**：\`${runId}\``,
        `- **原线程 ID**：${origThreadId ? `\`${origThreadId}\`` : '（未建立）'}`,
        `- **原模式 / 退出状态**：\`${exitData?.mode || runCfg?.mode || 'unknown'}\` / \`exit_code=${exitData?.exit_code ?? 'unknown'}\` / \`integrity_ok=${exitData?.integrity_ok ?? 'unknown'}\``,
        `- **当前分支 / HEAD**：\`${currentBranch}\` / \`${currentHead}\``,
        ...(stderrTail ? [`- **上一轮中断摘要**：${stderrTail}`] : [])
    ].join('\n'));

    const taskFence = fenceFor(origTask);
    parts.push(`## 1. 原始任务目标、可写白名单与禁止事项（必须继续严格遵守）\n\n${taskFence}text\n${origTask}\n${taskFence}`);

    const progressLines = [];
    if (resultData?.summary) {
        progressLines.push(`**上一轮已产出摘要**（\`status=${resultData.status}\`）：${safeOneLine(resultData.summary, 800)}`);
    }
    if (Array.isArray(resultData?.remaining) && resultData.remaining.length > 0) {
        progressLines.push('**上一轮记录的剩余项**：\n' + resultData.remaining.map(r => `- ${safeOneLine(r, 400)}`).join('\n'));
    }
    if (Array.isArray(resultData?.blocked_questions) && resultData.blocked_questions.length > 0) {
        progressLines.push('**上一轮遗留问题**：\n' + resultData.blocked_questions.map(q => `- ${safeOneLine(q, 400)}`).join('\n'));
    }
    if (recentProgress.length > 0) {
        progressLines.push('**上一轮最近执行轨迹（最多 30 条）**：\n' + recentProgress.join('\n'));
    }
    parts.push(`## 2. 上一账号已完成进度与上下文\n\n${progressLines.length ? progressLines.join('\n\n') : '（上一轮尚未产生公开执行进度）'}`);

    const stFence = fenceFor(statusText);
    const statFence = fenceFor(diffStat);
    let wsSection = `## 3. 当前工作区真实半成品状态\n\n### git status\n\n${stFence}text\n${statusText}\n${stFence}\n\n### git diff --stat HEAD\n\n${statFence}text\n${diffStat}\n${statFence}`;
    if (diffBody.trim()) {
        const cleanDiff = redactSecrets(stripControlChars(diffBody));
        const dFence = fenceFor(cleanDiff);
        wsSection += `\n\n### 当前 Diff 预览${diffTruncated ? '（已截断至 32 KiB，请直接阅读仓库实际文件）' : ''}\n\n${dFence}diff\n${cleanDiff}\n${dFence}`;
    }
    parts.push(wsSection);

    parts.push([
        '## 4. 续接执行要求',
        '1. 上一账号因额度耗尽或中断已停止，本次由新账号/新线程承接继续完成任务。',
        '2. **务必先核查工作区中已经存在的半成品改动**，保留其中正确实现，不要盲目重写或回滚已有正确改动。',
        '3. 严格遵守第 1 节中的可写文件路径白名单与所有禁止事项（禁止 Git 写操作、提交、推送、切分支等）。',
        '4. 补全剩余改动后运行任务指定的验收检查，并严格按输出 JSON Schema 返回结果（`changed_files` 列出本轮你实际修改的文件，并在 `summary` 中说明哪些是承接已有改动、哪些是本轮新增改动）。'
    ].join('\n'));

    return parts.join('\n\n') + '\n';
}

function loadLocalWorkerConfig() {
    const cfgPath = process.env.CODEX_WORKER_CONFIG || path.join(os.homedir(), '.codex-worker.json');
    if (!path.isAbsolute(cfgPath)) return {};
    if (isInsideOrEqual(root, resolveNearestRealpath(cfgPath))) return {};
    if (!fs.statSync(cfgPath, { throwIfNoEntry: false })?.isFile()) return {};
    try {
        const parsed = json(cfgPath);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function parseArgs(argv) {
    if (argv[0] === 'dir' && argv.length === 1) return { kind: 'dir' };
    if (argv[0] === '--worker' && argv.length === 2) return { kind: 'worker', id: argv[1] };

    let detach = false;
    let allowFailedResume = false;
    let allowWorktree = false;
    let progress = 'auto';
    let tier = null;
    let account = null;
    let title = null;
    let model = null;
    let reasoning = null;
    let profile = null;
    let codexHome = process.env.CODEX_WORKER_HOME || null;
    let handoffFrom = null;
    let optionsEnded = false;
    const positional = [];
    const readOptVal = (arg, name, idxRef) => {
        if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
        const next = argv[++idxRef.i];
        assert(next && !next.startsWith('-'), `${name} requires a value`);
        return next;
    };
    const idxRef = { i: 0 };
    for (; idxRef.i < argv.length; idxRef.i++) {
        const arg = argv[idxRef.i];
        if (!optionsEnded && arg === '--') {
            optionsEnded = true;
        } else if (!optionsEnded && arg === '--detach') {
            detach = true;
        } else if (!optionsEnded && arg === '--allow-failed-resume') {
            allowFailedResume = true;
        } else if (!optionsEnded && arg === '--allow-worktree') {
            allowWorktree = true;
        } else if (!optionsEnded && (arg === '--progress' || arg.startsWith('--progress='))) {
            const val = readOptVal(arg, '--progress', idxRef);
            assert(VALID_PROGRESS.has(val), `Invalid --progress value: ${val} (expected auto|on|off)`);
            progress = val;
        } else if (!optionsEnded && (arg === '--tier' || arg.startsWith('--tier='))) {
            tier = readOptVal(arg, '--tier', idxRef);
            assert(VALID_TIERS.has(tier), `Invalid --tier value: ${tier} (expected light|standard|deep)`);
        } else if (!optionsEnded && (arg === '--account' || arg.startsWith('--account='))) {
            account = readOptVal(arg, '--account', idxRef);
            assert(account && !/[\s\0]/.test(account), `Invalid --account name: ${account}`);
        } else if (!optionsEnded && (arg === '--title' || arg.startsWith('--title='))) {
            title = safeOneLine(readOptVal(arg, '--title', idxRef), 80);
            assert(title.length > 0, '--title must not be empty');
        } else if (!optionsEnded && (arg === '--model' || arg.startsWith('--model='))) {
            model = readOptVal(arg, '--model', idxRef);
            assert(model && !/[\s\0]/.test(model), `Invalid --model value: ${model}`);
        } else if (!optionsEnded && (arg === '--reasoning' || arg.startsWith('--reasoning=') || arg === '--effort' || arg.startsWith('--effort='))) {
            const flagName = arg.startsWith('--effort') ? '--effort' : '--reasoning';
            reasoning = readOptVal(arg, flagName, idxRef);
            assert(VALID_REASONING.has(reasoning), `Invalid ${flagName} value: ${reasoning} (expected low|medium|high|xhigh)`);
        } else if (!optionsEnded && (arg === '--profile' || arg.startsWith('--profile='))) {
            profile = readOptVal(arg, '--profile', idxRef);
            assert(profile && !/[\s\0]/.test(profile), `Invalid --profile value: ${profile}`);
        } else if (!optionsEnded && (arg === '--codex-home' || arg.startsWith('--codex-home='))) {
            codexHome = readOptVal(arg, '--codex-home', idxRef);
        } else if (!optionsEnded && (arg === '--handoff-from' || arg.startsWith('--handoff-from='))) {
            handoffFrom = readOptVal(arg, '--handoff-from', idxRef);
            assert(uuid.test(handoffFrom), `Invalid --handoff-from UUID: ${handoffFrom}`);
        } else if (!optionsEnded && arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            positional.push(arg);
        }
    }

    if (positional[0] === 'handoff') {
        assert(positional.length === 2 || positional.length === 3,
            'Usage: node run.mjs [--allow-worktree] handoff RUN_UUID [OUT_FILE]');
        assert(!detach && !allowFailedResume && !tier && !account && !title && !model && !reasoning && !profile && !handoffFrom,
            'handoff only supports --allow-worktree');
        return { kind: 'handoff', allowWorktree, runId: positional[1], outFile: positional[2] || null };
    }

    const [mode, task, previous, ...extra] = positional;
    assert(VALID_MODES.has(mode) && task && !extra.length,
        'Usage: node run.mjs [--detach] [--allow-worktree] [--allow-failed-resume] [--progress=auto|on|off] [--title TEXT] [--tier light|standard|deep] [--account NAME] [--model M] [--reasoning|--effort low|medium|high|xhigh] [--profile P] [--codex-home DIR] [--handoff-from RUN_UUID] [--] review|write|write-auto TASK_UTF8 [PREVIOUS_RUN_UUID] | node run.mjs [--allow-worktree] handoff RUN_UUID [OUT_FILE] | node run.mjs dir');
    assert(!(handoffFrom && previous !== undefined),
        '--handoff-from starts a fresh thread and cannot be combined with PREVIOUS_RUN_UUID resume');

    const localCfg = loadLocalWorkerConfig();
    if (tier) {
        const tierDef = { ...DEFAULT_TIERS[tier], ...(localCfg.tiers?.[tier] || {}) };
        if (!model && typeof tierDef.model === 'string' && tierDef.model.trim()) model = tierDef.model.trim();
        if (!reasoning && typeof tierDef.reasoning === 'string' && VALID_REASONING.has(tierDef.reasoning)) {
            reasoning = tierDef.reasoning;
        }
        if (!profile && typeof tierDef.profile === 'string' && tierDef.profile.trim()) profile = tierDef.profile.trim();
    }
    if (account) {
        const mapped = localCfg.accounts?.[account];
        assert(typeof mapped === 'string' && mapped.trim(),
            `Account "${account}" not found in local config (~/.codex-worker.json -> accounts.${account})`);
        if (!codexHome) codexHome = mapped.trim();
    }
    if (codexHome !== null) {
        assert(path.isAbsolute(codexHome), '--codex-home / CODEX_WORKER_HOME must be an absolute path');
        assert(!isInsideOrEqual(root, resolveNearestRealpath(codexHome)),
            `CODEX_HOME must be outside the repository: ${codexHome}`);
    }
    return { kind: 'run', detach, allowFailedResume, allowWorktree, progress, tier, account, title, model, reasoning, profile, codexHome, handoffFrom, mode, task, previous };
}

function writeAllSync(fd, buf) {
    let offset = 0;
    while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset);
        if (written <= 0) throw new Error('Short write while persisting log output');
        offset += written;
    }
}

const fileFor = id => name => path.join(home, id, name);

function releaseLock(id) {
    try {
        if (fs.existsSync(lock) && read(lock) === id) fs.unlinkSync(lock);
    } catch (e) {
        if (e.code !== 'ENOENT') throw e;
    }
}

function policyForMode(mode) {
    if (mode === 'review') {
        return ['--sandbox', 'read-only', '-c', 'approval_policy="never"', '-c', 'approvals_reviewer="user"'];
    }
    if (mode === 'write') {
        return ['--sandbox', 'workspace-write', '-c', 'approval_policy="never"', '-c', 'approvals_reviewer="user"'];
    }
    if (mode === 'write-auto') {
        return ['--approve-for-me'];
    }
    throw new Error(`Unsupported mode: ${mode}`);
}

async function executeWorker(id, { progressEnabled = false } = {}) {
    const file = fileFor(id);
    assert(!fs.existsSync(file('exit.json')), 'Run already finalized');

    // One-time claim prevents duplicate worker execution for the same run id.
    // Never release active.lock if claiming fails.
    const startedAt = new Date().toISOString();
    fs.writeFileSync(file('worker.claim'), JSON.stringify({
        runner_pid: process.pid,
        claimed_at: startedAt
    }, null, 2), { flag: 'wx' });

    assert.equal(read(lock), id, 'Active lock does not match run id');
    const cfg = json(file('run.json'));
    assert.equal(cfg.id, id, 'run.json id mismatch');
    assert(VALID_MODES.has(cfg.mode), `Invalid mode in run.json: ${cfg.mode}`);
    assert(Array.isArray(cfg.cli) && cfg.cli.length >= 1, 'Invalid cli configuration in run.json');

    const launcherKind = cfg.launcher_kind || 'unknown';
    const codexHomeDir = resolveCodexHomeDir(cfg.codex_home);
    const cfgDefaults = readCodexConfigDefaults(codexHomeDir);
    const out = {
        id,
        dir: file('.'),
        root,
        branch: cfg.branch,
        worktree_kind: cfg.worktree_kind || 'primary',
        repository_key: cfg.repository_key || null,
        git_dir: cfg.git_dir || null,
        head_before: cfg.head || null,
        head_after: null,
        mode: cfg.mode,
        launcher_kind: launcherKind,
        title: cfg.title || null,
        tier: cfg.tier || null,
        account: cfg.account || null,
        model: cfg.model || null,
        reasoning: cfg.reasoning || null,
        effective_model: cfg.model || cfgDefaults.model || null,
        effective_reasoning: cfg.reasoning || cfgDefaults.reasoning || null,
        usage: null,
        profile: cfg.profile || null,
        codex_home_custom: Boolean(cfg.codex_home),
        runner_pid: process.pid,
        started_at: cfg.started_at || startedAt,
        finished_at: null,
        previous_run_id: cfg.previous_run_id || null,
        handoff_from_run_id: cfg.handoff_from_run_id || null,
        resume_thread_id: cfg.resume || null,
        thread_id: null,
        thread_match: false,
        exit_code: null,
        signal: null,
        same_branch: false,
        same_head: false,
        schema_ok: false,
        integrity_ok: false,
        drain_timed_out: false,
        stdout_ended: false,
        stderr_ended: false,
        logs_may_be_truncated: false,
        jsonl_parse_errors: 0,
        turn_completed_seen: false
    };

    let parsedResult = null;
    let eventsFd = null;
    let errorsFd = null;
    let childSpawned = false;
    let childExited = false;
    let taskText = '';
    const traceEvents = [];

    try {
        const ws = inspectWorkspace({ allowWorktree: cfg.worktree_kind === 'linked' });
        assert(ws.root === cfg.root && ws.branch === cfg.branch, 'Workspace root or branch changed before worker start');
        if (cfg.git_dir) {
            assert(normalizeForCompare(ws.git_dir) === normalizeForCompare(cfg.git_dir),
                'Git directory identity changed before worker start');
        }
        out.head_before = ws.head;
        if (cfg.head) {
            assert(ws.head === cfg.head, 'Git HEAD changed before worker start');
        }
        fs.writeFileSync(file('before.txt'), snapshot());

        const policy = policyForMode(cfg.mode);
        const [exe, ...prefix] = cfg.cli;
        const modelArgs = [
            ...(cfg.model ? ['-m', cfg.model] : []),
            ...(cfg.reasoning ? ['-c', `model_reasoning_effort="${cfg.reasoning}"`] : []),
            ...(cfg.profile ? ['-p', cfg.profile] : [])
        ];
        const args = [
            ...prefix, 'exec', ...policy, ...modelArgs,
            '--json', '--output-schema', schema, '-o', file('result.json'),
            ...(cfg.resume ? ['resume', cfg.resume] : []),
            '-'
        ];
        taskText = read(file('task.md'));
        const prompt = [
            '本轮范围以末尾任务为准。只在当前项目工作。禁止 Git 写操作（commit、push、checkout、switch、reset、stash 等）、创建项目副本或 worktree、或启动脱离当前沙箱的外部独立 CLI 代理（Codex 原生受控子代理可沿用当前 Codex 配置做只读探索或受控协作，但同样不得创建 worktree、不得做 Git 写操作且严格服从本轮可写白名单与禁止事项）。',
            cfg.mode === 'review'
                ? '只读评审，禁止修改、创建或删除任何文件。'
                : '仅可修改或创建任务中明确允许的文件路径；若任务未明确列出可写路径或范围不清，停止并返回 status=blocked。',
            '严格按输出 JSON Schema 返回结果：changed_files 只列本轮实际改动的仓库相对路径；tests 逐项给出 check、result（passed/failed/not_run）和 evidence（未运行写 not_run 及原因）；需要主控决策或信息缺失时停止，设 status=blocked 并填写 blocked_questions；其他未完成项设 status=incomplete 并填写 remaining；全部完成待验收设 status=ready_for_review；无内容字段用空数组。',
            taskText
        ].join('\n\n');

        eventsFd = fs.openSync(file('events.jsonl'), 'w');
        errorsFd = fs.openSync(file('stderr.log'), 'w');
        const childEnv = cfg.codex_home ? { ...process.env, CODEX_HOME: cfg.codex_home } : process.env;
        const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv });

        let closedResolved = false;
        const closed = new Promise(resolve => {
            child.once('close', () => { closedResolved = true; resolve(); });
        });
        const exited = once(child, 'exit');

        child.once('spawn', () => {
            childSpawned = true;
            try {
                save(file('pid.json'), {
                    runner: process.pid,
                    codex: child.pid,
                    launcher_kind: launcherKind
                });
            } catch (e) {
                out.pid_error = out.pid_error || e.message;
            }
        });

        const stdoutDecoder = new StringDecoder('utf8');
        const stderrDecoder = new StringDecoder('utf8');
        let pending = '';
        let skipOversizedLine = false;
        let tail = '';
        let eventsWriteFailed = false;
        let errorsWriteFailed = false;

        const processJsonlLine = line => {
            const trimmed = line.trim();
            if (!trimmed) return;
            let ev;
            try {
                ev = JSON.parse(trimmed);
            } catch {
                out.jsonl_parse_errors += 1;
                return;
            }
            if (ev && ev.type === 'thread.started' && uuid.test(ev.thread_id) && !out.thread_id) {
                out.thread_id = ev.thread_id;
                writeProgressLine(progressEnabled, `[codex-worker] thread=${ev.thread_id}`);
                try {
                    fs.writeFileSync(file('thread_id.txt'), ev.thread_id);
                } catch (e) {
                    out.log_error = out.log_error || e.message;
                }
            }
            if (ev && ev.type === 'item.completed' && ev.item) {
                const it = ev.item;
                if (it.type === 'agent_message' && typeof it.text === 'string') {
                    const clean = redactSecrets(stripControlChars(it.text));
                    if (traceEvents.length < MAX_TRANSCRIPT_EVENTS) {
                        traceEvents.push({ kind: 'message', text: clean.slice(0, 16384) });
                    }
                    const trimmedMsg = clean.trim();
                    if (!(trimmedMsg.startsWith('{') && trimmedMsg.includes('"status"'))) {
                        writeProgressLine(progressEnabled, `[codex] ${safeOneLine(trimmedMsg)}`);
                    }
                } else if (it.type === 'command_execution') {
                    const cmdText = redactSecrets(stripControlChars(String(it.command || '')));
                    const outText = redactSecrets(stripControlChars(String(it.aggregated_output || ''))).slice(0, 4096);
                    if (traceEvents.length < MAX_TRANSCRIPT_EVENTS) {
                        traceEvents.push({
                            kind: 'command',
                            command: cmdText.slice(0, 1024),
                            exit_code: typeof it.exit_code === 'number' ? it.exit_code : null,
                            output: outText
                        });
                    }
                    writeProgressLine(progressEnabled, `[cmd exit=${it.exit_code ?? '?'}] ${safeOneLine(cmdText, 180)}`);
                } else if (it.type === 'error' && typeof it.message === 'string') {
                    const noticeText = redactSecrets(stripControlChars(it.message));
                    if (traceEvents.length < MAX_TRANSCRIPT_EVENTS) {
                        traceEvents.push({ kind: 'notice', text: noticeText.slice(0, 1024) });
                    }
                    writeProgressLine(progressEnabled, `[notice] ${safeOneLine(noticeText)}`);
                }
            }
            if (ev && ev.type === 'turn.completed') {
                out.turn_completed_seen = true;
                if (ev.usage && typeof ev.usage === 'object') {
                    out.usage = {};
                    for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']) {
                        if (Number.isFinite(ev.usage[key])) out.usage[key] = ev.usage[key];
                    }
                }
            }
        };

        const feedStdoutText = text => {
            if (!text) return;
            let cursor = 0;
            while (cursor < text.length) {
                const nl = text.indexOf('\n', cursor);
                if (nl === -1) {
                    const piece = text.slice(cursor);
                    if (!skipOversizedLine) {
                        if (pending.length + piece.length > MAX_JSONL_LINE_CHARS) {
                            skipOversizedLine = true;
                            pending = '';
                            out.jsonl_line_overflow = true;
                        } else {
                            pending += piece;
                        }
                    }
                    break;
                }
                const segment = text.slice(cursor, nl);
                cursor = nl + 1;
                if (skipOversizedLine) {
                    skipOversizedLine = false;
                    pending = '';
                    continue;
                }
                if (pending.length + segment.length > MAX_JSONL_LINE_CHARS) {
                    pending = '';
                    out.jsonl_line_overflow = true;
                    continue;
                }
                processJsonlLine(pending + segment);
                pending = '';
            }
        };

        child.stdout.once('end', () => { out.stdout_ended = true; });
        child.stderr.once('end', () => { out.stderr_ended = true; });
        child.stdout.on('error', e => { out.stream_error = out.stream_error || e.message; });
        child.stderr.on('error', e => { out.stream_error = out.stream_error || e.message; });
        child.stdin.on('error', e => { out.stdin_error = out.stdin_error || e.message; });

        child.stdout.on('data', chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            if (!eventsWriteFailed) {
                try {
                    writeAllSync(eventsFd, buf);
                } catch (e) {
                    eventsWriteFailed = true;
                    out.log_error = out.log_error || e.message;
                }
            }
            try {
                feedStdoutText(stdoutDecoder.write(buf));
            } catch (e) {
                out.stream_error = out.stream_error || e.message;
            }
        });

        child.stderr.on('data', chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            if (!errorsWriteFailed) {
                try {
                    writeAllSync(errorsFd, buf);
                } catch (e) {
                    errorsWriteFailed = true;
                    out.log_error = out.log_error || e.message;
                }
            }
            try {
                tail = (tail + stderrDecoder.write(buf)).slice(-4096);
            } catch (e) {
                out.stream_error = out.stream_error || e.message;
            }
        });

        child.stdin.end(Buffer.from(prompt, 'utf8'));

        [out.exit_code, out.signal] = await exited;
        childExited = true;

        if (!closedResolved) {
            // Bounded drain after direct child exit to avoid hanging forever when a
            // Windows grandchild (e.g. conhost.exe or an MCP server) inherited stdio pipes.
            let timer;
            const timedOut = await Promise.race([
                closed.then(() => false),
                new Promise(resolve => {
                    timer = setTimeout(() => resolve(true), DRAIN_TIMEOUT_MS);
                    timer.unref();
                })
            ]);
            clearTimeout(timer);
            out.drain_timed_out = timedOut;
        }

        child.stdout.removeAllListeners('data');
        child.stderr.removeAllListeners('data');
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();

        feedStdoutText(stdoutDecoder.end());
        if (!skipOversizedLine && pending.trim()) processJsonlLine(pending);
        tail = (tail + stderrDecoder.end()).slice(-4096);

        out.stderr_tail = tail;
        out.thread_match = !!out.thread_id && (!cfg.resume || cfg.resume === out.thread_id);
    } catch (e) {
        out.wrapper_error = e.message;
    } finally {
        if (eventsFd !== null) {
            try { fs.closeSync(eventsFd); } catch (e) { out.log_error = out.log_error || e.message; }
        }
        if (errorsFd !== null) {
            try { fs.closeSync(errorsFd); } catch (e) { out.log_error = out.log_error || e.message; }
        }
    }

    try {
        const effective = await readCodexThreadEffective(codexHomeDir, out.thread_id);
        if (effective.model) out.effective_model = effective.model;
        if (effective.reasoning) out.effective_reasoning = effective.reasoning;
    } catch { }

    out.logs_may_be_truncated = out.drain_timed_out || Boolean(out.log_error) || Boolean(out.stream_error);

    if (!out.wrapper_error) {
        const resultPath = file('result.json');
        try {
            if (!fs.existsSync(resultPath)) {
                out.schema_error = 'result.json not written';
            } else {
                const parsed = json(resultPath);
                if (conforms(parsed, json(schema))) {
                    out.schema_ok = true;
                    parsedResult = parsed;
                } else {
                    out.schema_error = 'result.json does not conform to delivery.schema.json';
                }
            }
        } catch (e) {
            out.schema_error = e.message;
        }
    }

    try {
        fs.writeFileSync(file('after.txt'), snapshot());
        out.same_branch = branch() === cfg.branch;
        out.head_after = headRev();
        out.same_head = out.head_before !== null && out.head_after === out.head_before;
    } catch (e) {
        out.git_error = e.message;
    }

    if (launcherKind === 'npm-js' && out.signal !== null) {
        out.write_ownership_uncertain = true;
    }

    out.finished_at = new Date().toISOString();
    out.integrity_ok =
        out.exit_code === 0 &&
        out.signal === null &&
        !out.wrapper_error &&
        !out.stdin_error &&
        !out.git_error &&
        !out.log_error &&
        !out.stream_error &&
        !out.write_ownership_uncertain &&
        out.same_branch === true &&
        out.same_head === true &&
        out.thread_match === true &&
        out.schema_ok === true;

    // Optional presentation artifact: failures here NEVER alter integrity_ok, exit_code, or lock release.
    try {
        const transcriptPath = file('transcript.md');
        const transcriptTmp = file('transcript.tmp');
        const md = buildTranscriptMarkdown({ cfg, out, taskText, traceEvents, result: parsedResult });
        fs.writeFileSync(transcriptTmp, md, 'utf8');
        fs.renameSync(transcriptTmp, transcriptPath);
        out.transcript_path = transcriptPath;
    } catch (e) {
        out.presentation_warning = e.message;
    }

    save(file('exit.tmp'), out);
    fs.renameSync(file('exit.tmp'), file('exit.json'));

    writeProgressLine(
        progressEnabled,
        `[codex-worker] done integrity_ok=${out.integrity_ok} exit_code=${out.exit_code} status=${parsedResult?.status || 'none'}`
    );

    if ((!childSpawned || childExited) && !out.write_ownership_uncertain) {
        releaseLock(id);
    }
    return { out, result: parsedResult };
}

const cmd = parseArgs(process.argv.slice(2));
if (cmd.kind === 'dir') {
    console.log(home);
} else if (cmd.kind === 'handoff') {
    const ws = inspectWorkspace({ allowWorktree: cmd.allowWorktree });
    assertOutsideProtectedDirs(home, ws.protected_dirs, 'Run state directory');
    const md = buildHandoffMarkdown(cmd.runId, ws);
    if (cmd.outFile) {
        const outAbs = path.resolve(cmd.outFile);
        assertOutsideProtectedDirs(outAbs, ws.protected_dirs, 'Handoff output file');
        fs.mkdirSync(path.dirname(outAbs), { recursive: true });
        fs.writeFileSync(outAbs, md, 'utf8');
        console.log(JSON.stringify({
            ok: true,
            handoff_from: cmd.runId,
            output_file: outAbs,
            bytes: Buffer.byteLength(md, 'utf8')
        }, null, 2));
    } else {
        process.stdout.write(md);
    }
} else {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });

    if (cmd.kind === 'worker') {
        assert(uuid.test(cmd.id), 'Invalid worker run id');
        await executeWorker(cmd.id);
    } else {
        const ws = inspectWorkspace({ allowWorktree: cmd.allowWorktree });
        assertOutsideProtectedDirs(home, ws.protected_dirs, 'Run state directory');
        if (cmd.codexHome) {
            assertOutsideProtectedDirs(cmd.codexHome, ws.protected_dirs, 'CODEX_HOME');
        }
        const spec = read(cmd.task);
        assert(spec.trim() && !spec.includes('\0'), 'Expected a non-empty UTF-8 task file');
        const resolvedTitle = cmd.title || extractTaskTitle(spec);

        const resolvedCli = cli();
        const id = randomUUID();
        const file = fileFor(id);
        const config = {
            id,
            root: ws.root,
            branch: ws.branch,
            head: ws.head,
            worktree_kind: ws.worktree_kind,
            repository_key: ws.repository_key,
            git_dir: ws.git_dir,
            mode: cmd.mode,
            cli: resolvedCli.argv,
            launcher_kind: resolvedCli.launcher_kind,
            ...(resolvedTitle ? { title: resolvedTitle } : {}),
            ...(cmd.tier ? { tier: cmd.tier } : {}),
            ...(cmd.account ? { account: cmd.account } : {}),
            ...(cmd.model ? { model: cmd.model } : {}),
            ...(cmd.reasoning ? { reasoning: cmd.reasoning } : {}),
            ...(cmd.profile ? { profile: cmd.profile } : {}),
            ...(cmd.codexHome ? { codex_home: cmd.codexHome } : {}),
            started_at: new Date().toISOString()
        };

        if (cmd.handoffFrom) {
            const srcDir = path.join(home, cmd.handoffFrom);
            assert(fs.statSync(srcDir, { throwIfNoEntry: false })?.isDirectory(),
                `Handoff source run not found: ${cmd.handoffFrom}`);
            const srcMeta = fs.existsSync(path.join(srcDir, 'exit.json'))
                ? json(path.join(srcDir, 'exit.json'))
                : json(path.join(srcDir, 'run.json'));
            assert(srcMeta.root === ws.root, 'Handoff source run does not belong to the current working tree');
            assert(srcMeta.branch === ws.branch,
                `Handoff source branch (${srcMeta.branch}) does not match current branch (${ws.branch})`);
            if (srcMeta.git_dir) {
                assert(normalizeForCompare(srcMeta.git_dir) === normalizeForCompare(ws.git_dir),
                    'Handoff source run belongs to a different Git worktree instance');
            }
            config.handoff_from_run_id = cmd.handoffFrom;
        }

        if (cmd.previous !== undefined) {
            assert(uuid.test(cmd.previous), 'Invalid previous run UUID');
            const prev = json(path.join(home, cmd.previous, 'exit.json'));
            assert(
                prev.id === cmd.previous &&
                prev.root === ws.root &&
                prev.branch === ws.branch &&
                (!prev.git_dir || normalizeForCompare(prev.git_dir) === normalizeForCompare(ws.git_dir)) &&
                uuid.test(prev.thread_id) &&
                prev.thread_match === true &&
                prev.same_branch === true,
                'Invalid prior run, branch, worktree, or thread'
            );
            const prevHealthy = typeof prev.integrity_ok === 'boolean'
                ? prev.integrity_ok
                : (prev.exit_code === 0 && !prev.signal && !prev.wrapper_error && !prev.stdin_error && !prev.git_error && prev.schema_ok === true);
            assert(prevHealthy || cmd.allowFailedResume,
                'Prior run did not pass integrity checks (pass --allow-failed-resume to explicitly resume a failed run)');
            config.previous_run_id = cmd.previous;
            config.resume = prev.thread_id;
        }

        fs.writeFileSync(lock, id, { flag: 'wx' });
        let logFd = null;
        let handoffComplete = false;
        try {
            fs.mkdirSync(file('.'));
            save(file('run.json'), config);
            fs.writeFileSync(file('task.md'), spec);
            if (cmd.detach) {
                logFd = fs.openSync(file('wrapper.log'), 'a');
                const job = spawn(process.execPath, [self, '--worker', id], {
                    detached: true, windowsHide: true, stdio: ['ignore', logFd, logFd]
                });
                await once(job, 'spawn');
                handoffComplete = true;
                job.unref();
                fs.closeSync(logFd);
                logFd = null;
                console.log(JSON.stringify({ id, dir: file('.'), runner_pid: job.pid, detached: true }));
            }
        } catch (e) {
            if (logFd !== null) {
                try { fs.closeSync(logFd); } catch { /* ignore */ }
            }
            if (!handoffComplete) releaseLock(id);
            throw e;
        }

        if (!cmd.detach) {
            const progressEnabled = cmd.progress === 'on' || cmd.progress === 'auto';
            writeProgressLine(
                true,
                `[codex-worker] started id=${id} mode=${cmd.mode} launcher=${config.launcher_kind} dir=${file('.')}`
            );
            const { out, result } = await executeWorker(id, { progressEnabled });
            console.log(JSON.stringify({ ...out, result }, null, 2));
            if (out.integrity_ok) {
                process.exitCode = 0;
            } else if (typeof out.exit_code === 'number' && out.exit_code !== 0) {
                process.exitCode = out.exit_code;
            } else {
                process.exitCode = 1;
            }
        }
    }
}
