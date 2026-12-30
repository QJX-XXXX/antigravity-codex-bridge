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
const GIT_TIMEOUT_MS = 30_000;
const DRAIN_TIMEOUT_MS = 1_000;
const MAX_JSONL_LINE_CHARS = 2 * 1024 * 1024;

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
    const explicit = process.env.CODEX_WORKER_BIN || process.env.UNITY_CODEX_BIN;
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

function parseArgs(argv) {
    if (argv[0] === 'dir' && argv.length === 1) return { kind: 'dir' };
    if (argv[0] === '--worker' && argv.length === 2) return { kind: 'worker', id: argv[1] };
    let detach = false;
    let allowFailedResume = false;
    let optionsEnded = false;
    const positional = [];
    for (const arg of argv) {
        if (!optionsEnded && arg === '--') {
            optionsEnded = true;
        } else if (!optionsEnded && arg === '--detach') {
            detach = true;
        } else if (!optionsEnded && arg === '--allow-failed-resume') {
            allowFailedResume = true;
        } else if (!optionsEnded && arg.startsWith('-')) {
            throw new Error(`Unknown option: ${arg}`);
        } else {
            positional.push(arg);
        }
    }
    const [mode, task, previous, ...extra] = positional;
    assert(VALID_MODES.has(mode) && task && !extra.length,
        'Usage: node run.mjs [--detach] [--allow-failed-resume] [--] review|write|write-auto TASK_UTF8 [PREVIOUS_RUN_UUID] | node run.mjs dir');
    return { kind: 'run', detach, allowFailedResume, mode, task, previous };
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

async function executeWorker(id) {
    const file = fileFor(id);
    assert(!fs.existsSync(file('exit.json')), 'Run already finalized');

    // One-time claim prevents duplicate worker execution for the same run id.
    // Never release active.lock if claiming fails.
    fs.writeFileSync(file('worker.claim'), JSON.stringify({
        runner_pid: process.pid,
        claimed_at: new Date().toISOString()
    }, null, 2), { flag: 'wx' });

    assert.equal(read(lock), id, 'Active lock does not match run id');
    const cfg = json(file('run.json'));
    assert.equal(cfg.id, id, 'run.json id mismatch');
    assert(VALID_MODES.has(cfg.mode), `Invalid mode in run.json: ${cfg.mode}`);
    assert(Array.isArray(cfg.cli) && cfg.cli.length >= 1, 'Invalid cli configuration in run.json');

    const launcherKind = cfg.launcher_kind || 'unknown';
    const out = {
        id,
        dir: file('.'),
        root,
        branch: cfg.branch,
        head_before: cfg.head || null,
        head_after: null,
        mode: cfg.mode,
        launcher_kind: launcherKind,
        runner_pid: process.pid,
        previous_run_id: cfg.previous_run_id || null,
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

    try {
        assert(root === cfg.root && branch() === cfg.branch, 'Workspace root or branch changed before worker start');
        const currentHead = headRev();
        out.head_before = currentHead;
        if (cfg.head) {
            assert(currentHead === cfg.head, 'Git HEAD changed before worker start');
        }
        fs.writeFileSync(file('before.txt'), snapshot());

        const policy = policyForMode(cfg.mode);
        const [exe, ...prefix] = cfg.cli;
        const args = [
            ...prefix, 'exec', ...policy,
            '--json', '--output-schema', schema, '-o', file('result.json'),
            ...(cfg.resume ? ['resume', cfg.resume] : []),
            '-'
        ];
        const prompt = [
            '本轮范围以末尾任务为准。只在当前项目工作。禁止 Git 写操作（commit、push、checkout、switch、reset、stash 等）、创建项目副本或 worktree、或派生外部代理；同时严格遵守任务中列出的所有禁止事项。',
            cfg.mode === 'review'
                ? '只读评审，禁止修改、创建或删除任何文件。'
                : '仅可修改或创建任务中明确允许的文件路径；若任务未明确列出可写路径或范围不清，停止并返回 status=blocked。',
            '严格按输出 JSON Schema 返回结果：changed_files 只列本轮实际改动的仓库相对路径；tests 逐项给出 check、result（passed/failed/not_run）和 evidence（未运行写 not_run 及原因）；需要主控决策或信息缺失时停止，设 status=blocked 并填写 blocked_questions；其他未完成项设 status=incomplete 并填写 remaining；全部完成待验收设 status=ready_for_review；无内容字段用空数组。',
            read(file('task.md'))
        ].join('\n\n');

        eventsFd = fs.openSync(file('events.jsonl'), 'w');
        errorsFd = fs.openSync(file('stderr.log'), 'w');
        const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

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
                try {
                    fs.writeFileSync(file('thread_id.txt'), ev.thread_id);
                } catch (e) {
                    out.log_error = out.log_error || e.message;
                }
            }
            if (ev && ev.type === 'turn.completed') {
                out.turn_completed_seen = true;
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

    save(file('exit.tmp'), out);
    fs.renameSync(file('exit.tmp'), file('exit.json'));

    if ((!childSpawned || childExited) && !out.write_ownership_uncertain) {
        releaseLock(id);
    }
    return { out, result: parsedResult };
}

const cmd = parseArgs(process.argv.slice(2));
if (cmd.kind === 'dir') {
    console.log(home);
} else {
    assert(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE,
        'Unset GIT_DIR, GIT_WORK_TREE, and GIT_INDEX_FILE before running codex-worker');

    fs.mkdirSync(home, { recursive: true, mode: 0o700 });

    if (cmd.kind === 'worker') {
        assert(uuid.test(cmd.id), 'Invalid worker run id');
        await executeWorker(cmd.id);
    } else {
        assert(git('rev-parse', '--show-prefix') === '' && fs.statSync('.git', { throwIfNoEntry: false })?.isDirectory(),
            'Run in the primary Git repository root (Git worktrees are not supported)');
        const currentHead = headRev();
        const currentBranch = branch();
        const spec = read(cmd.task);
        assert(spec.trim() && !spec.includes('\0'), 'Expected a non-empty UTF-8 task file');

        const resolvedCli = cli();
        const id = randomUUID();
        const file = fileFor(id);
        const config = {
            id,
            root,
            branch: currentBranch,
            head: currentHead,
            mode: cmd.mode,
            cli: resolvedCli.argv,
            launcher_kind: resolvedCli.launcher_kind
        };

        if (cmd.previous !== undefined) {
            assert(uuid.test(cmd.previous), 'Invalid previous run UUID');
            const prev = json(path.join(home, cmd.previous, 'exit.json'));
            assert(
                prev.id === cmd.previous &&
                prev.root === root &&
                prev.branch === config.branch &&
                uuid.test(prev.thread_id) &&
                prev.thread_match === true &&
                prev.same_branch === true,
                'Invalid prior run, branch, or thread'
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
            process.stderr.write(`[codex-worker] started id=${id} mode=${cmd.mode} launcher=${config.launcher_kind} dir=${file('.')}\n`);
            const { out, result } = await executeWorker(id);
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
