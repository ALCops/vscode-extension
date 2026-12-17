import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: mocks.log,
}));

import { stageAndReplaceFiles, cleanupAsideFolders, ASIDE_DIR_NAME, ASIDE_MIN_AGE_MS, type StagingFsOps } from '../src/file-staging.js';
import { failingFsOps, realFsOps } from './helpers/staging-fs-ops.js';
import { startDllLocker, removeDirWithRetry, type DllLocker } from './helpers/dll-locker.js';

/**
 * Windows only: the AL Language server keeps analyzer DLLs memory-mapped, so they cannot be
 * overwritten or deleted, only renamed. These tests load a real DLL in a `pwsh` child process and
 * prove that the rename-aside staging, its rollback and the aside-folder cleanup work against it.
 */

const TIMEOUT = 30_000;
const FIXTURES = path.join(__dirname, 'fixtures');
const OLD_DLL = path.join(FIXTURES, 'compiler-net80', 'Microsoft.Dynamics.Nav.CodeAnalysis.dll');
const NEW_DLL = path.join(FIXTURES, 'compiler-netstandard21', 'Microsoft.Dynamics.Nav.CodeAnalysis.dll');

// The names sort so that the locked file is staged before the others
const LOCKED = 'A-Locked.dll';
const OTHER = 'B-Other.dll';
const STALE = 'C-Stale.dll';

const lockers = new Set<DllLocker>();

function errorCode(fn: () => void): string | undefined {
    try {
        fn();
    } catch (error) {
        return (error as NodeJS.ErrnoException).code;
    }
    return undefined;
}

describe.runIf(process.platform === 'win32')('file staging against a locked DLL (Windows)', () => {
    let tempDir: string;
    let sourceDir: string;
    let targetDir: string;
    let locker: DllLocker;

    beforeEach(async () => {
        vi.clearAllMocks();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-staging-win-test-'));
        sourceDir = path.join(tempDir, 'source');
        targetDir = path.join(tempDir, 'target');
        fs.mkdirSync(sourceDir);
        fs.mkdirSync(targetDir);

        fs.copyFileSync(OLD_DLL, path.join(targetDir, LOCKED));
        fs.writeFileSync(path.join(targetDir, OTHER), 'old other');
        fs.writeFileSync(path.join(targetDir, STALE), 'old stale');
        fs.writeFileSync(path.join(targetDir, '.alcops-manifest.json'), '{}');

        fs.copyFileSync(NEW_DLL, path.join(sourceDir, LOCKED));
        fs.writeFileSync(path.join(sourceDir, OTHER), 'new other');

        locker = await startDllLocker(path.join(targetDir, LOCKED));
        lockers.add(locker);
    }, TIMEOUT);

    afterEach(async () => {
        // Runs also when a test failed: no process or temp folder may be left behind
        await locker?.stop();
        await removeDirWithRetry(tempDir);
        expect(fs.existsSync(tempDir)).toBe(false);
    }, TIMEOUT);

    afterAll(() => {
        expect([...lockers].filter(l => l.isAlive()).map(l => l.pid)).toEqual([]);
    }, TIMEOUT);

    /** All files below a folder, as relative path → content (hex). */
    function snapshot(dir: string): Record<string, string> {
        const result: Record<string, string> = {};
        const walk = (current: string): void => {
            for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
                const full = path.join(current, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                } else {
                    result[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full).toString('hex');
                }
            }
        };
        walk(dir);
        return result;
    }

    function asideDirs(): string[] {
        const root = path.join(targetDir, ASIDE_DIR_NAME);
        return fs.existsSync(root) ? fs.readdirSync(root) : [];
    }

    /** True while the file is still mapped by the locker: opening it for writing fails with EBUSY. Changes nothing. */
    function isMapped(filePath: string): boolean {
        return errorCode(() => fs.closeSync(fs.openSync(filePath, 'r+'))) === 'EBUSY';
    }

    /** Real fs calls, recorded as `op:fileName`. */
    function recordingFsOps(inner: StagingFsOps, calls: string[]): StagingFsOps {
        return {
            renameSync: (a, b) => { calls.push(`renameSync:${path.basename(a)}`); inner.renameSync(a, b); },
            copyFileSync: (a, b) => { calls.push(`copyFileSync:${path.basename(b)}`); inner.copyFileSync(a, b); },
            unlinkSync: (a) => { calls.push(`unlinkSync:${path.basename(a)}`); inner.unlinkSync(a); },
            rmSync: (a, o) => { calls.push(`rmSync:${path.basename(a)}`); inner.rmSync(a, o); },
        };
    }

    it('cannot overwrite or delete the locked DLL, only rename it (the lock is real)', { timeout: TIMEOUT }, () => {
        const lockedPath = path.join(targetDir, LOCKED);
        const movedPath = path.join(targetDir, 'moved', LOCKED);
        fs.mkdirSync(path.dirname(movedPath));

        expect(errorCode(() => fs.writeFileSync(lockedPath, 'x'))).toBe('EBUSY');
        expect(errorCode(() => fs.copyFileSync(NEW_DLL, lockedPath))).toBe('EBUSY');
        expect(errorCode(() => fs.unlinkSync(lockedPath))).toBe('EPERM');

        fs.renameSync(lockedPath, movedPath);
        fs.renameSync(movedPath, lockedPath);

        expect(fs.readFileSync(lockedPath)).toEqual(fs.readFileSync(OLD_DLL));
    });

    it('replaces the locked DLL by moving it aside', { timeout: TIMEOUT }, () => {
        const result = stageAndReplaceFiles(sourceDir, targetDir, { staleFiles: [STALE] });

        expect(result).toEqual({ success: true, replacedCount: 2, failedFiles: [] });
        expect(fs.readFileSync(path.join(targetDir, LOCKED))).toEqual(fs.readFileSync(NEW_DLL));
        expect(fs.readFileSync(path.join(targetDir, OTHER), 'utf-8')).toBe('new other');
        expect(fs.existsSync(path.join(targetDir, STALE))).toBe(false);

        expect(asideDirs()).toHaveLength(1);
        const aside = path.join(targetDir, ASIDE_DIR_NAME, asideDirs()[0]);
        expect(fs.readdirSync(aside).sort()).toEqual([LOCKED, OTHER, STALE]);
        expect(fs.readFileSync(path.join(aside, LOCKED))).toEqual(fs.readFileSync(OLD_DLL));
        expect(fs.readFileSync(path.join(aside, STALE), 'utf-8')).toBe('old stale');
        // The old DLL is still loaded in the locker, from its new place
        expect(isMapped(path.join(aside, LOCKED))).toBe(true);
        // The new DLL is not locked
        expect(isMapped(path.join(targetDir, LOCKED))).toBe(false);
        expect(fs.readFileSync(path.join(targetDir, LOCKED))).toEqual(fs.readFileSync(NEW_DLL));
    });

    it('restores the locked DLL when a later copy fails', { timeout: TIMEOUT }, () => {
        const before = snapshot(targetDir);
        const calls: string[] = [];

        const result = stageAndReplaceFiles(sourceDir, targetDir, {
            staleFiles: [STALE],
            fsOps: recordingFsOps(failingFsOps('copyFileSync', OTHER), calls),
        });

        expect(result.success).toBe(false);
        expect(result.failedFiles).toEqual([OTHER]);
        // Not vacuous: the locked DLL was moved aside and replaced before the failure
        const failedCopy = calls.indexOf(`copyFileSync:${OTHER}`);
        expect(calls.indexOf(`renameSync:${LOCKED}`)).toBeGreaterThanOrEqual(0);
        expect(calls.indexOf(`renameSync:${LOCKED}`)).toBeLessThan(failedCopy);
        expect(calls.indexOf(`copyFileSync:${LOCKED}`)).toBeGreaterThanOrEqual(0);
        expect(calls.indexOf(`copyFileSync:${LOCKED}`)).toBeLessThan(failedCopy);

        expect(snapshot(targetDir)).toEqual(before);
        expect(asideDirs()).toEqual([]);
        // Only the emptied .alcops-old root is left, for the cleanup at the next start
        expect(fs.existsSync(path.join(targetDir, ASIDE_DIR_NAME))).toBe(true);
        // The mapped file itself was renamed back over the new copy
        expect(isMapped(path.join(targetDir, LOCKED))).toBe(true);
    });

    it('restores the locked DLL when the commit step (manifest write) throws', { timeout: TIMEOUT }, () => {
        const before = snapshot(targetDir);
        let lockedAtCommit: Buffer | undefined;

        const result = stageAndReplaceFiles(sourceDir, targetDir, {
            staleFiles: [STALE],
            commit: () => {
                lockedAtCommit = fs.readFileSync(path.join(targetDir, LOCKED));
                throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
            },
            fsOps: realFsOps,
        });

        expect(result).toEqual({
            success: false,
            replacedCount: 0,
            failedFiles: [],
            reason: 'ENOSPC: no space left on device',
            errorCode: 'ENOSPC',
        });
        // All files were in place when the commit step ran, the new DLL included
        expect(lockedAtCommit).toEqual(fs.readFileSync(NEW_DLL));
        expect(snapshot(targetDir)).toEqual(before);
        expect(asideDirs()).toEqual([]);
        expect(isMapped(path.join(targetDir, LOCKED))).toBe(true);
    });

    it('keeps an aside folder with a locked DLL and removes it once the lock is gone', { timeout: TIMEOUT }, async () => {
        expect(stageAndReplaceFiles(sourceDir, targetDir, { staleFiles: [STALE] }).success).toBe(true);
        const asideRoot = path.join(targetDir, ASIDE_DIR_NAME);
        const [aside] = asideDirs();
        const later = (): number => Date.now() + ASIDE_MIN_AGE_MS + 1000;

        cleanupAsideFolders(targetDir, { now: later() });

        expect(asideDirs()).toEqual([aside]);
        expect(fs.existsSync(path.join(asideRoot, aside, LOCKED))).toBe(true);
        expect(mocks.log.debug).toHaveBeenCalledWith(expect.stringContaining('retrying on the next start'));

        await locker.stop();
        // Windows releases the mapping shortly after the process exits
        const deadline = Date.now() + 5_000;
        while (fs.existsSync(asideRoot) && Date.now() < deadline) {
            cleanupAsideFolders(targetDir, { now: later() });
            if (fs.existsSync(asideRoot)) {
                await delay(100);
            }
        }

        expect(fs.existsSync(asideRoot)).toBe(false);
        expect(fs.readFileSync(path.join(targetDir, LOCKED))).toEqual(fs.readFileSync(NEW_DLL));
    });
});

describe.runIf(process.platform === 'win32')('DLL locker (Windows)', () => {
    it('fails when pwsh cannot load the DLL', { timeout: TIMEOUT }, async () => {
        const missing = path.join(os.tmpdir(), `alcops-staging-win-test-missing-${process.pid}.dll`);
        expect(fs.existsSync(missing)).toBe(false);

        const error = await startDllLocker(missing).then(
            async (locker) => {
                await locker.stop();
                throw new Error('startDllLocker resolved for a DLL that does not exist');
            },
            (reason: unknown) => reason
        );

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/^pwsh exited \(code 1, /);
        expect((error as Error).message).toContain('Could not load file or assembly');
    });
});
