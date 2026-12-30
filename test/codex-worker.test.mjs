import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, '..');
const runScript = path.join(repoRoot, 'skills', 'codex-worker', 'run.mjs');
const installScript = path.join(repoRoot, 'scripts', 'install.mjs');
const sourceSkillDir = path.join(repoRoot, 'skills', 'codex-worker');
const win = process.platform === 'win32';

function makeTempDir(prefix) {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stateEnv(stateRoot, extra = {}) {
    const env = { ...process.env, ...extra };
    delete env.GIT_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    if (win) env.LOCALAPPDATA = stateRoot;
    else env.XDG_STATE_HOME = stateRoot;
    return env;
}

function initTempGitRepo(baseDir, name = 'repo') {
    const repoDir = path.join(baseDir, name);
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (...args) => execFileSync('git', args, { cwd: repoDir, encoding: 'utf8', windowsHide: true });
    git('init', '-b', 'main');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repoDir, 'app.js'), 'export const value = 1;\n', 'utf8');
    git('add', 'app.js');
    git('commit', '-m', 'init');
    return repoDir;
}

function runNode(scriptPath, args, opts = {}) {
    return spawnSync(process.execPath, [scriptPath, ...args], {
        encoding: 'utf8',
        windowsHide: true,
        ...opts
    });
}

function writeMockScript(dir, name, code) {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, code, 'utf8');
    return filePath;
}

test('install.mjs: copy, manifest, force copy<->link, and clean uninstall', () => {
    const tmp = makeTempDir('cw-inst-');
    try {
        const proj = path.join(tmp, 'proj');
        fs.mkdirSync(proj);
        const dest = path.join(proj, '.agents', 'skills', 'codex-worker');

        // Copy install
        let res = runNode(installScript, ['--project', proj]);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(fs.existsSync(path.join(dest, 'run.mjs')));
        assert.ok(fs.existsSync(path.join(dest, '.codex-worker-install.json')));

        // Replace copy -> link
        res = runNode(installScript, ['--project', proj, '--link', '--force']);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(fs.lstatSync(dest).isSymbolicLink());

        // Replace link -> copy
        res = runNode(installScript, ['--project', proj, '--force']);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(!fs.lstatSync(dest).isSymbolicLink());
        assert.ok(fs.existsSync(path.join(dest, '.codex-worker-install.json')));

        // Clean uninstall
        res = runNode(installScript, ['--uninstall', '--project', proj]);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(!fs.existsSync(dest));
        assert.ok(fs.existsSync(path.join(sourceSkillDir, 'run.mjs')));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('install.mjs: protects unmanaged dirs and preserves custom/modified user files (P0-01)', () => {
    const tmp = makeTempDir('cw-inst-safe-');
    try {
        const proj = path.join(tmp, 'proj');
        const dest = path.join(proj, '.agents', 'skills', 'codex-worker');
        fs.mkdirSync(dest, { recursive: true });
        fs.writeFileSync(path.join(dest, 'custom.txt'), 'user data');

        // Refuse uninstall & force on unmanaged dir
        let res = runNode(installScript, ['--uninstall', '--project', proj]);
        assert.notEqual(res.status, 0);
        assert.ok(fs.existsSync(path.join(dest, 'custom.txt')));

        res = runNode(installScript, ['--project', proj, '--force']);
        assert.notEqual(res.status, 0);
        assert.ok(fs.existsSync(path.join(dest, 'custom.txt')));

        // Clean start with managed install, then add custom file + modify SKILL.md
        fs.rmSync(dest, { recursive: true, force: true });
        res = runNode(installScript, ['--project', proj]);
        assert.equal(res.status, 0, res.stderr);
        fs.writeFileSync(path.join(dest, 'custom-rules.md'), 'keep me');
        fs.appendFileSync(path.join(dest, 'SKILL.md'), '\n# user edit\n');

        // --force must refuse when user files exist or managed files were modified
        res = runNode(installScript, ['--project', proj, '--force']);
        assert.notEqual(res.status, 0);
        assert.ok(fs.existsSync(path.join(dest, 'custom-rules.md')));

        // --uninstall removes unmodified managed files and preserves custom/modified ones
        res = runNode(installScript, ['--uninstall', '--project', proj]);
        assert.equal(res.status, 0, res.stderr);
        assert.ok(!fs.existsSync(path.join(dest, 'run.mjs')));
        assert.ok(!fs.existsSync(path.join(dest, 'README.md')));
        assert.ok(fs.existsSync(path.join(dest, 'custom-rules.md')));
        assert.ok(fs.existsSync(path.join(dest, 'SKILL.md')));
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('install.mjs: blocks ancestor symlink/junction pointing to source skills dir (P0-01)', () => {
    const tmp = makeTempDir('cw-inst-anc-');
    try {
        const proj = path.join(tmp, 'proj');
        const agentsDir = path.join(proj, '.agents');
        fs.mkdirSync(agentsDir, { recursive: true });
        const skillsLink = path.join(agentsDir, 'skills');
        fs.symlinkSync(path.join(repoRoot, 'skills'), skillsLink, win ? 'junction' : 'dir');

        let res = runNode(installScript, ['--uninstall', '--project', proj]);
        assert.notEqual(res.status, 0);
        assert.ok(fs.existsSync(path.join(sourceSkillDir, 'run.mjs')));

        res = runNode(installScript, ['--project', proj, '--force']);
        assert.notEqual(res.status, 0);
        assert.ok(fs.existsSync(path.join(sourceSkillDir, 'run.mjs')));

        fs.unlinkSync(skillsLink);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('install.mjs: rejects malformed and conflicting options (P2-15)', () => {
    assert.notEqual(runNode(installScript, ['--project', '--force']).status, 0);
    assert.notEqual(runNode(installScript, ['--uninstall', '--link', '--global']).status, 0);
    assert.notEqual(runNode(installScript, ['--global', '--project', '.']).status, 0);
});

test('run.mjs: happy path, resume, and valid blocked delivery', () => {
    const tmp = makeTempDir('cw-happy-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Review app.js', 'utf8');

        const mockOk = writeMockScript(tmp, 'mock-ok.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
const rIdx = args.indexOf('resume');
const tid = rIdx !== -1 ? args[rIdx + 1] : '11111111-2222-4333-8444-555555555555';
const status = process.env.MOCK_STATUS || 'ready_for_review';
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status,
        summary: 'ok',
        changed_files: [],
        tests: [{ check: 'unit', result: 'not_run', evidence: 'mock' }],
        blocked_questions: status === 'blocked' ? ['Which files?'] : [],
        remaining: []
    }));
});
`);

        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockOk });
        const r1 = runNode(runScript, ['review', taskPath], { cwd: repoDir, env });
        assert.equal(r1.status, 0, r1.stderr);
        const j1 = JSON.parse(r1.stdout);
        assert.equal(j1.integrity_ok, true);
        assert.equal(j1.schema_ok, true);
        assert.equal(j1.same_branch, true);
        assert.equal(j1.same_head, true);
        assert.equal(j1.thread_match, true);
        assert.equal(j1.turn_completed_seen, true);
        assert.equal(j1.drain_timed_out, false);
        assert.equal(j1.logs_may_be_truncated, false);
        assert.equal(j1.launcher_kind, 'npm-js');
        assert.equal(j1.result.status, 'ready_for_review');

        // Resume round 1
        const r2 = runNode(runScript, ['review', taskPath, j1.id], { cwd: repoDir, env });
        assert.equal(r2.status, 0, r2.stderr);
        const j2 = JSON.parse(r2.stdout);
        assert.equal(j2.integrity_ok, true);
        assert.equal(j2.previous_run_id, j1.id);
        assert.equal(j2.thread_id, j1.thread_id);
        assert.equal(j2.thread_match, true);

        // Blocked status still passes integrity_ok and exits 0
        const r3 = runNode(runScript, ['write', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockOk, MOCK_STATUS: 'blocked' })
        });
        assert.equal(r3.status, 0, r3.stderr);
        const j3 = JSON.parse(r3.stdout);
        assert.equal(j3.integrity_ok, true);
        assert.equal(j3.result.status, 'blocked');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: non-zero exit + trailing JSONL without newline + split UTF-8 + schema_error isolation', () => {
    const tmp = makeTempDir('cw-fail-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Test failure', 'utf8');

        const mockFail = writeMockScript(tmp, 'mock-fail.mjs', `
const tid = '22222222-3333-4444-8555-666666666666';
const msg = Buffer.from(JSON.stringify({ type: 'note', text: '中文测试分段' }) + '\\n', 'utf8');
process.stdin.resume();
process.stdin.on('end', () => {
    // Split multi-byte UTF-8 sequence intentionally across chunks
    process.stdout.write(msg.subarray(0, 29));
    process.stdout.write(msg.subarray(29));
    // Trailing JSONL line without newline
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }));
    process.stderr.write('simulated error\\n');
    process.exit(2);
});
`);

        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockFail });
        const r = runNode(runScript, ['review', taskPath], { cwd: repoDir, env });
        assert.equal(r.status, 2);
        const j = JSON.parse(r.stdout);
        assert.equal(j.wrapper_error, undefined);
        assert.equal(j.schema_ok, false);
        assert.equal(j.schema_error, 'result.json not written');
        assert.equal(j.integrity_ok, false);
        assert.equal(j.thread_id, '22222222-3333-4444-8555-666666666666');
        assert.equal(j.thread_match, true);
        assert.equal(j.jsonl_parse_errors, 0);

        const runHome = runNode(runScript, ['dir'], { cwd: repoDir, env }).stdout.trim();
        assert.ok(!fs.existsSync(path.join(runHome, 'active.lock')));

        // Resume of failed run must be blocked unless --allow-failed-resume is set
        const rDeny = runNode(runScript, ['review', taskPath, j.id], { cwd: repoDir, env });
        assert.notEqual(rDeny.status, 0);
        const rAllow = runNode(runScript, ['--allow-failed-resume', 'review', taskPath, j.id], { cwd: repoDir, env });
        assert.equal(rAllow.status, 2); // mockFail still exits 2, proving preflight allowed resume
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: integrity_ok=false forces non-zero exit when Codex exits 0 with missing result or HEAD change (P1-08, P1-10)', () => {
    const tmp = makeTempDir('cw-integ-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Check integrity', 'utf8');

        // Subtest A: exit 0 without result.json -> wrapper exits 1
        const mockNoResult = writeMockScript(tmp, 'mock-no-result.mjs', `
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '33333333-4444-4555-8666-777777777777' }) + '\\n');
    process.exit(0);
});
`);
        const rA = runNode(runScript, ['review', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockNoResult })
        });
        assert.equal(rA.status, 1);
        const jA = JSON.parse(rA.stdout);
        assert.equal(jA.exit_code, 0);
        assert.equal(jA.schema_ok, false);
        assert.equal(jA.integrity_ok, false);

        // Subtest B: same branch but HEAD moved via commit -> same_head=false, integrity_ok=false, exit 1
        const mockCommit = writeMockScript(tmp, 'mock-commit.mjs', `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
    fs.writeFileSync('sneaky.txt', 'oops\\n');
    execFileSync('git', ['add', 'sneaky.txt']);
    execFileSync('git', ['commit', '-m', 'unauthorized commit']);
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '44444444-5555-4666-8777-888888888888' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review', summary: 'done', changed_files: ['sneaky.txt'],
        tests: [], blocked_questions: [], remaining: []
    }));
});
`);
        const rB = runNode(runScript, ['write', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockCommit })
        });
        assert.equal(rB.status, 1);
        const jB = JSON.parse(rB.stdout);
        assert.equal(jB.same_branch, true);
        assert.equal(jB.same_head, false);
        assert.equal(jB.integrity_ok, false);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: duplicate --worker invocation blocked by worker.claim without breaking active.lock (P0-02)', async () => {
    const tmp = makeTempDir('cw-claim-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Slow task', 'utf8');

        const spawnCountFile = path.join(tmp, 'spawns.txt');
        const mockSlow = writeMockScript(tmp, 'mock-slow.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
fs.appendFileSync(${JSON.stringify(spawnCountFile)}, '1\\n');
process.stdin.resume();
process.stdin.on('end', () => {
    setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '55555555-6666-4777-8888-999999999999' }) + '\\n');
        fs.writeFileSync(outFile, JSON.stringify({
            status: 'ready_for_review', summary: 'slow ok', changed_files: [],
            tests: [], blocked_questions: [], remaining: []
        }));
    }, 600);
});
`);

        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockSlow });
        const det = runNode(runScript, ['--detach', 'review', taskPath], { cwd: repoDir, env });
        assert.equal(det.status, 0, det.stderr);
        const receipt = JSON.parse(det.stdout);
        const runHome = path.dirname(receipt.dir);
        const lockPath = path.join(runHome, 'active.lock');

        // Poll for worker.claim instead of fixed sleep
        const claimPath = path.join(receipt.dir, 'worker.claim');
        for (let i = 0; i < 40; i++) {
            if (fs.existsSync(claimPath)) break;
            await new Promise(r => setTimeout(r, 25));
        }
        assert.ok(fs.existsSync(claimPath), 'Expected worker.claim to be created by worker 1');

        // Attempt duplicate --worker invocation with same run id
        const dup = runNode(runScript, ['--worker', receipt.id], { cwd: repoDir, env });
        assert.notEqual(dup.status, 0);
        // Active lock MUST still exist while worker 1 is running
        assert.ok(fs.existsSync(lockPath));

        // Wait for worker 1 to finish
        const exitFile = path.join(receipt.dir, 'exit.json');
        for (let i = 0; i < 40; i++) {
            if (fs.existsSync(exitFile)) break;
            await new Promise(r => setTimeout(r, 100));
        }
        assert.ok(fs.existsSync(exitFile));
        const exitData = JSON.parse(fs.readFileSync(exitFile, 'utf8'));
        assert.equal(exitData.integrity_ok, true);
        assert.ok(!fs.existsSync(lockPath));

        // Verify mockSlow was spawned strictly once
        const spawns = fs.readFileSync(spawnCountFile, 'utf8').trim().split(/\r?\n/);
        assert.equal(spawns.length, 1);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: grandchild holding inherited stdio triggers bounded drain and sets drain_timed_out (P1-05)', () => {
    const tmp = makeTempDir('cw-drain-');
    let orphanPid = null;
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        const pidFile = path.join(tmp, 'orphan.pid');
        fs.writeFileSync(taskPath, 'Grandchild pipe test', 'utf8');

        const mockGrandchild = writeMockScript(tmp, 'mock-grandchild.mjs', `
import fs from 'node:fs';
import { spawn } from 'node:child_process';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
        detached: true,
        windowsHide: true,
        stdio: ['ignore', process.stdout, process.stderr]
    });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid));
    sleeper.unref();
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '66666666-7777-4888-8999-aaaaaaaaaaaa' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review', summary: 'done with grandchild', changed_files: [],
        tests: [], blocked_questions: [], remaining: []
    }));
    process.exit(0);
});
`);

        const start = Date.now();
        const r = runNode(runScript, ['review', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockGrandchild })
        });
        const elapsed = Date.now() - start;
        if (fs.existsSync(pidFile)) orphanPid = Number(fs.readFileSync(pidFile, 'utf8').trim());

        assert.equal(r.status, 0, r.stderr);
        assert.ok(elapsed < 6000, `Expected bounded return (<6s), took ${elapsed}ms`);
        const j = JSON.parse(r.stdout);
        assert.equal(j.integrity_ok, true);
        assert.equal(j.drain_timed_out, true);
        assert.equal(j.logs_may_be_truncated, true);
        assert.equal(j.turn_completed_seen, true);
    } finally {
        if (orphanPid) {
            try { process.kill(orphanPid); } catch { /* already exited */ }
        }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: rejects Git worktree, state dir inside repo, and GIT_DIR env override (P1-12)', () => {
    const tmp = makeTempDir('cw-guard-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Guard test', 'utf8');

        // 1. State dir inside repo rejected (including double-dot prefix like ..state)
        const insideEnv = stateEnv(path.join(repoDir, '.state'));
        assert.notEqual(runNode(runScript, ['dir'], { cwd: repoDir, env: insideEnv }).status, 0);
        const dotDotInsideEnv = stateEnv(path.join(repoDir, '..state'));
        assert.notEqual(runNode(runScript, ['dir'], { cwd: repoDir, env: dotDotInsideEnv }).status, 0);

        // 2. Relative state dir rejected
        const relEnv = stateEnv('.relative-state');
        assert.notEqual(runNode(runScript, ['dir'], { cwd: repoDir, env: relEnv }).status, 0);

        // 3. GIT_DIR override rejected
        const gitDirEnv = { ...stateEnv(stateDir), GIT_DIR: path.join(repoDir, '.git') };
        assert.notEqual(runNode(runScript, ['review', taskPath], { cwd: repoDir, env: gitDirEnv }).status, 0);

        // 4. Git worktree rejected
        const wtDir = path.join(tmp, 'wt');
        execFileSync('git', ['worktree', 'add', '-b', 'wt-branch', wtDir, 'HEAD'], { cwd: repoDir, windowsHide: true });
        assert.notEqual(runNode(runScript, ['review', taskPath], { cwd: wtDir, env: stateEnv(stateDir) }).status, 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: concurrent normal runs strictly enforce active.lock', async () => {
    const tmp = makeTempDir('cw-conc-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Concurrent test', 'utf8');

        const mockDelay = writeMockScript(tmp, 'mock-delay.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
    setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '77777777-8888-4999-8aaa-bbbbbbbbbbbb' }) + '\\n');
        fs.writeFileSync(outFile, JSON.stringify({
            status: 'ready_for_review', summary: 'ok', changed_files: [],
            tests: [], blocked_questions: [], remaining: []
        }));
    }, 500);
});
`);

        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockDelay });
        const runAsync = () => new Promise(resolve => {
            const p = spawn(process.execPath, [runScript, 'review', taskPath], {
                cwd: repoDir, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
            });
            let out = '';
            p.stdout.on('data', d => { out += d; });
            p.on('close', code => resolve({ code, out }));
        });

        const [a, b] = await Promise.all([runAsync(), runAsync()]);
        const codes = [a.code, b.code].sort((x, y) => x - y);
        assert.equal(codes[0], 0, 'One concurrent run must succeed');
        assert.notEqual(codes[1], 0, 'Second concurrent run must fail on active.lock');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('install.mjs: rejects tampered manifest schema_version, unknown file keys, and invalid hashes (v0.1.1 P1)', () => {
    const tmp = makeTempDir('cw-inst-man-');
    try {
        const proj = path.join(tmp, 'proj');
        const dest = path.join(proj, '.agents', 'skills', 'codex-worker');
        fs.mkdirSync(proj);
        assert.equal(runNode(installScript, ['--project', proj]).status, 0);

        const manifestPath = path.join(dest, '.codex-worker-install.json');
        const orig = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

        // Wrong schema_version
        fs.writeFileSync(manifestPath, JSON.stringify({ ...orig, schema_version: 99 }));
        assert.notEqual(runNode(installScript, ['--uninstall', '--project', proj]).status, 0);

        // Unknown file key in manifest
        fs.writeFileSync(manifestPath, JSON.stringify({
            ...orig,
            files: { ...orig.files, 'extra.txt': 'a'.repeat(64) }
        }));
        assert.notEqual(runNode(installScript, ['--uninstall', '--project', proj]).status, 0);

        // Invalid hash format
        fs.writeFileSync(manifestPath, JSON.stringify({
            ...orig,
            files: { ...orig.files, 'run.mjs': 'not-a-sha256' }
        }));
        assert.notEqual(runNode(installScript, ['--uninstall', '--project', proj]).status, 0);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: PATH auto-discovery ignores repo-internal symlinks and prefers native over earlier npm-js (v0.1.1 P1)', () => {
    const tmp = makeTempDir('cw-path-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Check PATH discovery', 'utf8');

        // Earlier PATH dir with npm-js entry pointing to a harmless mock
        const pathDir1 = path.join(tmp, 'bin1');
        const npmBinDir = path.join(pathDir1, 'node_modules', '@openai', 'codex', 'bin');
        fs.mkdirSync(npmBinDir, { recursive: true });
        writeMockScript(npmBinDir, 'codex.js', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '88888888-9999-4aaa-8bbb-cccccccccccc' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review', summary: 'from npm-js', changed_files: [],
        tests: [], blocked_questions: [], remaining: []
    }));
});
`);

        const gitLoc = execFileSync(win ? 'where.exe' : 'which', ['git'], { encoding: 'utf8', windowsHide: true })
            .trim().split(/\r?\n/)[0];
        const gitDir = path.dirname(gitLoc);

        // Verify npm-js fallback works when no native exists in PATH
        const envFallback = stateEnv(stateDir, { PATH: `${pathDir1}${path.delimiter}${gitDir}` });
        delete envFallback.CODEX_WORKER_BIN;
        const r1 = runNode(runScript, ['review', taskPath], { cwd: repoDir, env: envFallback });
        assert.equal(r1.status, 0, r1.stderr);
        const j1 = JSON.parse(r1.stdout);
        assert.equal(j1.launcher_kind, 'npm-js');

        // Earlier PATH dir whose codex.js points inside the untrusted repo MUST be skipped
        const repoEvilDir = path.join(repoDir, 'evil_bin');
        fs.mkdirSync(repoEvilDir, { recursive: true });
        const evilJs = writeMockScript(repoEvilDir, 'codex.js', 'process.exit(99);');
        const pathDirEvil = path.join(tmp, 'bin-evil');
        const evilLinkParent = path.join(pathDirEvil, 'node_modules', '@openai', 'codex', 'bin');
        fs.mkdirSync(evilLinkParent, { recursive: true });
        // Junction/dir symlink to repoEvilDir -> resolves back inside repo
        fs.rmSync(evilLinkParent, { recursive: true, force: true });
        fs.symlinkSync(repoEvilDir, evilLinkParent, win ? 'junction' : 'dir');
        assert.ok(fs.existsSync(evilJs));

        const envWithEvilFirst = stateEnv(stateDir, { PATH: `${pathDirEvil}${path.delimiter}${pathDir1}${path.delimiter}${gitDir}` });
        delete envWithEvilFirst.CODEX_WORKER_BIN;
        const r2 = runNode(runScript, ['review', taskPath], { cwd: repoDir, env: envWithEvilFirst });
        assert.equal(r2.status, 0, r2.stderr);
        const j2 = JSON.parse(r2.stdout);
        assert.equal(j2.integrity_ok, true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: live stderr progress, secret redaction, --progress=off, and safe transcript.md (v0.2.0)', () => {
    const tmp = makeTempDir('cw-viz-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Inspect code with ```fence``` inside', 'utf8');

        const mockEvents = writeMockScript(tmp, 'mock-events.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: '99999999-aaaa-4bbb-8ccc-dddddddddddd' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Checking auth Bearer super_secret_token_abcdef123456' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'git status --short', exit_code: 0, aggregated_output: 'clean\\n' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review',
        summary: 'All good',
        changed_files: [],
        tests: [{ check: 'lint', result: 'passed', evidence: '0 issues' }],
        blocked_questions: [],
        remaining: []
    }));
});
`);

        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockEvents });
        const r1 = runNode(runScript, ['review', taskPath], { cwd: repoDir, env });
        assert.equal(r1.status, 0, r1.stderr);
        const j1 = JSON.parse(r1.stdout);
        assert.equal(j1.integrity_ok, true);
        assert.ok(j1.started_at && j1.finished_at);
        assert.ok(r1.stderr.includes('[codex] Checking auth Bearer [REDACTED]'));
        assert.ok(!r1.stderr.includes('super_secret_token_abcdef123456'));
        assert.ok(r1.stderr.includes('[cmd exit=0] git status --short'));
        assert.ok(r1.stderr.includes('[codex-worker] done integrity_ok=true'));

        assert.ok(j1.transcript_path && fs.existsSync(j1.transcript_path));
        const md = fs.readFileSync(j1.transcript_path, 'utf8');
        assert.ok(md.includes('````text'), 'Dynamic fence must escape triple backticks in task.md');
        assert.ok(md.includes('Bearer [REDACTED]'));
        assert.ok(!md.includes('super_secret_token_abcdef123456'));
        assert.ok(md.includes('codex resume 99999999-aaaa-4bbb-8ccc-dddddddddddd'));

        // --progress=off suppresses live [codex]/[cmd] stderr lines while keeping stdout JSON clean
        const r2 = runNode(runScript, ['--progress=off', 'review', taskPath], { cwd: repoDir, env });
        assert.equal(r2.status, 0, r2.stderr);
        assert.ok(!r2.stderr.includes('[codex]'));
        assert.ok(!r2.stderr.includes('[cmd exit=0]'));
        assert.equal(JSON.parse(r2.stdout).integrity_ok, true);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('monitor.mjs: enforces Host/Origin/Token security, serves sanitized run data and SSE stream (v0.2.0)', async () => {
    const http = await import('node:http');
    const { createMonitorServer } = await import('../scripts/monitor.mjs');

    const tmp = makeTempDir('cw-mon-');
    let server = null;
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Monitor test <script>alert(1)</script>', 'utf8');

        const mockOk = writeMockScript(tmp, 'mock-mon.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'aaaaaaaa-1111-4222-8333-444444444444' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Working on task gho_1234567890abcdefghij' } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review',
        summary: 'Monitor ok',
        changed_files: [],
        tests: [],
        blocked_questions: [],
        remaining: []
    }));
});
`);
        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockOk });
        const runRes = runNode(runScript, ['review', taskPath], { cwd: repoDir, env });
        assert.equal(runRes.status, 0, runRes.stderr);
        const runData = JSON.parse(runRes.stdout);
        const runsRoot = path.join(stateDir, 'CodexWorkerRuns');
        const projectKey = path.basename(path.dirname(runData.dir));

        const monitor = createMonitorServer({ runsRoot, allowedKey: projectKey, port: 0 });
        server = monitor.server;
        const { port } = await monitor.listen();

        const rawReq = (reqPath, headers = {}) => new Promise((resolve, reject) => {
            const req = http.request({ host: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', c => { body += c; });
                res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
            });
            req.on('error', reject);
            req.end();
        });

        // 1. HTML shell serves with strict CSP & security headers
        const homeRes = await rawReq('/');
        assert.equal(homeRes.status, 200);
        assert.ok(homeRes.headers['content-security-policy']?.includes("frame-ancestors 'none'"));
        assert.equal(homeRes.headers['x-content-type-options'], 'nosniff');

        // 2. Host header DNS rebinding protection -> 403
        const badHost = await rawReq('/api/projects', { Host: `evil.example:${port}`, 'X-Monitor-Token': monitor.token });
        assert.equal(badHost.status, 403);

        // 3. Cross-origin / null Origin rejected -> 403
        const badOrigin = await rawReq('/api/projects', { Origin: 'http://evil.example', 'X-Monitor-Token': monitor.token });
        assert.equal(badOrigin.status, 403);
        const nullOrigin = await rawReq('/api/projects', { Origin: 'null', 'X-Monitor-Token': monitor.token });
        assert.equal(nullOrigin.status, 403);

        // 4. Unauthenticated API & SSE rejected -> 401
        assert.equal((await rawReq('/api/projects')).status, 401);
        assert.equal((await rawReq('/api/stream')).status, 401);
        assert.equal((await rawReq('/api/projects', { 'X-Monitor-Token': 'wrong' })).status, 401);

        // 5. Authorized /api/projects & /api/run returns sanitized data
        const projRes = await rawReq('/api/projects', { 'X-Monitor-Token': monitor.token });
        assert.equal(projRes.status, 200);
        const projJson = JSON.parse(projRes.body);
        assert.equal(projJson.projects.length, 1);
        assert.equal(projJson.projects[0].key, projectKey);

        const detailRes = await rawReq(`/api/run/${projectKey}/${runData.id}`, { 'X-Monitor-Token': monitor.token });
        assert.equal(detailRes.status, 200);
        const detail = JSON.parse(detailRes.body);
        assert.equal(detail.result.status, 'ready_for_review');
        assert.ok(detail.events.some(e => e.text?.includes('[REDACTED]')));
        assert.ok(!JSON.stringify(detail).includes('gho_1234567890abcdefghij'));

        // 6. Path traversal / unknown run rejected -> 404
        assert.equal((await rawReq('/api/run/../../../etc/passwd', { 'X-Monitor-Token': monitor.token })).status, 404);

        // 7. Authorized SSE stream delivers initial projects event
        const firstChunk = await new Promise((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1',
                port,
                path: '/api/stream',
                headers: { 'X-Monitor-Token': monitor.token }
            }, res => {
                assert.equal(res.statusCode, 200);
                res.setEncoding('utf8');
                res.once('data', chunk => {
                    req.destroy();
                    resolve(chunk);
                });
            });
            req.on('error', reject);
            req.end();
        });
        assert.ok(firstChunk.startsWith('data: '));
        const ssePayload = JSON.parse(firstChunk.slice(6).trim());
        assert.equal(ssePayload.type, 'projects');
        assert.equal(ssePayload.projects.length, 1);
    } finally {
        if (server) await new Promise(r => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('monitor.mjs: served inline <script> has valid JavaScript syntax (prevents template escaping bugs)', async () => {
    const http = await import('node:http');
    const { createMonitorServer } = await import('../scripts/monitor.mjs');
    const tmp = makeTempDir('cw-mon-syn-');
    let server = null;
    try {
        const monitor = createMonitorServer({ runsRoot: tmp, allowedKey: null, port: 0 });
        server = monitor.server;
        const { port } = await monitor.listen();
        const html = await new Promise((resolve, reject) => {
            http.get(`http://127.0.0.1:${port}/`, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', c => { body += c; });
                res.on('end', () => resolve(body));
            }).on('error', reject);
        });
        const m = /<script>([\s\S]*?)<\/script>/.exec(html);
        assert.ok(m && m[1], 'Expected inline <script> block in HTML_PAGE');
        // Throws SyntaxError if any unescaped newline/quote broke the inline script
        new Function(m[1]);
    } finally {
        if (server) await new Promise(r => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs & monitor.mjs: effective model, reasoning, tier, usage, and legacy backfill', async () => {
    const { createMonitorServer } = await import('../scripts/monitor.mjs');
    const sqlite = await import('node:sqlite').catch(() => null);
    const tmp = makeTempDir('cw-effective-');
    const oldHome = process.env.CODEX_HOME;
    const oldDisable = process.env.CODEX_MONITOR_DISABLE_CODEX_DB;
    let server;
    try {
        const repoDir = initTempGitRepo(tmp);
        const codexHome = path.join(tmp, 'codex-home');
        fs.mkdirSync(codexHome);
        fs.writeFileSync(path.join(codexHome, 'config.toml'), [
            'model = "demo-model-a"',
            "model_reasoning_effort = 'medium'",
            '[agents]',
            'model = "demo-model-ignored"',
            'model_reasoning_effort = "low"',
        ].join('\n'));
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Show effective runtime metadata');
        const threadId = 'aaaa0000-1111-4222-8333-444444444444';
        const expectedUsage = { input_tokens: 12300, cached_input_tokens: 8100, output_tokens: 420, reasoning_output_tokens: 20 };
        const mock = writeMockScript(tmp, 'mock-effective.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: ${JSON.stringify(threadId)} }));
    console.log('{"type":"turn.completed","usage":{"input_tokens":1e999,"output_tokens":"bad"}}');
    console.log(JSON.stringify({ type: 'turn.completed', usage: ${JSON.stringify({ ...expectedUsage, extra: 'ignored' })} }));
    fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({
        status: 'ready_for_review', summary: 'ok', changed_files: [], tests: [], blocked_questions: [], remaining: []
    }));
});
`);
        const env = stateEnv(path.join(tmp, 'state'), {
            CODEX_HOME: codexHome,
            CODEX_WORKER_CONFIG: path.join(tmp, 'no-worker-config.json'),
            CODEX_WORKER_BIN: mock,
        });
        const verifyMetadata = (run, model, reasoning, tier) => {
            assert.equal(run.effective_model, model);
            assert.equal(run.effective_reasoning, reasoning);
            assert.equal(run.tier, tier);
            assert.deepEqual(run.usage, expectedUsage);
        };
        const runAndVerify = (args, model, reasoning, tier) => {
            const response = runNode(runScript, [...args, 'review', taskPath], { cwd: repoDir, env });
            assert.equal(response.status, 0, response.stderr);
            const run = JSON.parse(response.stdout);
            const exitPath = path.join(run.dir, 'exit.json');
            const exit = JSON.parse(fs.readFileSync(exitPath, 'utf8'));
            verifyMetadata(run, model, reasoning, tier);
            verifyMetadata(exit, model, reasoning, tier);
            const transcript = fs.readFileSync(path.join(run.dir, 'transcript.md'), 'utf8');
            assert.ok(transcript.includes('`' + model + '` / `' + reasoning + '`'));
            if (tier) assert.ok(transcript.includes('tier=`' + tier + '`'));
            for (const [key, count] of Object.entries(expectedUsage)) assert.ok(transcript.includes('`' + key + '=' + count + '`'));
            return { run, exit, exitPath };
        };
        const defaults = runAndVerify([], 'demo-model-a', 'medium', null);
        const explicitArgs = ['--tier', 'light', '--model', 'demo-model-b', '--reasoning', 'high'];
        const explicit = runAndVerify(explicitArgs, 'demo-model-b', 'high', 'light');

        process.env.CODEX_HOME = codexHome;
        delete process.env.CODEX_MONITOR_DISABLE_CODEX_DB;
        if (sqlite) {
            const db = new sqlite.DatabaseSync(path.join(codexHome, 'state_5.sqlite'));
            try {
                db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, model TEXT, reasoning_effort TEXT)');
                db.prepare('INSERT INTO threads VALUES (?, ?, ?)').run(threadId, 'demo-model-db', 'xhigh');
            } finally {
                db.close();
            }
            runAndVerify(explicitArgs, 'demo-model-db', 'xhigh', 'light');
        }

        const projectKey = path.basename(path.dirname(defaults.run.dir));
        const runsRoot = path.dirname(path.dirname(defaults.run.dir));
        const monitor = createMonitorServer({ runsRoot, allowedKey: projectKey, port: 0 });
        server = monitor.server;
        const { port } = await monitor.listen();
        const get = async route => {
            const response = await fetch(`http://127.0.0.1:${port}${route}`, { headers: { 'X-Monitor-Token': monitor.token } });
            assert.equal(response.status, 200);
            return response.json();
        };
        const verifyApis = async (run, model, reasoning, tier) => {
            const { projects } = await get('/api/projects');
            verifyMetadata(projects[0].runs.find(entry => entry.id === run.id), model, reasoning, tier);
            verifyMetadata(await get(`/api/run/${projectKey}/${run.id}`), model, reasoning, tier);
        };
        await verifyApis(explicit.run, 'demo-model-b', 'high', 'light');

        delete defaults.exit.effective_model;
        delete defaults.exit.effective_reasoning;
        delete defaults.exit.usage;
        fs.writeFileSync(defaults.exitPath, JSON.stringify(defaults.exit));
        await verifyApis(defaults.run, sqlite ? 'demo-model-db' : null, sqlite ? 'xhigh' : null, null);
        process.env.CODEX_MONITOR_DISABLE_CODEX_DB = '1';
        await verifyApis(defaults.run, null, null, null);
    } finally {
        if (server) await new Promise(resolve => server.close(resolve));
        if (oldHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = oldHome;
        if (oldDisable === undefined) delete process.env.CODEX_MONITOR_DISABLE_CODEX_DB;
        else process.env.CODEX_MONITOR_DISABLE_CODEX_DB = oldDisable;
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: model/reasoning/profile/codex-home pass-through and quota handoff workflow', () => {
    const tmp = makeTempDir('cw-handoff-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const acct2Home = path.join(tmp, 'codex-acct2');
        fs.mkdirSync(acct2Home, { recursive: true });
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, '允许修改的文件：app.js\n目标：导出 value=2 和 helper() 函数。', 'utf8');

        // Account A partially modifies app.js then hits simulated quota exhaustion
        const mockQuotaHit = writeMockScript(tmp, 'mock-quota.mjs', `
import fs from 'node:fs';
process.stdin.resume();
process.stdin.on('end', () => {
    fs.writeFileSync('app.js', 'export const value = 2;\\n// TODO: helper\\n');
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'bbbbbbbb-1111-4222-8333-444444444444' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Updated value=2 in app.js, about to add helper()' } }) + '\\n');
    process.stderr.write('429 usage limit exceeded: quota exhausted\\n');
    process.exit(1);
});
`);

        const r1 = runNode(runScript, ['write', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockQuotaHit })
        });
        assert.equal(r1.status, 1);
        const j1 = JSON.parse(r1.stdout);
        assert.equal(j1.integrity_ok, false);

        // Generate handoff task file outside repo
        const handoffPath = path.join(tmp, 'handoff.md');
        const hRes = runNode(runScript, ['handoff', j1.id, handoffPath], {
            cwd: repoDir,
            env: stateEnv(stateDir)
        });
        assert.equal(hRes.status, 0, hRes.stderr);
        const hMeta = JSON.parse(hRes.stdout);
        assert.equal(hMeta.ok, true);
        assert.equal(hMeta.handoff_from, j1.id);
        const handoffMd = fs.readFileSync(handoffPath, 'utf8');
        assert.ok(handoffMd.includes('允许修改的文件：app.js'));
        assert.ok(handoffMd.includes('Updated value=2 in app.js'));
        assert.ok(handoffMd.includes(' M app.js'));
        assert.ok(handoffMd.includes('+export const value = 2;'));

        // Reject --codex-home inside repo
        const badHome = runNode(runScript, ['--codex-home', path.join(repoDir, '.codex-home'), 'review', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockQuotaHit })
        });
        assert.notEqual(badHome.status, 0);

        // Account B continues via --handoff-from + --codex-home + --model + --reasoning + --profile
        const mockAcctB = writeMockScript(tmp, 'mock-acct-b.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
const captured = {
    args,
    codex_home: process.env.CODEX_HOME
};
fs.writeFileSync(${JSON.stringify(path.join(tmp, 'acct-b-env.json'))}, JSON.stringify(captured));
process.stdin.resume();
process.stdin.on('end', () => {
    fs.writeFileSync('app.js', 'export const value = 2;\\nexport const helper = () => 42;\\n');
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'cccccccc-1111-4222-8333-555555555555' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review',
        summary: 'Completed helper() on Account B',
        changed_files: ['app.js'],
        tests: [{ check: 'smoke', result: 'passed', evidence: 'ok' }],
        blocked_questions: [],
        remaining: []
    }));
});
`);

        const r2 = runNode(runScript, [
            '--model', 'o3',
            '--reasoning', 'high',
            '--profile', 'deep',
            '--codex-home', acct2Home,
            '--handoff-from', j1.id,
            'write', handoffPath
        ], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockAcctB })
        });
        assert.equal(r2.status, 0, r2.stderr);
        const j2 = JSON.parse(r2.stdout);
        assert.equal(j2.integrity_ok, true);
        assert.equal(j2.handoff_from_run_id, j1.id);
        assert.equal(j2.model, 'o3');
        assert.equal(j2.reasoning, 'high');
        assert.equal(j2.profile, 'deep');
        assert.equal(j2.codex_home_custom, true);

        const cap = JSON.parse(fs.readFileSync(path.join(tmp, 'acct-b-env.json'), 'utf8'));
        assert.equal(cap.codex_home, acct2Home);
        assert.ok(cap.args.includes('-m') && cap.args.includes('o3'));
        const reviewerIdx = cap.args.indexOf('--approvals-reviewer');
        assert.ok(reviewerIdx !== -1 && cap.args[reviewerIdx + 1] === 'user');
        assert.ok(!cap.args.includes('approvals_reviewer="user"'));
        const effortIdx = cap.args.indexOf('--effort');
        assert.ok(effortIdx !== -1 && cap.args[effortIdx + 1] === 'high');
        assert.ok(cap.args.includes('-p') && cap.args.includes('deep'));
        assert.ok(!cap.args.includes('resume'), 'Handoff must start a fresh thread without resume');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: --tier and --account resolve from local config (~/.codex-worker.json)', () => {
    const tmp = makeTempDir('cw-tier-');
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');
        const acctBackup = path.join(tmp, 'codex-backup');
        fs.mkdirSync(acctBackup, { recursive: true });
        const cfgFile = path.join(tmp, 'worker-config.json');
        fs.writeFileSync(cfgFile, JSON.stringify({
            tiers: {
                light: { model: 'light-model', reasoning: 'low' },
                deep: { model: 'heavy-model', reasoning: 'high' }
            },
            accounts: {
                backup: acctBackup
            }
        }));
        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Simple task', 'utf8');

        const capFile = path.join(tmp, 'cap.json');
        const mock = writeMockScript(tmp, 'mock-tier.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
fs.writeFileSync(${JSON.stringify(capFile)}, JSON.stringify({ args, codex_home: process.env.CODEX_HOME }));
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'dddddddd-1111-4222-8333-666666666666' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review', summary: 'tier ok', changed_files: [],
        tests: [], blocked_questions: [], remaining: []
    }));
});
`);

        const r = runNode(runScript, ['--tier', 'light', '--account', 'backup', 'review', taskPath], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mock, CODEX_WORKER_CONFIG: cfgFile })
        });
        assert.equal(r.status, 0, r.stderr);
        const j = JSON.parse(r.stdout);
        assert.equal(j.tier, 'light');
        assert.equal(j.account, 'backup');
        assert.equal(j.model, 'light-model');
        assert.equal(j.reasoning, 'low');
        const cap = JSON.parse(fs.readFileSync(capFile, 'utf8'));
        assert.equal(cap.codex_home, acctBackup);
        assert.ok(cap.args.includes('-m') && cap.args.includes('light-model'));
        const reviewerIdx = cap.args.indexOf('--approvals-reviewer');
        assert.ok(reviewerIdx !== -1 && cap.args[reviewerIdx + 1] === 'user');
        assert.ok(!cap.args.includes('approvals_reviewer="user"'));
        const effortIdx = cap.args.indexOf('--effort');
        assert.ok(effortIdx !== -1 && cap.args[effortIdx + 1] === 'low');
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs: --allow-worktree allows linked worktrees on named branches, rejects detached HEAD and sibling-tree leaks, and isolates locks (v0.3.0)', async () => {
    const tmp = makeTempDir('cw-wt-');
    try {
        const repoDir = initTempGitRepo(tmp, 'main-repo');
        const stateDir = path.join(tmp, 'state');
        const wtDir = path.join(tmp, 'wt-feat');
        execFileSync('git', ['worktree', 'add', '-b', 'feat-wt', wtDir, 'HEAD'], { cwd: repoDir, windowsHide: true });

        const taskPath = path.join(tmp, 'task.md');
        fs.writeFileSync(taskPath, 'Worktree task', 'utf8');

        const mockOk = writeMockScript(tmp, 'mock-wt.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
const tid = process.env.MOCK_TID || 'eeeeeeee-1111-4222-8333-777777777777';
process.stdin.resume();
process.stdin.on('end', () => {
    setTimeout(() => {
        process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
        fs.writeFileSync(outFile, JSON.stringify({
            status: 'ready_for_review', summary: 'wt ok', changed_files: [],
            tests: [], blocked_questions: [], remaining: []
        }));
    }, 200);
});
`);

        const env = stateEnv(stateDir, { CODEX_WORKER_BIN: mockOk });

        // 1. Without --allow-worktree -> still rejected by default
        assert.notEqual(runNode(runScript, ['review', taskPath], { cwd: wtDir, env }).status, 0);

        // 2. With --allow-worktree on a linked worktree with a named branch -> succeeds!
        const wtRun = runNode(runScript, ['--allow-worktree', 'review', taskPath], { cwd: wtDir, env });
        assert.equal(wtRun.status, 0, wtRun.stderr);
        const wtJson = JSON.parse(wtRun.stdout);
        assert.equal(wtJson.integrity_ok, true);
        assert.equal(wtJson.worktree_kind, 'linked');
        assert.ok(wtJson.repository_key && wtJson.git_dir);

        // 3. Handoff output into sibling primary worktree MUST be rejected!
        const leakOut = path.join(repoDir, 'leaked-handoff.md');
        const leakRes = runNode(runScript, ['--allow-worktree', 'handoff', wtJson.id, leakOut], { cwd: wtDir, env });
        assert.notEqual(leakRes.status, 0);
        assert.ok(!fs.existsSync(leakOut));

        // 4. Handoff output outside all worktrees succeeds with --allow-worktree
        const safeOut = path.join(tmp, 'wt-handoff.md');
        const okHandoff = runNode(runScript, ['--allow-worktree', 'handoff', wtJson.id, safeOut], { cwd: wtDir, env });
        assert.equal(okHandoff.status, 0, okHandoff.stderr);
        assert.ok(fs.existsSync(safeOut));

        // 5. Parallel execution across main repo and linked worktree succeeds (independent per-worktree locks)
        const runAsync = (cwd, args) => new Promise(resolve => {
            const p = spawn(process.execPath, [runScript, ...args], {
                cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
            });
            let out = '';
            p.stdout.on('data', d => { out += d; });
            p.on('close', code => resolve({ code, out }));
        });
        const [mainRes, linkedRes] = await Promise.all([
            runAsync(repoDir, ['review', taskPath]),
            runAsync(wtDir, ['--allow-worktree', 'review', taskPath])
        ]);
        assert.equal(mainRes.code, 0);
        assert.equal(linkedRes.code, 0);

        // 6. With --allow-worktree, a linked worktree with detached HEAD still fails.
        const detachedWt = path.join(tmp, 'detached-wt');
        execFileSync('git', ['worktree', 'add', '--detach', detachedWt, 'HEAD'], { cwd: repoDir, windowsHide: true });
        const detachedRes = runNode(runScript, ['--allow-worktree', 'review', taskPath], { cwd: detachedWt, env });
        assert.notEqual(detachedRes.status, 0);
        assert.match(detachedRes.stderr, /ref HEAD is not a symbolic ref/);
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test('run.mjs & monitor.mjs: explicit --title, H1 auto-extract, and semantic legacy title fallback (v0.3.1)', async () => {
    const http = await import('node:http');
    const { createMonitorServer } = await import('../scripts/monitor.mjs');
    const tmp = makeTempDir('cw-title-');
    let server = null;
    try {
        const repoDir = initTempGitRepo(tmp);
        const stateDir = path.join(tmp, 'state');

        const mockTitle = writeMockScript(tmp, 'mock-title.mjs', `
import fs from 'node:fs';
const args = process.argv.slice(2);
const outFile = args[args.indexOf('-o') + 1];
const rIdx = args.indexOf('resume');
const tid = rIdx !== -1 ? args[rIdx + 1] : (process.env.MOCK_TID || '12345678-1111-4222-8333-444444444444');
const summary = process.env.MOCK_SUMMARY || '默认摘要内容';
process.stdin.resume();
process.stdin.on('end', () => {
    process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: tid }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
    fs.writeFileSync(outFile, JSON.stringify({
        status: 'ready_for_review',
        summary,
        changed_files: [],
        tests: [],
        blocked_questions: [],
        remaining: []
    }));
});
`);

        // 1. Explicit --title persists to stdout JSON, exit.json, and transcript.md H1
        const t1 = path.join(tmp, 't1.md');
        fs.writeFileSync(t1, '只读检查 task body', 'utf8');
        const r1 = runNode(runScript, ['--title', '背包系统重构', 'review', t1], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockTitle, MOCK_TID: '11111111-aaaa-4bbb-8ccc-111111111111' })
        });
        assert.equal(r1.status, 0, r1.stderr);
        const j1 = JSON.parse(r1.stdout);
        assert.equal(j1.title, '背包系统重构');
        assert.equal(JSON.parse(fs.readFileSync(path.join(j1.dir, 'exit.json'), 'utf8')).title, '背包系统重构');
        assert.ok(fs.readFileSync(j1.transcript_path, 'utf8').startsWith('# 背包系统重构\n'));

        // 2. Without --title, H1 heading on line 1 is auto-extracted
        const t2 = path.join(tmp, 't2.md');
        fs.writeFileSync(t2, '# 支付模块评审\n\n检查边界异常。', 'utf8');
        const r2 = runNode(runScript, ['review', t2], {
            cwd: repoDir,
            env: stateEnv(stateDir, { CODEX_WORKER_BIN: mockTitle, MOCK_TID: '22222222-aaaa-4bbb-8ccc-222222222222' })
        });
        assert.equal(r2.status, 0, r2.stderr);
        const j2 = JSON.parse(r2.stdout);
        assert.equal(j2.title, '支付模块评审');

        // 3. Legacy run without --title or H1: boilerplate task.md falls back to result.summary
        const t3 = path.join(tmp, 't3.md');
        fs.writeFileSync(t3, '只读架构讨论任务（严禁修改任何文件、严禁执行 Git 写操作）：\n\n背景：长描述。', 'utf8');
        const r3 = runNode(runScript, ['review', t3], {
            cwd: repoDir,
            env: stateEnv(stateDir, {
                CODEX_WORKER_BIN: mockTitle,
                MOCK_TID: '33333333-aaaa-4bbb-8ccc-333333333333',
                MOCK_SUMMARY: '明确拍板：推荐新增显式参数 --allow-worktree，默认仍只允许主工作区。'
            })
        });
        assert.equal(r3.status, 0, r3.stderr);
        const j3 = JSON.parse(r3.stdout);
        assert.equal(j3.title, null);

        // 4. Resumed Round 2 starting with 继续上一轮... keeps a clean title
        const t4 = path.join(tmp, 't4.md');
        fs.writeFileSync(t4, '继续上一轮只读讨论（严禁修改任何文件）：\n\n问题：确认日志字段命名。', 'utf8');
        const r4 = runNode(runScript, ['review', t4, j3.id], {
            cwd: repoDir,
            env: stateEnv(stateDir, {
                CODEX_WORKER_BIN: mockTitle,
                MOCK_SUMMARY: '已完成字段命名确认。'
            })
        });
        assert.equal(r4.status, 0, r4.stderr);
        const j4 = JSON.parse(r4.stdout);

        const runsRoot = path.join(stateDir, 'CodexWorkerRuns');
        const projectKey = path.basename(path.dirname(j1.dir));
        const monitor = createMonitorServer({ runsRoot, allowedKey: projectKey, port: 0 });
        server = monitor.server;
        const { port } = await monitor.listen();

        const data = await new Promise((resolve, reject) => {
            http.get({
                host: '127.0.0.1',
                port,
                path: '/api/projects',
                headers: { 'X-Monitor-Token': monitor.token }
            }, res => {
                let body = '';
                res.setEncoding('utf8');
                res.on('data', c => { body += c; });
                res.on('end', () => resolve(JSON.parse(body)));
            }).on('error', reject);
        });

        const byId = new Map(data.projects[0].runs.map(r => [r.id, r]));
        assert.equal(byId.get(j1.id).title, '背包系统重构');
        assert.equal(byId.get(j2.id).title, '支付模块评审');
        assert.equal(byId.get(j3.id).title, '推荐新增显式参数 --allow-worktree，默认仍只允许主工作区');
        assert.ok(!byId.get(j3.id).title.includes('只读架构讨论任务'));
        assert.equal(byId.get(j4.id).title, '确认日志字段命名');
        assert.ok(!byId.get(j4.id).title.includes('继续上一轮'));
    } finally {
        if (server) await new Promise(r => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
