#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const SKILL_NAME = 'codex-worker';
const INSTALLER_ID = 'antigravity-codex-bridge';
const MANIFEST_NAME = '.codex-worker-install.json';
const REQUIRED_FILES = ['SKILL.md', 'run.mjs', 'delivery.schema.json', 'README.md'];
const REQUIRED_FILE_SET = new Set(REQUIRED_FILES);
const SHA256_RE = /^[a-f0-9]{64}$/i;
const KNOWN_FLAGS = new Set(['--global', '--project', '--link', '--force', '--uninstall', '-h', '--help']);
const win = process.platform === 'win32';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const sourceDir = path.join(repoRoot, 'skills', SKILL_NAME);

function usage() {
    console.log([
        'Usage:',
        '  node scripts/install.mjs --global [--link] [--force]',
        '  node scripts/install.mjs --project <repo-path> [--link] [--force]',
        '  node scripts/install.mjs --uninstall --global',
        '  node scripts/install.mjs --uninstall --project <repo-path>',
        '',
        'Options:',
        '  --global          Install to ~/.gemini/config/skills/codex-worker',
        '  --project <path>  Install to <path>/.agents/skills/codex-worker',
        '  --link            Create a symlink (Windows directory junction) instead of copying files',
        '  --force           Replace an existing managed installation (with backup/rollback)',
        '  --uninstall       Remove an existing managed installation safely',
        '  -h, --help        Show this help'
    ].join('\n'));
}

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

function sha256File(filePath) {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseArgs(argv) {
    const opts = { global: false, project: null, link: false, force: false, uninstall: false, help: false };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--global') opts.global = true;
        else if (arg === '--link') opts.link = true;
        else if (arg === '--force') opts.force = true;
        else if (arg === '--uninstall') opts.uninstall = true;
        else if (arg === '-h' || arg === '--help') opts.help = true;
        else if (arg === '--project') {
            if (opts.project !== null) throw new Error('--project cannot be specified more than once');
            const next = argv[++i];
            if (!next || KNOWN_FLAGS.has(next)) {
                throw new Error('--project requires a directory path');
            }
            opts.project = next;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (!opts.help) {
        if (opts.global && opts.project !== null) {
            throw new Error('Specify either --global or --project, not both');
        }
        if (opts.uninstall && (opts.link || opts.force)) {
            throw new Error('--uninstall cannot be combined with --link or --force');
        }
    }
    return opts;
}

function assertSafeTargetPath(destDir, sourceReal) {
    const parentDir = path.dirname(destDir);
    const parentReal = resolveNearestRealpath(parentDir);
    if (isInsideOrEqual(sourceReal, parentReal)) {
        throw new Error(`Refusing to operate inside source skill directory: ${destDir}`);
    }
    const existing = fs.lstatSync(destDir, { throwIfNoEntry: false });
    const isLink = existing?.isSymbolicLink() ?? false;
    if (!isLink) {
        const physicalTarget = path.join(parentReal, path.basename(destDir));
        if (isInsideOrEqual(sourceReal, physicalTarget) || isInsideOrEqual(physicalTarget, sourceReal)) {
            throw new Error(`Refusing to modify or remove source skill directory: ${destDir} -> ${physicalTarget}`);
        }
    }
}

function inspectManagedInstall(destDir, sourceReal) {
    const stat = fs.lstatSync(destDir, { throwIfNoEntry: false });
    if (!stat) return { exists: false };

    if (stat.isSymbolicLink()) {
        let linkTarget = null;
        let realTarget = null;
        let broken = false;
        try {
            linkTarget = fs.readlinkSync(destDir);
        } catch {
            linkTarget = null;
        }
        try {
            realTarget = fs.realpathSync(destDir);
        } catch {
            broken = true;
        }
        const pointsToSource = realTarget !== null &&
            normalizeForCompare(realTarget) === normalizeForCompare(sourceReal);
        const brokenMatchesSource = broken && linkTarget !== null &&
            normalizeForCompare(path.resolve(path.dirname(destDir), linkTarget)) === normalizeForCompare(sourceReal);
        if (!pointsToSource && !brokenMatchesSource) {
            throw new Error(
                `Refusing to touch symlink not pointing to this skill (${destDir} -> ${realTarget || linkTarget || 'unknown'})`
            );
        }
        return { exists: true, kind: 'symlink', broken };
    }

    if (!stat.isDirectory()) {
        throw new Error(`Refusing to modify non-directory target: ${destDir}`);
    }

    const manifestPath = path.join(destDir, MANIFEST_NAME);
    const manifestStat = fs.lstatSync(manifestPath, { throwIfNoEntry: false });
    if (!manifestStat || !manifestStat.isFile()) {
        throw new Error(
            `Refusing to modify unmanaged directory (missing ${MANIFEST_NAME}): ${destDir}`
        );
    }

    let manifest;
    try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (e) {
        throw new Error(`Invalid install manifest at ${manifestPath}: ${e.message}`);
    }
    if (
        manifest?.installer !== INSTALLER_ID ||
        manifest?.skill !== SKILL_NAME ||
        manifest?.schema_version !== 1 ||
        !manifest?.files ||
        typeof manifest.files !== 'object' ||
        Array.isArray(manifest.files)
    ) {
        throw new Error(`Refusing to modify directory with unrecognized manifest: ${manifestPath}`);
    }

    const fileEntries = Object.entries(manifest.files);
    if (fileEntries.length === 0) {
        throw new Error(`Refusing to modify directory with empty manifest file list: ${manifestPath}`);
    }
    for (const [name, hash] of fileEntries) {
        if (!REQUIRED_FILE_SET.has(name) || typeof hash !== 'string' || !SHA256_RE.test(hash)) {
            throw new Error(`Refusing to modify directory with invalid manifest entry (${name}): ${manifestPath}`);
        }
    }

    const managedNames = new Set(Object.keys(manifest.files));
    const unmodifiedManaged = [];
    const modifiedManaged = [];
    const unknownEntries = [];

    for (const entry of fs.readdirSync(destDir)) {
        if (entry === MANIFEST_NAME) continue;
        const full = path.join(destDir, entry);
        if (!managedNames.has(entry)) {
            unknownEntries.push(entry);
            continue;
        }
        const entryStat = fs.lstatSync(full);
        if (!entryStat.isFile()) {
            modifiedManaged.push(entry);
            continue;
        }
        const expectedHash = manifest.files[entry];
        if (typeof expectedHash === 'string' && sha256File(full) === expectedHash) {
            unmodifiedManaged.push(entry);
        } else {
            modifiedManaged.push(entry);
        }
    }

    return {
        exists: true,
        kind: 'directory',
        manifestPath,
        unmodifiedManaged,
        modifiedManaged,
        unknownEntries
    };
}

function removeManagedDirectory(destDir, info) {
    for (const file of info.unmodifiedManaged) {
        fs.unlinkSync(path.join(destDir, file));
    }
    const preserved = [...info.modifiedManaged, ...info.unknownEntries];
    if (preserved.length === 0) {
        fs.unlinkSync(info.manifestPath);
        fs.rmdirSync(destDir);
        return { fullyRemoved: true, preserved: [] };
    }
    return { fullyRemoved: false, preserved };
}

function stageInstallation(baseDir, link, sourceReal) {
    const stageDir = path.join(baseDir, `${SKILL_NAME}.install-${randomUUID()}`);
    let created = false;
    try {
        if (link) {
            const linkType = win ? 'junction' : 'dir';
            fs.symlinkSync(sourceReal, stageDir, linkType);
            created = true;
            return { stageDir, linkType };
        }
        fs.mkdirSync(stageDir, { recursive: false });
        created = true;
        const hashes = {};
        for (const file of REQUIRED_FILES) {
            const src = path.join(sourceReal, file);
            const dst = path.join(stageDir, file);
            fs.copyFileSync(src, dst);
            hashes[file] = sha256File(dst);
        }
        const manifest = {
            installer: INSTALLER_ID,
            skill: SKILL_NAME,
            schema_version: 1,
            files: hashes
        };
        fs.writeFileSync(path.join(stageDir, MANIFEST_NAME), JSON.stringify(manifest, null, 2));
        for (const file of REQUIRED_FILES) {
            if (!fs.statSync(path.join(stageDir, file), { throwIfNoEntry: false })?.isFile()) {
                throw new Error(`Staged verification failed for ${file}`);
            }
        }
        return { stageDir, linkType: null };
    } catch (e) {
        if (created) cleanupTemp(stageDir);
        throw e;
    }
}

function cleanupTemp(targetPath) {
    const stat = fs.lstatSync(targetPath, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) {
        fs.unlinkSync(targetPath);
    } else {
        fs.rmSync(targetPath, { recursive: true, force: true });
    }
}

function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help || (!opts.global && opts.project === null)) {
        usage();
        process.exitCode = opts.help ? 0 : 1;
        return;
    }

    if (!fs.statSync(sourceDir, { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Missing source skill directory: ${sourceDir}`);
    }
    const sourceReal = fs.realpathSync(sourceDir);

    const baseDir = opts.global
        ? path.join(os.homedir(), '.gemini', 'config', 'skills')
        : path.join(path.resolve(opts.project), '.agents', 'skills');
    const destDir = path.join(baseDir, SKILL_NAME);

    assertSafeTargetPath(destDir, sourceReal);

    if (opts.uninstall) {
        const info = inspectManagedInstall(destDir, sourceReal);
        if (!info.exists) {
            console.log(`Nothing to remove at ${destDir}`);
            return;
        }
        if (info.kind === 'symlink') {
            fs.unlinkSync(destDir);
            console.log(`Removed link ${destDir}`);
            return;
        }
        const res = removeManagedDirectory(destDir, info);
        if (res.fullyRemoved) {
            console.log(`Removed ${destDir}`);
        } else {
            console.log(`Removed unmodified managed files from ${destDir}, preserved user files: ${res.preserved.join(', ')}`);
        }
        return;
    }

    for (const file of REQUIRED_FILES) {
        const full = path.join(sourceReal, file);
        if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) {
            throw new Error(`Missing required source file: ${full}`);
        }
    }

    if (opts.project !== null && !fs.statSync(path.resolve(opts.project), { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error(`Project directory does not exist: ${path.resolve(opts.project)}`);
    }

    const existingInfo = inspectManagedInstall(destDir, sourceReal);
    if (existingInfo.exists) {
        if (!opts.force) {
            throw new Error(`Destination already exists: ${destDir} (use --force to replace)`);
        }
        if (existingInfo.kind === 'directory' &&
            (existingInfo.modifiedManaged.length > 0 || existingInfo.unknownEntries.length > 0)) {
            const kept = [...existingInfo.modifiedManaged, ...existingInfo.unknownEntries];
            throw new Error(
                `Refusing to overwrite modified or custom files in ${destDir}: ${kept.join(', ')}`
            );
        }
    }

    fs.mkdirSync(baseDir, { recursive: true });
    const { stageDir, linkType } = stageInstallation(baseDir, opts.link, sourceReal);

    if (!existingInfo.exists) {
        try {
            fs.renameSync(stageDir, destDir);
        } catch (e) {
            cleanupTemp(stageDir);
            throw e;
        }
    } else {
        const backupDir = path.join(baseDir, `${SKILL_NAME}.backup-${randomUUID()}`);
        let movedOld = false;
        try {
            fs.renameSync(destDir, backupDir);
            movedOld = true;
            fs.renameSync(stageDir, destDir);
        } catch (e) {
            let rollbackNote = '';
            if (movedOld && !fs.lstatSync(destDir, { throwIfNoEntry: false })) {
                try {
                    fs.renameSync(backupDir, destDir);
                    rollbackNote = ' (previous installation restored)';
                } catch (rbErr) {
                    rollbackNote = ` (rollback failed: ${rbErr.message}; previous installation preserved at ${backupDir})`;
                }
            }
            cleanupTemp(stageDir);
            throw new Error(`Failed to replace existing installation: ${e.message}${rollbackNote}`);
        }
        try {
            if (existingInfo.kind === 'symlink') {
                fs.unlinkSync(backupDir);
            } else {
                const backupInfo = inspectManagedInstall(backupDir, sourceReal);
                removeManagedDirectory(backupDir, backupInfo);
            }
        } catch (cleanupErr) {
            console.error(`Warning: new installation succeeded, but cleanup of backup failed (${backupDir}): ${cleanupErr.message}`);
        }
    }

    if (opts.link) {
        console.log(`Linked ${destDir} -> ${sourceReal} (${linkType})`);
    } else {
        console.log(`Installed ${SKILL_NAME} to ${destDir}`);
    }
}

try {
    main();
} catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
}
