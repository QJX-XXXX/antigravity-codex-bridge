#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';

let DatabaseSync = null;
try { ({ DatabaseSync } = await import('node:sqlite')); } catch { }

const win = process.platform === 'win32';
const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function lookupThreadModels(threadIds) {
    if (!DatabaseSync || process.env.CODEX_MONITOR_DISABLE_CODEX_DB === '1') return new Map();
    const ids = [...new Set(threadIds.filter(id => typeof id === 'string' && UUID_RE.test(id)))];
    if (!ids.length) return new Map();
    try {
        const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
        const db = new DatabaseSync(path.join(codexHome, 'state_5.sqlite'), { readOnly: true });
        try {
            const rows = db.prepare(`SELECT id, model, reasoning_effort FROM threads WHERE id IN (${ids.map(() => '?').join(', ')})`).all(...ids);
            return new Map(rows.map(row => [row.id, { model: row.model, reasoning: row.reasoning_effort }]));
        } finally {
            db.close();
        }
    } catch {
        return new Map();
    }
}
const PROJECT_KEY_RE = /^[a-f0-9]{20}$/i;
const MAX_TEXT_BYTES = 512 * 1024;
const MAX_EVENTS_BYTES = 2 * 1024 * 1024;
const MAX_EVENTS_PER_RUN = 400;
const MAX_RUNS_PER_PROJECT = 100;
const MAX_PROJECTS = 64;
const MAX_SSE_CLIENTS = 16;
const ACTIVE_POLL_MS = 900;
const IDLE_POLL_MS = 3000;

function normalizeForCompare(p) {
    const resolved = path.resolve(p);
    return win ? resolved.toLowerCase() : resolved;
}

function isInsideOrEqual(parentPath, childPath) {
    const rel = path.relative(normalizeForCompare(parentPath), normalizeForCompare(childPath));
    return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

function resolveRunsRoot() {
    const envOverride = win ? process.env.LOCALAPPDATA : process.env.XDG_STATE_HOME;
    let stateRoot;
    if (envOverride) {
        if (!path.isAbsolute(envOverride)) {
            throw new Error(`${win ? 'LOCALAPPDATA' : 'XDG_STATE_HOME'} must be an absolute path`);
        }
        stateRoot = envOverride;
    } else {
        stateRoot = win ? os.homedir() : path.join(os.homedir(), '.local', 'state');
    }
    return path.join(stateRoot, 'CodexWorkerRuns');
}

function projectKeyForPath(dirPath) {
    const real = fs.realpathSync(dirPath);
    return createHash('sha256').update(win ? real.toLowerCase() : real).digest('hex').slice(0, 20);
}

function usage() {
    console.log([
        'Usage:',
        '  node scripts/monitor.mjs [--port <1-65535>] [--project <dir>] [--all-projects] [--open]',
        '',
        'Options:',
        '  --port <n>       Bind port on 127.0.0.1 (default: 0 = random available port)',
        '  --project <dir>  Monitor a specific project directory (default: current working directory)',
        '  --all-projects   Allow viewing all projects under CodexWorkerRuns',
        '  --open           Open the monitor URL in your default browser on startup',
        '  -h, --help       Show this help'
    ].join('\n'));
}

function parseArgs(argv) {
    const opts = { port: 0, project: null, allProjects: false, open: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') opts.help = true;
        else if (arg === '--all-projects') opts.allProjects = true;
        else if (arg === '--open') opts.open = true;
        else if (arg === '--port') {
            const val = argv[++i];
            if (!val || !/^\d+$/.test(val)) throw new Error('--port requires an integer between 0 and 65535');
            const n = Number(val);
            if (n < 0 || n > 65535) throw new Error('--port must be between 0 and 65535');
            opts.port = n;
        } else if (arg === '--project') {
            const val = argv[++i];
            if (!val || val.startsWith('-')) throw new Error('--project requires a directory path');
            opts.project = val;
        } else {
            throw new Error(`Unknown option: ${arg}`);
        }
    }
    return opts;
}

function stripControlChars(text) {
    if (typeof text !== 'string') return '';
    return text
        // Strip ANSI CSI and OSC sequences
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
        // Keep \n and \t, strip other C0/C1 control chars
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function redactSecrets(text) {
    if (typeof text !== 'string') return '';
    return text
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]')
        .replace(/\b(gh[pousr]_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
        .replace(/(Authorization\s*:\s*)([^\r\n]+)/gi, '$1[REDACTED]');
}

function safeReadBounded(baseReal, filePath, maxBytes) {
    try {
        const lstat = fs.lstatSync(filePath, { throwIfNoEntry: false });
        if (!lstat || !lstat.isFile() || lstat.isSymbolicLink()) return null;
        const real = fs.realpathSync(filePath);
        if (!isInsideOrEqual(baseReal, real)) return null;
        const fd = fs.openSync(real, 'r');
        try {
            const st = fs.fstatSync(fd);
            const size = st.size;
            const toRead = Math.min(size, maxBytes);
            const buf = Buffer.allocUnsafe(toRead);
            let offset = 0;
            while (offset < toRead) {
                const n = fs.readSync(fd, buf, offset, toRead - offset, offset);
                if (n <= 0) break;
                offset += n;
            }
            return {
                text: buf.subarray(0, offset).toString('utf8'),
                truncated: size > maxBytes,
                size,
                mtimeMs: st.mtimeMs
            };
        } finally {
            fs.closeSync(fd);
        }
    } catch {
        return null;
    }
}

function safeReadJson(baseReal, filePath) {
    const res = safeReadBounded(baseReal, filePath, MAX_TEXT_BYTES);
    if (!res || res.truncated) return null;
    try {
        return JSON.parse(res.text);
    } catch {
        return null;
    }
}

function parseEvents(baseReal, eventsPath) {
    const raw = safeReadBounded(baseReal, eventsPath, MAX_EVENTS_BYTES);
    if (!raw) return { items: [], usage: null, truncated: false, totalLines: 0 };
    const lines = raw.text.split(/\r?\n/);
    const items = [];
    let usage = null;
    let totalLines = 0;
    let truncatedItems = raw.truncated;

    for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        totalLines += 1;
        let ev;
        try { ev = JSON.parse(trimmed); } catch { continue; }
        if (!ev || typeof ev !== 'object') continue;

        if (ev.type === 'turn.completed' && ev.usage && typeof ev.usage === 'object') {
            usage = {};
            for (const key of ['input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']) {
                if (Number.isFinite(ev.usage[key])) usage[key] = ev.usage[key];
            }
        } else if (ev.type === 'item.completed' && ev.item) {
            const it = ev.item;
            if (items.length >= MAX_EVENTS_PER_RUN) {
                truncatedItems = true;
                continue;
            }
            if (it.type === 'agent_message' && typeof it.text === 'string') {
                items.push({
                    kind: 'message',
                    id: String(it.id || ''),
                    text: redactSecrets(stripControlChars(it.text)).slice(0, 16384)
                });
            } else if (it.type === 'command_execution') {
                const outputRaw = redactSecrets(stripControlChars(String(it.aggregated_output || '')));
                items.push({
                    kind: 'command',
                    id: String(it.id || ''),
                    command: redactSecrets(stripControlChars(String(it.command || ''))).slice(0, 1024),
                    exit_code: typeof it.exit_code === 'number' ? it.exit_code : null,
                    status: String(it.status || ''),
                    output: outputRaw.slice(0, 8192),
                    output_truncated: outputRaw.length > 8192
                });
            } else if (it.type === 'error' && typeof it.message === 'string') {
                items.push({
                    kind: 'notice',
                    id: String(it.id || ''),
                    text: redactSecrets(stripControlChars(it.message)).slice(0, 1024)
                });
            } else if (it.type === 'reasoning' && typeof it.text === 'string') {
                items.push({
                    kind: 'reasoning',
                    id: String(it.id || ''),
                    text: redactSecrets(stripControlChars(it.text)).slice(0, 4096)
                });
            }
        } else if (ev.type === 'item.started' && ev.item && ev.item.type === 'command_execution') {
            if (items.length < MAX_EVENTS_PER_RUN) {
                items.push({
                    kind: 'command_started',
                    id: String(ev.item.id || ''),
                    command: redactSecrets(stripControlChars(String(ev.item.command || ''))).slice(0, 1024)
                });
            }
        }
    }

    // Deduplicate command_started when matching command completed exists
    const completedCmdIds = new Set(items.filter(x => x.kind === 'command' && x.id).map(x => x.id));
    const filtered = items.filter(x => !(x.kind === 'command_started' && x.id && completedCmdIds.has(x.id)));

    return { items: filtered, usage, truncated: truncatedItems, totalLines };
}

const BOILERPLATE_LINE_RE = /^(?:(?:只读|继续上一轮|答复上一轮).{0,24}(?:任务|讨论|评审|复审|检查)|严禁修改|注意[:：]|请(?:先)?阅读|请重点|请作为|背景[:：]?$|[-*•]\s*`|```)/;
const LABELED_TOPIC_RE = /^(?:主题|标题|核心目标|目标|需求|核心问题|问题|任务)\s*[:：]\s*(.+)$/;

function cleanHeadline(raw, maxLen = 48) {
    let s = stripControlChars(String(raw || ''))
        .replace(/^#+\s*/, '')
        .replace(/[`*_~]/g, '')
        .replace(/（(?:严禁|注意|仅|不修改)[^）]*）/g, '')
        .replace(/\s+/g, ' ')
        .trim();
    s = s.replace(/^(?:明确拍板[:：]\s*|结论[:：]\s*|背景[:：]\s*|目标[:：]\s*|主题[:：]\s*|需求[:：]\s*|核心问题[:：]\s*|用户提出了一个很好的质疑[——\-:：]*|现在用户提出了当前最痛的真实体验问题[——\-:：]*|我们已根据上一轮深度评审完成了\s*)/, '').trim();
    const cut = s.search(/[。！？\n]/);
    if (cut >= 10 && cut <= maxLen + 8) s = s.slice(0, cut);
    s = s.replace(/[。；：:;，,]+$/, '').trim();
    return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

function extractDisplayTitle({ explicitTitle, taskText, resultSummary, runId }) {
    if (typeof explicitTitle === 'string' && explicitTitle.trim()) {
        return cleanHeadline(explicitTitle, 52);
    }
    const cleanTask = stripControlChars(String(taskText || ''));
    const lines = cleanTask.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

    // 1. Prefer explicit Markdown H1 heading in task.md (skip generic handoff wrapper title)
    for (const line of lines.slice(0, 5)) {
        const h1 = /^#\s+(.+)$/.exec(line);
        if (h1 && !/^跨账号\s*\/\s*中断任务无缝交接书/.test(h1[1].trim())) {
            const title = cleanHeadline(h1[1], 52);
            if (title) return title;
        }
    }

    // 2. Prefer explicit semantic labels (excluding 背景： so background filler doesn't beat result.summary)
    for (const line of lines) {
        const m = LABELED_TOPIC_RE.exec(line);
        if (m && m[1].trim().length >= 4) {
            const title = cleanHeadline(m[1], 48);
            if (title) return title;
        }
    }

    // 3. Fall back to structured result.summary headline when available
    if (typeof resultSummary === 'string' && resultSummary.trim()) {
        const firstLine = resultSummary.split(/\r?\n/).map(l => l.trim()).find(Boolean) || '';
        const title = cleanHeadline(firstLine, 48);
        if (title) return title;
    }

    // 4. First non-boilerplate meaningful line in task.md
    for (const line of lines) {
        if (BOILERPLATE_LINE_RE.test(line)) continue;
        const title = cleanHeadline(line, 48);
        if (title.length >= 4) return title;
    }

    // 5. Ultimate fallback
    const first = cleanHeadline(lines[0] || '', 48);
    return first || runId;
}

function deriveRunState(exitData, hasLockForRun, hasClaim, hasPid) {
    if (exitData) {
        if (!exitData.integrity_ok) return 'failed';
        return 'done';
    }
    if (hasLockForRun) {
        return hasPid ? 'running' : 'starting';
    }
    if (hasClaim) return 'interrupted';
    return 'unknown';
}

function isDirNoSymlink(baseReal, dirPath) {
    const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
    const real = fs.realpathSync(dirPath);
    return isInsideOrEqual(baseReal, real);
}

function scanProjects(runsRoot, allowedKey) {
    if (!fs.existsSync(runsRoot)) return [];
    const baseReal = fs.realpathSync(runsRoot);
    let entries;
    try { entries = fs.readdirSync(baseReal); } catch { return []; }

    const projects = [];
    for (const key of entries) {
        if (!PROJECT_KEY_RE.test(key)) continue;
        if (allowedKey && key.toLowerCase() !== allowedKey.toLowerCase()) continue;
        const projDir = path.join(baseReal, key);
        if (!isDirNoSymlink(baseReal, projDir)) continue;

        const lockRes = safeReadBounded(baseReal, path.join(projDir, 'active.lock'), 128);
        const activeLockId = lockRes ? lockRes.text.trim() : null;

        let runEntries;
        try { runEntries = fs.readdirSync(projDir); } catch { continue; }

        const runDirs = [];
        for (const runId of runEntries) {
            if (!UUID_RE.test(runId)) continue;
            const runDir = path.join(projDir, runId);
            if (!isDirNoSymlink(baseReal, runDir)) continue;
            const st = fs.lstatSync(runDir);
            runDirs.push({ runId, runDir, mtimeMs: st.mtimeMs });
        }
        runDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

        let projectRootLabel = null;
        let projectWorktreeKind = null;
        let activeCount = 0;
        const runsSummary = [];

        for (const { runId, runDir, mtimeMs } of runDirs.slice(0, MAX_RUNS_PER_PROJECT)) {
            const runCfg = safeReadJson(baseReal, path.join(runDir, 'run.json'));
            const exitData = safeReadJson(baseReal, path.join(runDir, 'exit.json'));
            const resultData = safeReadJson(baseReal, path.join(runDir, 'result.json'));
            const claimData = safeReadJson(baseReal, path.join(runDir, 'worker.claim'));
            const pidData = safeReadJson(baseReal, path.join(runDir, 'pid.json'));
            const tidRes = safeReadBounded(baseReal, path.join(runDir, 'thread_id.txt'), 128);
            const taskRes = safeReadBounded(baseReal, path.join(runDir, 'task.md'), 4096);

            const rootStr = exitData?.root || runCfg?.root || null;
            if (!projectRootLabel && typeof rootStr === 'string') projectRootLabel = rootStr;
            const wtKind = exitData?.worktree_kind || runCfg?.worktree_kind || null;
            if (!projectWorktreeKind && typeof wtKind === 'string') projectWorktreeKind = wtKind;

            const state = deriveRunState(exitData, activeLockId === runId, Boolean(claimData), Boolean(pidData));
            if (state === 'running' || state === 'starting') activeCount += 1;

            const threadId = exitData?.thread_id ||
                (tidRes && UUID_RE.test(tidRes.text.trim()) ? tidRes.text.trim() : null) ||
                runCfg?.resume || null;

            const startedAt = exitData?.started_at || runCfg?.started_at || claimData?.claimed_at || new Date(mtimeMs).toISOString();
            const finishedAt = exitData?.finished_at || null;
            const taskTextSample = taskRes ? taskRes.text : '';
            const explicitTitle = exitData?.title || runCfg?.title || null;
            const displayTitle = extractDisplayTitle({
                explicitTitle,
                taskText: taskTextSample,
                resultSummary: resultData?.summary || '',
                runId
            });
            const taskPreview = taskRes
                ? stripControlChars(taskRes.text).replace(/\s+/g, ' ').trim().slice(0, 140)
                : '';

            runsSummary.push({
                id: runId,
                project_key: key,
                title: displayTitle,
                explicit_title: explicitTitle,
                mode: exitData?.mode || runCfg?.mode || 'unknown',
                branch: exitData?.branch || runCfg?.branch || null,
                launcher_kind: exitData?.launcher_kind || runCfg?.launcher_kind || null,
                model: exitData?.model || runCfg?.model || null,
                reasoning: exitData?.reasoning || runCfg?.reasoning || null,
                tier: exitData?.tier || runCfg?.tier || null,
                effective_model: exitData?.effective_model || exitData?.model || runCfg?.model || null,
                effective_reasoning: exitData?.effective_reasoning || exitData?.reasoning || runCfg?.reasoning || null,
                usage: exitData?.usage || parseEvents(baseReal, path.join(runDir, 'events.jsonl')).usage || null,
                profile: exitData?.profile || runCfg?.profile || null,
                thread_id: threadId,
                previous_run_id: exitData?.previous_run_id || runCfg?.previous_run_id || null,
                handoff_from_run_id: exitData?.handoff_from_run_id || runCfg?.handoff_from_run_id || null,
                state,
                delivery_status: resultData?.status || null,
                integrity_ok: typeof exitData?.integrity_ok === 'boolean' ? exitData.integrity_ok : null,
                exit_code: typeof exitData?.exit_code === 'number' ? exitData.exit_code : null,
                started_at: startedAt,
                finished_at: finishedAt,
                task_preview: taskPreview,
                summary_preview: typeof resultData?.summary === 'string'
                    ? stripControlChars(resultData.summary).replace(/\s+/g, ' ').trim().slice(0, 160)
                    : ''
            });
        }

        const threadModels = lookupThreadModels(runsSummary
            .filter(run => !run.effective_model || !run.effective_reasoning)
            .map(run => run.thread_id));
        for (const run of runsSummary) {
            const sqliteRow = threadModels.get(run.thread_id);
            run.effective_model ||= sqliteRow?.model || null;
            run.effective_reasoning ||= sqliteRow?.reasoning || null;
        }

        projects.push({
            key,
            name: projectRootLabel ? path.basename(projectRootLabel) : key,
            root_display: projectRootLabel || '(unknown)',
            worktree_kind: projectWorktreeKind || 'primary',
            active_lock_id: activeLockId,
            active_count: activeCount,
            run_count: runsSummary.length,
            runs: runsSummary
        });

        if (projects.length >= MAX_PROJECTS) break;
    }

    projects.sort((a, b) => {
        const aTop = a.runs[0]?.started_at || '';
        const bTop = b.runs[0]?.started_at || '';
        return bTop.localeCompare(aTop);
    });
    return projects;
}

function readRunDetail(runsRoot, allowedKey, projectKey, runId) {
    if (!PROJECT_KEY_RE.test(projectKey) || !UUID_RE.test(runId)) return null;
    if (allowedKey && projectKey.toLowerCase() !== allowedKey.toLowerCase()) return null;
    if (!fs.existsSync(runsRoot)) return null;
    const baseReal = fs.realpathSync(runsRoot);
    const projDir = path.join(baseReal, projectKey);
    const runDir = path.join(projDir, runId);
    if (!isDirNoSymlink(baseReal, projDir) || !isDirNoSymlink(baseReal, runDir)) return null;

    const lockRes = safeReadBounded(baseReal, path.join(projDir, 'active.lock'), 128);
    const activeLockId = lockRes ? lockRes.text.trim() : null;

    const runCfg = safeReadJson(baseReal, path.join(runDir, 'run.json'));
    const exitData = safeReadJson(baseReal, path.join(runDir, 'exit.json'));
    const resultData = safeReadJson(baseReal, path.join(runDir, 'result.json'));
    const claimData = safeReadJson(baseReal, path.join(runDir, 'worker.claim'));
    const pidData = safeReadJson(baseReal, path.join(runDir, 'pid.json'));
    const tidRes = safeReadBounded(baseReal, path.join(runDir, 'thread_id.txt'), 128);
    const taskRes = safeReadBounded(baseReal, path.join(runDir, 'task.md'), MAX_TEXT_BYTES);
    const beforeRes = safeReadBounded(baseReal, path.join(runDir, 'before.txt'), MAX_TEXT_BYTES);
    const afterRes = safeReadBounded(baseReal, path.join(runDir, 'after.txt'), MAX_TEXT_BYTES);
    const stderrRes = safeReadBounded(baseReal, path.join(runDir, 'stderr.log'), 64 * 1024);
    const events = parseEvents(baseReal, path.join(runDir, 'events.jsonl'));

    const state = deriveRunState(exitData, activeLockId === runId, Boolean(claimData), Boolean(pidData));
    const threadId = exitData?.thread_id ||
        (tidRes && UUID_RE.test(tidRes.text.trim()) ? tidRes.text.trim() : null) ||
        runCfg?.resume || null;

    const effectiveModel = exitData?.effective_model || exitData?.model || runCfg?.model;
    const effectiveReasoning = exitData?.effective_reasoning || exitData?.reasoning || runCfg?.reasoning;
    const sqliteRow = (!effectiveModel || !effectiveReasoning) ? lookupThreadModels([threadId]).get(threadId) : null;

    // Filter out the final raw JSON agent_message when structured result.json is shown
    let displayEvents = events.items;
    if (resultData && displayEvents.length > 0) {
        const last = displayEvents[displayEvents.length - 1];
        if (last.kind === 'message') {
            try {
                const parsed = JSON.parse(last.text.trim());
                if (parsed && parsed.status === resultData.status && typeof parsed.summary === 'string') {
                    displayEvents = displayEvents.slice(0, -1);
                }
            } catch { /* keep message */ }
        }
    }

    return {
        id: runId,
        project_key: projectKey,
        title: extractDisplayTitle({
            explicitTitle: exitData?.title || runCfg?.title || null,
            taskText: taskRes ? taskRes.text : '',
            resultSummary: resultData?.summary || '',
            runId
        }),
        root_display: exitData?.root || runCfg?.root || '(unknown)',
        branch: exitData?.branch || runCfg?.branch || null,
        mode: exitData?.mode || runCfg?.mode || 'unknown',
        launcher_kind: exitData?.launcher_kind || runCfg?.launcher_kind || null,
        model: exitData?.model || runCfg?.model || null,
        reasoning: exitData?.reasoning || runCfg?.reasoning || null,
        tier: exitData?.tier || runCfg?.tier || null,
        effective_model: effectiveModel || sqliteRow?.model || null,
        effective_reasoning: effectiveReasoning || sqliteRow?.reasoning || null,
        profile: exitData?.profile || runCfg?.profile || null,
        thread_id: threadId,
        previous_run_id: exitData?.previous_run_id || runCfg?.previous_run_id || null,
        handoff_from_run_id: exitData?.handoff_from_run_id || runCfg?.handoff_from_run_id || null,
        state,
        started_at: exitData?.started_at || runCfg?.started_at || claimData?.claimed_at || null,
        finished_at: exitData?.finished_at || null,
        task_text: taskRes ? stripControlChars(taskRes.text) : '',
        task_truncated: taskRes?.truncated || false,
        events: displayEvents,
        events_truncated: events.truncated,
        usage: exitData?.usage || events.usage || null,
        result: resultData,
        exit: exitData ? {
            exit_code: exitData.exit_code,
            signal: exitData.signal,
            integrity_ok: exitData.integrity_ok,
            schema_ok: exitData.schema_ok,
            schema_error: exitData.schema_error || null,
            wrapper_error: exitData.wrapper_error || null,
            stdin_error: exitData.stdin_error || null,
            git_error: exitData.git_error || null,
            log_error: exitData.log_error || null,
            stream_error: exitData.stream_error || null,
            presentation_warning: exitData.presentation_warning || null,
            write_ownership_uncertain: Boolean(exitData.write_ownership_uncertain),
            same_branch: exitData.same_branch,
            same_head: exitData.same_head,
            thread_match: exitData.thread_match,
            drain_timed_out: Boolean(exitData.drain_timed_out),
            logs_may_be_truncated: Boolean(exitData.logs_may_be_truncated),
            jsonl_parse_errors: exitData.jsonl_parse_errors || 0,
            turn_completed_seen: Boolean(exitData.turn_completed_seen),
            head_before: exitData.head_before || null,
            head_after: exitData.head_after || null
        } : null,
        before_snapshot: beforeRes ? stripControlChars(beforeRes.text) : '',
        after_snapshot: afterRes ? stripControlChars(afterRes.text) : '',
        stderr_preview: stderrRes ? redactSecrets(stripControlChars(stderrRes.text)).slice(-8192) : ''
    };
}

const HTML_PAGE = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Antigravity ↔ Codex Monitor</title>
<style>
  :root {
    --bg: #0d1117;
    --panel: #161b22;
    --panel-2: #1c222b;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --blue: #58a6ff;
    --blue-bg: rgba(56, 139, 253, 0.12);
    --green: #3fb950;
    --green-bg: rgba(63, 185, 80, 0.12);
    --amber: #d29922;
    --amber-bg: rgba(210, 153, 34, 0.15);
    --red: #f85149;
    --red-bg: rgba(248, 81, 73, 0.14);
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--text); font-family: var(--sans);
    font-size: 14px; line-height: 1.55; height: 100vh; display: flex; flex-direction: column;
    overflow: hidden;
  }
  header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 10px 16px; background: var(--panel); border-bottom: 1px solid var(--border);
    flex-shrink: 0; gap: 12px;
  }
  .brand { font-weight: 700; font-size: 15px; display: flex; align-items: center; gap: 10px; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 2px 9px;
    border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid var(--border);
  }
  .pill.live { color: var(--green); border-color: rgba(63,185,80,.4); background: var(--green-bg); }
  .pill.off { color: var(--amber); border-color: rgba(210,153,34,.4); background: var(--amber-bg); }
  .pill.running { color: var(--amber); border-color: rgba(210,153,34,.5); background: var(--amber-bg); }
  .pill.ready { color: var(--green); border-color: rgba(63,185,80,.4); background: var(--green-bg); }
  .pill.blocked { color: #f0883e; border-color: rgba(240,136,62,.5); background: rgba(240,136,62,.14); }
  .pill.failed { color: var(--red); border-color: rgba(248,81,73,.5); background: var(--red-bg); }
  .pill.mode { color: var(--blue); border-color: rgba(88,166,255,.35); background: var(--blue-bg); font-family: var(--mono); }
  .pill.model { color: #d2a8ff; border-color: rgba(210,168,255,.4); background: rgba(163,113,247,.14); font-family: var(--mono); }
  .pill.effort { color: #79c0ff; border-color: rgba(121,192,255,.4); background: rgba(56,139,253,.12); font-family: var(--mono); }
  .layout { display: flex; flex: 1; min-height: 0; }
  aside {
    width: 330px; background: var(--panel); border-right: 1px solid var(--border);
    display: flex; flex-direction: column; min-height: 0; flex-shrink: 0;
  }
  .aside-top { padding: 10px 12px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 8px; }
  select, button {
    background: var(--panel-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 6px 10px; font-size: 13px; cursor: pointer;
  }
  button:hover { border-color: var(--blue); }
  .thread-list { overflow-y: auto; flex: 1; padding: 8px; display: flex; flex-direction: column; gap: 6px; }
  .thread-item {
    padding: 10px 11px; border-radius: 8px; border: 1px solid transparent;
    background: transparent; cursor: pointer; text-align: left; width: 100%;
    color: var(--text); display: flex; flex-direction: column; gap: 5px;
  }
  .thread-item:hover { background: var(--panel-2); border-color: var(--border); }
  .thread-item.active { background: var(--panel-2); border-color: var(--blue); }
  .thread-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .thread-title {
    font-size: 13px; font-weight: 500; line-height: 1.4;
    display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
    overflow: hidden; white-space: normal;
  }
  .meta { font-size: 12px; color: var(--muted); font-family: var(--mono); }
  main { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; }
  .chat-head {
    padding: 12px 18px; border-bottom: 1px solid var(--border); background: var(--panel);
    display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px;
  }
  .chat-actions { display: flex; gap: 8px; flex-wrap: wrap; }
  .timeline { flex: 1; overflow-y: auto; padding: 18px 22px 40px; display: flex; flex-direction: column; gap: 18px; }
  .round-card { display: flex; flex-direction: column; gap: 12px; }
  .round-divider {
    display: flex; align-items: center; gap: 10px; color: var(--muted); font-size: 12px; font-family: var(--mono);
  }
  .round-divider::before, .round-divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }
  .bubble {
    border-radius: 10px; padding: 12px 14px; border: 1px solid var(--border);
    max-width: 980px;
  }
  .bubble.agy { background: var(--blue-bg); border-color: rgba(88,166,255,.35); }
  .bubble.codex { background: var(--green-bg); border-color: rgba(63,185,80,.32); }
  .bubble.delivery { background: var(--panel); border-color: var(--border); }
  .bubble-label {
    font-size: 12px; font-weight: 700; margin-bottom: 6px; display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .bubble.agy .bubble-label { color: var(--blue); }
  .bubble.codex .bubble-label { color: var(--green); }
  pre.plain {
    margin: 0; white-space: pre-wrap; word-break: break-word; font-family: var(--sans); font-size: 13.5px;
  }
  pre.code {
    margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; font-family: var(--mono);
    font-size: 12px; background: #0a0d12; padding: 10px; border-radius: 6px; border: 1px solid var(--border);
    max-height: 360px; overflow: auto;
  }
  details.cmd {
    background: var(--panel-2); border: 1px solid var(--border); border-radius: 8px;
    padding: 7px 11px; max-width: 980px;
  }
  details.cmd summary {
    cursor: pointer; font-family: var(--mono); font-size: 12px; color: var(--text);
    display: flex; align-items: center; gap: 8px; list-style: none;
  }
  .notice {
    font-size: 12px; color: var(--amber); background: var(--amber-bg);
    border: 1px solid rgba(210,153,34,.35); border-radius: 6px; padding: 6px 10px; max-width: 980px;
  }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
  .chip {
    font-family: var(--mono); font-size: 12px; padding: 2px 8px; border-radius: 6px;
    background: var(--panel-2); border: 1px solid var(--border);
  }
  .section-title { font-size: 12px; font-weight: 700; color: var(--muted); margin: 10px 0 4px; text-transform: uppercase; }
  .empty { color: var(--muted); text-align: center; padding: 48px 20px; }
  .toast {
    position: fixed; bottom: 16px; right: 16px; background: var(--panel-2); color: var(--text);
    border: 1px solid var(--blue); padding: 8px 14px; border-radius: 8px; font-size: 13px; display: none;
  }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>Antigravity ↔ Codex 实时对话看板</span>
    <span id="connPill" class="pill off">连接中...</span>
  </div>
  <div class="meta" id="scopeInfo">只读旁路模式 · 127.0.0.1</div>
</header>
<div class="layout">
  <aside>
    <div class="aside-top">
      <select id="projectSelect" aria-label="选择项目"></select>
      <div class="meta" id="projectStats">加载中...</div>
    </div>
    <div id="threadList" class="thread-list"></div>
  </aside>
  <main>
    <div id="chatHead" class="chat-head" style="display:none">
      <div>
        <div id="chatTitle" style="font-weight:700"></div>
        <div id="chatMeta" class="meta"></div>
      </div>
      <div class="chat-actions">
        <button id="copyResumeBtn" type="button">复制 codex resume（交互回看）</button>
        <button id="copyRunIdBtn" type="button">复制最新 run_id（受控续接）</button>
      </div>
    </div>
    <div id="timeline" class="timeline">
      <div class="empty">请从左侧选择一个线程查看 Antigravity 与 Codex 的完整交互过程</div>
    </div>
  </main>
</div>
<div id="toast" class="toast"></div>
<script>
(() => {
  const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  let token = hash.get('token') || '';
  if (token) {
    try { sessionStorage.setItem('codex_monitor_token', token); } catch {}
  } else {
    try { token = sessionStorage.getItem('codex_monitor_token') || ''; } catch {}
  }
  if (window.location.hash) {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  const connPill = document.getElementById('connPill');
  const projectSelect = document.getElementById('projectSelect');
  const projectStats = document.getElementById('projectStats');
  const threadList = document.getElementById('threadList');
  const chatHead = document.getElementById('chatHead');
  const chatTitle = document.getElementById('chatTitle');
  const chatMeta = document.getElementById('chatMeta');
  const timeline = document.getElementById('timeline');
  const copyResumeBtn = document.getElementById('copyResumeBtn');
  const copyRunIdBtn = document.getElementById('copyRunIdBtn');
  const toastEl = document.getElementById('toast');

  let projects = [];
  let selectedProjectKey = null;
  let selectedThreadKey = null;
  let currentThreads = [];
  const detailCache = new Map();
  let lastRenderedSig = '';

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.style.display = 'block';
    setTimeout(() => { toastEl.style.display = 'none'; }, 2200);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  async function apiFetch(url) {
    const res = await fetch(url, {
      headers: { 'X-Monitor-Token': token },
      cache: 'no-store'
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return res.json();
  }

  function statusMeta(run) {
    if (run.state === 'running' || run.state === 'starting') return { cls: 'running', text: '运行中' };
    if (run.state === 'interrupted') return { cls: 'off', text: '可能中断' };
    if (run.integrity_ok === false || run.state === 'failed') return { cls: 'failed', text: '异常/失败' };
    if (run.delivery_status === 'blocked') return { cls: 'blocked', text: 'blocked' };
    if (run.delivery_status === 'incomplete') return { cls: 'off', text: 'incomplete' };
    if (run.delivery_status === 'ready_for_review') return { cls: 'ready', text: 'ready' };
    return { cls: 'off', text: run.state };
  }

  function groupThreads(runs) {
    // Union runs sharing thread_id, previous_run_id, or handoff_from_run_id into one continuous timeline
    const parent = new Map();
    const find = x => {
      if (!parent.has(x)) parent.set(x, x);
      let root = x;
      while (parent.get(root) !== root) root = parent.get(root);
      let cur = x;
      while (parent.get(cur) !== root) { const next = parent.get(cur); parent.set(cur, root); cur = next; }
      return root;
    };
    const union = (a, b) => {
      if (!a || !b) return;
      const ra = find(a), rb = find(b);
      if (ra !== rb) parent.set(ra, rb);
    };

    const byThread = new Map();
    const runIds = new Set(runs.map(r => r.id));
    for (const r of runs) {
      find(r.id);
      if (r.thread_id) {
        if (byThread.has(r.thread_id)) union(r.id, byThread.get(r.thread_id));
        else byThread.set(r.thread_id, r.id);
      }
      if (r.previous_run_id && runIds.has(r.previous_run_id)) union(r.id, r.previous_run_id);
      if (r.handoff_from_run_id && runIds.has(r.handoff_from_run_id)) union(r.id, r.handoff_from_run_id);
    }

    const groups = new Map();
    for (const r of runs) {
      const root = find(r.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(r);
    }

    const threads = [];
    for (const [root, list] of groups.entries()) {
      list.sort((a, b) => (a.started_at || '').localeCompare(b.started_at || ''));
      const latest = list[list.length - 1];
      const rootRun = list[0];
      const latestThreadId = [...list].reverse().find(x => x.thread_id)?.thread_id || null;
      const hasHandoff = list.some(x => Boolean(x.handoff_from_run_id));
      const threadTitle = list.find(x => x.explicit_title)?.title || rootRun.title || latest.title || latest.id;
      threads.push({
        key: latestThreadId || ('group:' + root),
        thread_id: latestThreadId,
        title: threadTitle,
        has_handoff: hasHandoff,
        runs: list,
        latest,
        updated_at: latest.finished_at || latest.started_at || ''
      });
    }
    threads.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return threads;
  }

  function renderProjectSelector() {
    projectSelect.textContent = '';
    if (projects.length === 0) {
      const opt = el('option', '', '暂无 CodexWorkerRuns 记录');
      projectSelect.appendChild(opt);
      projectStats.textContent = '尚未发现运行目录';
      return;
    }
    if (!selectedProjectKey || !projects.some(p => p.key === selectedProjectKey)) {
      selectedProjectKey = projects[0].key;
    }
    for (const p of projects) {
      const wtTag = p.worktree_kind === 'linked' ? ' [worktree]' : '';
      const opt = el('option', '', p.name + wtTag + ' (' + p.run_count + ' 轮' + (p.active_count ? ' · 运行中' : '') + ')');
      opt.value = p.key;
      if (p.key === selectedProjectKey) opt.selected = true;
      projectSelect.appendChild(opt);
    }
    const cur = projects.find(p => p.key === selectedProjectKey);
    projectStats.textContent = cur ? (cur.root_display + ' · ' + cur.run_count + ' 轮记录') : '';
  }

  function fmtLocalTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(0, 19);
    const pad = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }

  function fmtTokens(usage) {
    const format = count => Math.abs(count) >= 1000 ? (count / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(count);
    const parts = [];
    const cached = Number.isFinite(usage.cached_input_tokens) ? 'cached ' + format(usage.cached_input_tokens) : '';
    if (Number.isFinite(usage.input_tokens)) parts.push('in ' + format(usage.input_tokens) + (cached ? ' (' + cached + ')' : ''));
    else if (cached) parts.push(cached);
    if (Number.isFinite(usage.output_tokens)) parts.push('out ' + format(usage.output_tokens));
    if (Number.isFinite(usage.reasoning_output_tokens)) parts.push('reasoning ' + format(usage.reasoning_output_tokens));
    return parts.join(' · ');
  }

  function appendModelBadges(chips, run, showTier = true) {
    if (run.effective_model) chips.appendChild(el('span', 'pill model', run.effective_model));
    if (run.effective_reasoning) chips.appendChild(el('span', 'pill effort', '推理: ' + run.effective_reasoning));
    if (showTier && run.tier) chips.appendChild(el('span', 'chip', 'tier: ' + run.tier));
  }

  function renderThreadList() {
    const cur = projects.find(p => p.key === selectedProjectKey);
    threadList.textContent = '';
    if (!cur || cur.runs.length === 0) {
      threadList.appendChild(el('div', 'empty', '该项目暂无对话记录'));
      currentThreads = [];
      return;
    }
    currentThreads = groupThreads(cur.runs);
    if (!selectedThreadKey || !currentThreads.some(t => t.key === selectedThreadKey)) {
      selectedThreadKey = currentThreads[0].key;
    }
    for (const t of currentThreads) {
      const btn = el('button', 'thread-item' + (t.key === selectedThreadKey ? ' active' : ''));
      btn.type = 'button';
      const top = el('div', 'thread-row');
      const st = statusMeta(t.latest);
      top.appendChild(el('span', 'pill ' + st.cls, st.text));
      top.appendChild(el('span', 'meta', t.runs.length + ' 轮 · ' + t.latest.mode));
      btn.appendChild(top);
      btn.appendChild(el('div', 'thread-title', t.title || t.latest.id));
      const chips = el('div', 'chips');
      appendModelBadges(chips, t.latest, false);
      if (chips.childElementCount) btn.appendChild(chips);
      const ts = fmtLocalTime(t.updated_at);
      btn.appendChild(el('div', 'meta', (t.thread_id ? t.thread_id.slice(0, 13) + '…' : '未建线程') + ' · ' + ts));
      btn.addEventListener('click', () => {
        selectedThreadKey = t.key;
        lastRenderedSig = '';
        renderThreadList();
        loadSelectedThread();
      });
      threadList.appendChild(btn);
    }
  }

  async function loadSelectedThread() {
    const thread = currentThreads.find(t => t.key === selectedThreadKey);
    if (!thread) {
      chatHead.style.display = 'none';
      timeline.textContent = '';
      timeline.appendChild(el('div', 'empty', '请选择一个线程'));
      return;
    }
    const details = [];
    for (const r of thread.runs) {
      const cacheKey = r.project_key + '/' + r.id;
      const cached = detailCache.get(cacheKey);
      const shouldFetch = r.state === 'running' || r.state === 'starting' || !cached ||
        cached.state !== r.state || cached.effective_model !== r.effective_model ||
        cached.effective_reasoning !== r.effective_reasoning || cached.tier !== r.tier ||
        JSON.stringify(cached.usage) !== JSON.stringify(r.usage);
      if (shouldFetch) {
        try {
          const d = await apiFetch('/api/run/' + encodeURIComponent(r.project_key) + '/' + encodeURIComponent(r.id));
          detailCache.set(cacheKey, d);
        } catch (err) {
          detailCache.set(cacheKey, { ...r, load_error: err.message, events: [] });
        }
      }
      details.push(detailCache.get(cacheKey));
    }

    const sig = JSON.stringify(details.map(d => [d.id, d.state, d.events?.length || 0, d.exit?.exit_code, d.result?.status,
      d.effective_model, d.effective_reasoning, d.tier, d.usage?.input_tokens, d.usage?.cached_input_tokens,
      d.usage?.output_tokens, d.usage?.reasoning_output_tokens]));
    if (sig === lastRenderedSig) return;
    const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 60;
    lastRenderedSig = sig;

    const latest = details[details.length - 1];
    chatHead.style.display = 'flex';
    chatTitle.textContent = (thread.title || latest.title || '') + (latest.branch ? '  [' + latest.branch + ']' : '');
    chatMeta.textContent = (latest.root_display || '') + ' · thread_id: ' + (thread.thread_id || '(未建立)') + ' · 共 ' + details.length + ' 轮';
    const headerBadges = el('span', 'chips');
    appendModelBadges(headerBadges, latest);
    if (headerBadges.childElementCount) chatMeta.appendChild(headerBadges);

    copyResumeBtn.disabled = !thread.thread_id;
    copyResumeBtn.onclick = () => {
      if (!thread.thread_id) return;
      navigator.clipboard.writeText('codex resume ' + thread.thread_id).then(() => showToast('已复制 codex resume 命令（交互式回看）'));
    };
    copyRunIdBtn.onclick = () => {
      navigator.clipboard.writeText(latest.id).then(() => showToast('已复制最新 run_id：' + latest.id));
    };

    timeline.textContent = '';
    details.forEach((d, idx) => {
      const card = el('div', 'round-card');
      const divText = 'Round ' + (idx + 1) + ' · ' + d.mode + ' · ' + (d.launcher_kind || '?') +
        ' · ' + d.id.slice(0, 8) + (d.started_at ? ' · ' + fmtLocalTime(d.started_at) : '');
      card.appendChild(el('div', 'round-divider', divText));

      if (d.handoff_from_run_id) {
        card.appendChild(el('div', 'notice',
          '🔄 换号 / 跨线程交接：承接自 run ' + d.handoff_from_run_id.slice(0, 8) +
          (d.thread_id ? ' → 新线程 ' + d.thread_id.slice(0, 13) + '…' : '')));
      }

      // Antigravity task bubble
      const agy = el('div', 'bubble agy');
      const agyHead = el('div', 'bubble-label');
      agyHead.appendChild(el('span', '', 'Antigravity → Codex（派单任务书）'));
      const taskBadges = el('div', 'chips');
      taskBadges.appendChild(el('span', 'pill mode', d.mode));
      appendModelBadges(taskBadges, d);
      agyHead.appendChild(taskBadges);
      agy.appendChild(agyHead);
      agy.appendChild(el('pre', 'plain', d.task_text || '(无任务正文)'));
      if (d.task_truncated) agy.appendChild(el('div', 'meta', '（任务书超过 512 KiB，已截断显示）'));
      card.appendChild(agy);

      // Codex events stream
      for (const ev of (d.events || [])) {
        if (ev.kind === 'message') {
          const b = el('div', 'bubble codex');
          b.appendChild(el('div', 'bubble-label', 'Codex'));
          b.appendChild(el('pre', 'plain', ev.text));
          card.appendChild(b);
        } else if (ev.kind === 'reasoning') {
          const det = el('details', 'cmd');
          det.appendChild(el('summary', '', '💭 Codex 推理摘要（点击展开）'));
          det.appendChild(el('pre', 'plain', ev.text));
          card.appendChild(det);
        } else if (ev.kind === 'command' || ev.kind === 'command_started') {
          const det = el('details', 'cmd');
          const sum = el('summary');
          const tag = ev.kind === 'command_started'
            ? el('span', 'pill running', '执行中')
            : el('span', 'pill ' + (ev.exit_code === 0 ? 'ready' : 'failed'), 'exit ' + ev.exit_code);
          sum.appendChild(tag);
          sum.appendChild(el('span', '', ev.command));
          det.appendChild(sum);
          if (ev.output) {
            det.appendChild(el('pre', 'code', ev.output + (ev.output_truncated ? '\n...（输出已截断）' : '')));
          }
          card.appendChild(det);
        } else if (ev.kind === 'notice') {
          card.appendChild(el('div', 'notice', ev.text));
        }
      }

      if (d.state === 'running' || d.state === 'starting') {
        card.appendChild(el('div', 'notice', 'Codex 正在执行中，看板将自动流式刷新最新消息与命令...'));
      }

      // Structured delivery & diagnostics card
      if (d.exit || d.result) {
        const del = el('div', 'bubble delivery');
        const head = el('div', 'bubble-label');
        head.appendChild(el('span', '', '结构化交付与完整性报告'));
        const badges = el('div', 'chips');
        if (d.result?.status) {
          const cls = d.result.status === 'ready_for_review' ? 'ready' : (d.result.status === 'blocked' ? 'blocked' : 'off');
          badges.appendChild(el('span', 'pill ' + cls, d.result.status));
        }
        if (d.exit) {
          badges.appendChild(el('span', 'pill ' + (d.exit.integrity_ok ? 'ready' : 'failed'),
            'integrity_ok=' + d.exit.integrity_ok));
        }
        const tokens = d.usage ? fmtTokens(d.usage) : '';
        if (tokens) badges.appendChild(el('span', 'chip', tokens));
        head.appendChild(badges);
        del.appendChild(head);

        if (d.result?.summary) {
          del.appendChild(el('pre', 'plain', d.result.summary));
        }
        if (Array.isArray(d.result?.blocked_questions) && d.result.blocked_questions.length > 0) {
          del.appendChild(el('div', 'section-title', '阻塞问题 (blocked_questions)'));
          for (const q of d.result.blocked_questions) del.appendChild(el('div', 'notice', '• ' + q));
        }
        if (Array.isArray(d.result?.changed_files) && d.result.changed_files.length > 0) {
          del.appendChild(el('div', 'section-title', '声明改动文件 (changed_files)'));
          const chips = el('div', 'chips');
          for (const f of d.result.changed_files) chips.appendChild(el('span', 'chip', f));
          del.appendChild(chips);
        }
        if (Array.isArray(d.result?.tests) && d.result.tests.length > 0) {
          del.appendChild(el('div', 'section-title', '测试记录 (tests)'));
          for (const t of d.result.tests) {
            const line = el('div', 'meta', '[' + t.result + '] ' + t.check + ' — ' + t.evidence);
            del.appendChild(line);
          }
        }
        if (Array.isArray(d.result?.remaining) && d.result.remaining.length > 0) {
          del.appendChild(el('div', 'section-title', '待办 / 剩余项 (remaining)'));
          for (const item of d.result.remaining) {
            del.appendChild(el('div', 'meta', '• ' + item));
          }
        }

        if (d.exit && (d.exit.logs_may_be_truncated || d.exit.wrapper_error || d.exit.schema_error || d.exit.write_ownership_uncertain)) {
          const warns = [];
          if (d.exit.drain_timed_out) warns.push('有界排空超时（Windows 孙进程可能占用管道）');
          if (d.exit.wrapper_error) warns.push('wrapper_error: ' + d.exit.wrapper_error);
          if (d.exit.schema_error) warns.push('schema_error: ' + d.exit.schema_error);
          if (d.exit.write_ownership_uncertain) warns.push('write_ownership_uncertain=true（请人工核查底层进程）');
          del.appendChild(el('div', 'notice', '诊断提示：' + warns.join(' | ')));
        }

        if (d.before_snapshot || d.after_snapshot) {
          const det = el('details', 'cmd');
          det.style.marginTop = '8px';
          det.appendChild(el('summary', '', 'Git 前后快照 (before.txt / after.txt)'));
          det.appendChild(el('pre', 'code', '--- BEFORE ---\n' + d.before_snapshot + '\n--- AFTER ---\n' + d.after_snapshot));
          del.appendChild(det);
        }
        if (d.stderr_preview) {
          const det = el('details', 'cmd');
          det.style.marginTop = '6px';
          det.appendChild(el('summary', '', '原始 stderr 末尾预览'));
          det.appendChild(el('pre', 'code', d.stderr_preview));
          del.appendChild(det);
        }
        card.appendChild(del);
      }

      timeline.appendChild(card);
    });

    if (atBottom) timeline.scrollTop = timeline.scrollHeight;
  }

  projectSelect.addEventListener('change', () => {
    selectedProjectKey = projectSelect.value;
    selectedThreadKey = null;
    lastRenderedSig = '';
    renderThreadList();
    loadSelectedThread();
  });

  async function refreshProjects() {
    const data = await apiFetch('/api/projects');
    projects = data.projects || [];
    renderProjectSelector();
    renderThreadList();
    await loadSelectedThread();
  }

  async function connectStream() {
    if (!token) {
      connPill.className = 'pill failed';
      connPill.textContent = '缺少访问令牌（请通过终端打印的完整 URL 打开）';
      return;
    }
    while (true) {
      try {
        await refreshProjects();
        const res = await fetch('/api/stream', {
          headers: { 'X-Monitor-Token': token, 'Accept': 'text/event-stream' },
          cache: 'no-store'
        });
        if (!res.ok || !res.body) throw new Error('Stream HTTP ' + res.status);
        connPill.className = 'pill live';
        connPill.textContent = '实时连接';
        const reader = res.body.getReader();
        const dec = new TextDecoder('utf8');
        let buf = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() || '';
          for (const frame of frames) {
            const dataLines = frame.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
            if (!dataLines.length) continue;
            try {
              const payload = JSON.parse(dataLines.join('\n'));
              if (payload.type === 'projects') {
                projects = payload.projects || [];
                renderProjectSelector();
                renderThreadList();
                await loadSelectedThread();
              }
            } catch { /* ignore malformed frame */ }
          }
        }
      } catch {
        connPill.className = 'pill off';
        connPill.textContent = '重连中...';
      }
      await new Promise(r => setTimeout(r, 1500));
    }
  }

  connectStream();
})();
</script>
</body>
</html>`;

export function createMonitorServer({ runsRoot, allowedKey = null, port = 0, token = randomBytes(32).toString('hex') } = {}) {
    const sseClients = new Set();
    let pollTimer = null;
    let lastProjectsJson = '';

    function broadcast(payload) {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const res of [...sseClients]) {
            try {
                if (res.writableEnded || res.destroyed) {
                    sseClients.delete(res);
                    continue;
                }
                const ok = res.write(frame);
                if (!ok) {
                    // Drop slow clients so memory cannot grow unbounded
                    sseClients.delete(res);
                    res.destroy();
                }
            } catch {
                sseClients.delete(res);
            }
        }
    }

    function schedulePoll() {
        if (sseClients.size === 0) {
            if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
            return;
        }
        const projects = scanProjects(runsRoot, allowedKey);
        const serialized = JSON.stringify(projects);
        const hasActive = projects.some(p => p.active_count > 0);
        if (serialized !== lastProjectsJson || hasActive) {
            lastProjectsJson = serialized;
            broadcast({ type: 'projects', projects });
        }
        pollTimer = setTimeout(schedulePoll, hasActive ? ACTIVE_POLL_MS : IDLE_POLL_MS);
        pollTimer.unref();
    }

    function setCommonHeaders(res, contentType) {
        res.setHeader('Content-Type', contentType);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('X-Frame-Options', 'DENY');
    }

    const tokenBuf = Buffer.from(token, 'utf8');
    function isValidToken(headerVal) {
        if (typeof headerVal !== 'string') return false;
        const candidate = Buffer.from(headerVal, 'utf8');
        return candidate.length === tokenBuf.length && timingSafeEqual(candidate, tokenBuf);
    }

    let boundPort = port;
    const server = http.createServer((req, res) => {
        const host = (req.headers.host || '').toLowerCase();
        const allowedHosts = new Set([`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]);
        if (!allowedHosts.has(host)) {
            setCommonHeaders(res, 'text/plain; charset=utf-8');
            res.statusCode = 403;
            res.end('Forbidden host');
            return;
        }
        const origin = req.headers.origin;
        if (origin !== undefined) {
            const allowedOrigins = new Set([`http://127.0.0.1:${boundPort}`, `http://localhost:${boundPort}`]);
            if (!allowedOrigins.has(String(origin).toLowerCase())) {
                setCommonHeaders(res, 'text/plain; charset=utf-8');
                res.statusCode = 403;
                res.end('Forbidden origin');
                return;
            }
        }
        if (req.method !== 'GET') {
            setCommonHeaders(res, 'text/plain; charset=utf-8');
            res.statusCode = 405;
            res.end('Method not allowed');
            return;
        }

        const parsedUrl = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
        const pathname = parsedUrl.pathname;

        if (pathname === '/') {
            setCommonHeaders(res, 'text/html; charset=utf-8');
            res.setHeader('Content-Security-Policy',
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
            res.statusCode = 200;
            res.end(HTML_PAGE);
            return;
        }

        if (!isValidToken(req.headers['x-monitor-token'])) {
            setCommonHeaders(res, 'application/json; charset=utf-8');
            res.statusCode = 401;
            res.end(JSON.stringify({ error: 'Unauthorized' }));
            return;
        }

        if (pathname === '/api/projects') {
            setCommonHeaders(res, 'application/json; charset=utf-8');
            res.statusCode = 200;
            res.end(JSON.stringify({ projects: scanProjects(runsRoot, allowedKey) }));
            return;
        }

        const runMatch = /^\/api\/run\/([a-f0-9]{20})\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.exec(pathname);
        if (runMatch) {
            const detail = readRunDetail(runsRoot, allowedKey, runMatch[1], runMatch[2]);
            setCommonHeaders(res, 'application/json; charset=utf-8');
            if (!detail) {
                res.statusCode = 404;
                res.end(JSON.stringify({ error: 'Run not found' }));
                return;
            }
            res.statusCode = 200;
            res.end(JSON.stringify(detail));
            return;
        }

        if (pathname === '/api/stream') {
            if (sseClients.size >= MAX_SSE_CLIENTS) {
                setCommonHeaders(res, 'application/json; charset=utf-8');
                res.statusCode = 503;
                res.end(JSON.stringify({ error: 'Too many monitor clients' }));
                return;
            }
            setCommonHeaders(res, 'text/event-stream; charset=utf-8');
            res.setHeader('Connection', 'keep-alive');
            res.statusCode = 200;
            res.flushHeaders();
            sseClients.add(res);
            req.on('close', () => {
                sseClients.delete(res);
                if (sseClients.size === 0 && pollTimer) {
                    clearTimeout(pollTimer);
                    pollTimer = null;
                }
            });
            const initial = scanProjects(runsRoot, allowedKey);
            lastProjectsJson = JSON.stringify(initial);
            res.write(`data: ${JSON.stringify({ type: 'projects', projects: initial })}\n\n`);
            if (!pollTimer) schedulePoll();
            return;
        }

        setCommonHeaders(res, 'application/json; charset=utf-8');
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
    });

    server.on('close', () => {
        if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
        for (const res of sseClients) {
            try { res.end(); } catch { /* ignore */ }
        }
        sseClients.clear();
    });

    return {
        server,
        token,
        listen() {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, '127.0.0.1', () => {
                    server.off('error', reject);
                    boundPort = server.address().port;
                    resolve({ port: boundPort, url: `http://127.0.0.1:${boundPort}/#token=${token}` });
                });
            });
        }
    };
}

function openBrowser(url) {
    if (win) {
        spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'darwin') {
        spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
        spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
    try {
        const opts = parseArgs(process.argv.slice(2));
        if (opts.help) {
            usage();
        } else {
            const runsRoot = resolveRunsRoot();
            const allowedKey = opts.allProjects ? null : projectKeyForPath(opts.project ? path.resolve(opts.project) : '.');
            const monitor = createMonitorServer({ runsRoot, allowedKey, port: opts.port });
            const { url } = await monitor.listen();
            console.log(`Antigravity <-> Codex Monitor (read-only)`);
            console.log(`Scope: ${opts.allProjects ? 'all projects' : (opts.project ? path.resolve(opts.project) : fs.realpathSync('.'))}`);
            console.log(`Open:  ${url}`);
            console.log('Press Ctrl+C to stop.');
            if (opts.open) openBrowser(url);
        }
    } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exitCode = 1;
    }
}
