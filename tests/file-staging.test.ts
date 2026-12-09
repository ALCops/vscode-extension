import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: mocks.log,
}));

import { stageAndReplaceFiles, cleanupAsideFolders, ASIDE_DIR_NAME, ASIDE_MIN_AGE_MS, type StagingFsOps } from '../src/file-staging.js';

const realFsOps: StagingFsOps = {
    renameSync: (a, b) => fs.renameSync(a, b),
    copyFileSync: (a, b) => fs.copyFileSync(a, b),
    unlinkSync: (a) => fs.unlinkSync(a),
    rmSync: (a, o) => fs.rmSync(a, o),
};

/** Real fs, except that the given call throws for the given file name. */
function failingFsOps(op: keyof StagingFsOps, fileName: string, code = 'EBUSY'): StagingFsOps {
    const fail = (p: string): void => {
        if (path.basename(p) === fileName) {
            throw Object.assign(new Error(`${code}: injected failure on ${fileName}`), { code });
        }
    };
    return {
        renameSync: (a, b) => { if (op === 'renameSync') { fail(a); } realFsOps.renameSync(a, b); },
        copyFileSync: (a, b) => { if (op === 'copyFileSync') { fail(b); } realFsOps.copyFileSync(a, b); },
        unlinkSync: (a) => { if (op === 'unlinkSync') { fail(a); } realFsOps.unlinkSync(a); },
        rmSync: (a, o) => { if (op === 'rmSync') { fail(a); } realFsOps.rmSync(a, o); },
    };
}

describe('file staging', () => {
    let tempDir: string;
    let sourceDir: string;
    let targetDir: string;

    beforeEach(() => {
        vi.clearAllMocks();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-staging-test-'));
        sourceDir = path.join(tempDir, 'source');
        targetDir = path.join(tempDir, 'target');
        fs.mkdirSync(sourceDir);
        fs.mkdirSync(targetDir);
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function write(dir: string, files: Record<string, string>): void {
        for (const [name, content] of Object.entries(files)) {
            fs.writeFileSync(path.join(dir, name), content);
        }
    }

    /** All files below a folder, as relative path → content. */
    function snapshot(dir: string): Record<string, string> {
        const result: Record<string, string> = {};
        const walk = (current: string): void => {
            for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
                const full = path.join(current, entry.name);
                if (entry.isDirectory()) {
                    walk(full);
                } else {
                    result[path.relative(dir, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf-8');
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

    describe('stageAndReplaceFiles', () => {
        it('replaces, adds and moves stale files aside', () => {
            write(targetDir, {
                'A.dll': 'old A',
                'Stale.dll': 'old stale',
                'Microsoft.Dynamics.Nav.CodeAnalysis.dll': 'compiler',
                '.alcops-manifest.json': '{}',
            });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B' });

            const result = stageAndReplaceFiles(sourceDir, targetDir, { staleFiles: ['Stale.dll'] });

            expect(result).toEqual({ success: true, replacedCount: 2, failedFiles: [] });
            const [aside] = asideDirs();
            expect(asideDirs()).toHaveLength(1);
            expect(snapshot(targetDir)).toEqual({
                'A.dll': 'new A',
                'B.dll': 'new B',
                'Microsoft.Dynamics.Nav.CodeAnalysis.dll': 'compiler',
                '.alcops-manifest.json': '{}',
                [`${ASIDE_DIR_NAME}/${aside}/A.dll`]: 'old A',
                [`${ASIDE_DIR_NAME}/${aside}/Stale.dll`]: 'old stale',
            });
        });

        it('creates no aside folder on a fresh install', () => {
            write(sourceDir, { 'A.dll': 'new A' });

            const result = stageAndReplaceFiles(sourceDir, targetDir);

            expect(result.success).toBe(true);
            expect(snapshot(targetDir)).toEqual({ 'A.dll': 'new A' });
            expect(fs.existsSync(path.join(targetDir, ASIDE_DIR_NAME))).toBe(false);
        });

        it('ignores stale entries that are not plain file names, the manifest or missing', () => {
            write(tempDir, { 'Outside.dll': 'outside' });
            write(targetDir, { 'A.dll': 'old A', '.alcops-manifest.json': '{}' });
            write(sourceDir, { 'A.dll': 'new A' });

            const result = stageAndReplaceFiles(sourceDir, targetDir, {
                staleFiles: ['../Outside.dll', '.alcops-manifest.json', 'Missing.dll', '..', ''],
            });

            expect(result.success).toBe(true);
            expect(fs.readFileSync(path.join(tempDir, 'Outside.dll'), 'utf-8')).toBe('outside');
            expect(fs.existsSync(path.join(targetDir, '.alcops-manifest.json'))).toBe(true);
            const [aside] = asideDirs();
            expect(fs.readdirSync(path.join(targetDir, ASIDE_DIR_NAME, aside))).toEqual(['A.dll']);
        });

        it('never moves a stale entry aside that is not a regular file', () => {
            fs.mkdirSync(path.join(targetDir, 'Owned'));
            write(path.join(targetDir, 'Owned'), { 'x.txt': 'AL' });
            write(sourceDir, { 'A.dll': 'new A' });

            const result = stageAndReplaceFiles(sourceDir, targetDir, { staleFiles: ['Owned'] });

            expect(result.success).toBe(true);
            expect(snapshot(targetDir)).toEqual({ 'A.dll': 'new A', 'Owned/x.txt': 'AL' });
        });

        it('fails and rolls back when a package file name is a folder in the target', () => {
            write(targetDir, { 'A.dll': 'old A' });
            fs.mkdirSync(path.join(targetDir, 'B.dll'));
            write(path.join(targetDir, 'B.dll'), { 'x.txt': 'AL' });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B' });
            const before = snapshot(targetDir);

            const result = stageAndReplaceFiles(sourceDir, targetDir);

            expect(result.success).toBe(false);
            expect(result.failedFiles).toEqual(['B.dll']);
            expect(result.reason).toContain('is not a regular file');
            expect(snapshot(targetDir)).toEqual(before);
            expect(asideDirs()).toEqual([]);
        });

        it('reports the error code of the failure', () => {
            write(targetDir, { 'A.dll': 'old A' });
            write(sourceDir, { 'A.dll': 'new A' });

            const result = stageAndReplaceFiles(sourceDir, targetDir, { fsOps: failingFsOps('renameSync', 'A.dll', 'EBUSY') });

            expect(result.errorCode).toBe('EBUSY');
        });

        it('uses a new aside folder when the timestamp folder already exists', () => {
            vi.spyOn(Date, 'now').mockReturnValue(1234);
            try {
                fs.mkdirSync(path.join(targetDir, ASIDE_DIR_NAME, '1234'), { recursive: true });
                write(targetDir, { 'A.dll': 'old A' });
                write(sourceDir, { 'A.dll': 'new A' });

                expect(stageAndReplaceFiles(sourceDir, targetDir).success).toBe(true);

                expect(fs.readFileSync(path.join(targetDir, ASIDE_DIR_NAME, '1234-1', 'A.dll'), 'utf-8')).toBe('old A');
            } finally {
                vi.restoreAllMocks();
            }
        });

        it('restores the exact old state when a copy fails halfway', () => {
            write(targetDir, { 'A.dll': 'old A', 'C.dll': 'old C', 'Stale.dll': 'old stale', '.alcops-manifest.json': '{}' });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B', 'C.dll': 'new C' });
            const before = snapshot(targetDir);

            const result = stageAndReplaceFiles(sourceDir, targetDir, {
                staleFiles: ['Stale.dll'],
                fsOps: failingFsOps('copyFileSync', 'C.dll'),
            });

            expect(result.success).toBe(false);
            expect(result.failedFiles).toEqual(['C.dll']);
            expect(result.reason).toContain('C.dll');
            // Newly added B.dll is gone, A.dll, C.dll and Stale.dll are back, and no aside folder is left
            expect(snapshot(targetDir)).toEqual(before);
            expect(asideDirs()).toEqual([]);
        });

        it('restores the old state when moving a file aside fails', () => {
            write(targetDir, { 'A.dll': 'old A', 'B.dll': 'old B' });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B', 'N.dll': 'new N' });
            const before = snapshot(targetDir);

            const result = stageAndReplaceFiles(sourceDir, targetDir, { fsOps: failingFsOps('renameSync', 'B.dll') });

            expect(result.success).toBe(false);
            expect(result.failedFiles).toEqual(['B.dll']);
            expect(snapshot(targetDir)).toEqual(before);
        });

        it('runs the commit step after all copies', () => {
            write(targetDir, { 'A.dll': 'old A' });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B' });
            let seen: Record<string, string> = {};

            const result = stageAndReplaceFiles(sourceDir, targetDir, {
                commit: () => { seen = snapshot(targetDir); },
            });

            expect(result.success).toBe(true);
            expect(seen['A.dll']).toBe('new A');
            expect(seen['B.dll']).toBe('new B');
        });

        it('restores the exact old state when the commit step (manifest write) throws', () => {
            write(targetDir, { 'A.dll': 'old A', 'Stale.dll': 'old stale', '.alcops-manifest.json': '{"alcopsVersion":"1.0.0"}' });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B' });
            const before = snapshot(targetDir);

            const result = stageAndReplaceFiles(sourceDir, targetDir, {
                staleFiles: ['Stale.dll'],
                commit: () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); },
            });

            expect(result).toEqual({
                success: false,
                replacedCount: 0,
                failedFiles: [],
                reason: 'ENOSPC: no space left on device',
                errorCode: 'ENOSPC',
            });
            expect(snapshot(targetDir)).toEqual(before);
            expect(asideDirs()).toEqual([]);
        });

        it('logs a failing rollback step and still runs the rest', () => {
            write(targetDir, { 'A.dll': 'old A', 'C.dll': 'old C' });
            write(sourceDir, { 'A.dll': 'new A', 'B.dll': 'new B', 'C.dll': 'new C' });
            const ops = failingFsOps('copyFileSync', 'C.dll');
            const fsOps: StagingFsOps = {
                ...ops,
                unlinkSync: (p) => {
                    if (path.basename(p) === 'A.dll') {
                        throw Object.assign(new Error('EPERM: injected'), { code: 'EPERM' });
                    }
                    ops.unlinkSync(p);
                },
            };

            const result = stageAndReplaceFiles(sourceDir, targetDir, { fsOps });

            expect(result.success).toBe(false);
            expect(mocks.log.error).toHaveBeenCalledWith('Rollback: failed to remove new file A.dll:', expect.any(Error));
            // B.dll (new) is still removed and C.dll restored. Renaming the old A.dll back replaces the new one.
            const files = snapshot(targetDir);
            expect(files['B.dll']).toBeUndefined();
            expect(files['C.dll']).toBe('old C');
            expect(files['A.dll']).toBe('old A');
        });

        it('succeeds without changes for an empty source folder', () => {
            write(targetDir, { 'A.dll': 'old A' });

            expect(stageAndReplaceFiles(sourceDir, targetDir, { staleFiles: ['A.dll'] }))
                .toEqual({ success: true, replacedCount: 0, failedFiles: [] });
            expect(snapshot(targetDir)).toEqual({ 'A.dll': 'old A' });
        });

        it('reports a missing source folder', () => {
            const result = stageAndReplaceFiles(path.join(tempDir, 'missing'), targetDir);

            expect(result.success).toBe(false);
            expect(result.reason).toMatch(/^Staging failed: /);
        });
    });

    describe('cleanupAsideFolders', () => {
        function makeFolder(relative: string): string {
            const folder = path.join(targetDir, relative);
            fs.mkdirSync(folder, { recursive: true });
            fs.writeFileSync(path.join(folder, 'A.dll'), 'old');
            return folder;
        }

        const NOW = 1_800_000_000_000;
        const old = String(NOW - ASIDE_MIN_AGE_MS);
        const recent = String(NOW - ASIDE_MIN_AGE_MS + 1);

        it('removes old aside folders, the legacy backups and the empty root', () => {
            makeFolder(`${ASIDE_DIR_NAME}/${old}`);
            makeFolder(`${ASIDE_DIR_NAME}/${old}-1`);
            makeFolder('.backup-123');
            write(targetDir, { 'A.dll': 'current' });

            cleanupAsideFolders(targetDir, { now: NOW });

            expect(snapshot(targetDir)).toEqual({ 'A.dll': 'current' });
            expect(fs.readdirSync(targetDir)).toEqual(['A.dll']);
        });

        it('keeps a recent aside folder that another window may still need for its rollback', () => {
            makeFolder(`${ASIDE_DIR_NAME}/${recent}`);
            makeFolder(`${ASIDE_DIR_NAME}/${old}`);
            makeFolder('.backup-999');

            cleanupAsideFolders(targetDir, { now: NOW });

            expect(asideDirs()).toEqual([recent]);
            expect(fs.existsSync(path.join(targetDir, '.backup-999'))).toBe(false);
        });

        it('removes an aside folder with a timestamp in the future (clock skew)', () => {
            makeFolder(`${ASIDE_DIR_NAME}/${NOW + 60 * 60 * 1000}`);

            cleanupAsideFolders(targetDir, { now: NOW });

            expect(asideDirs()).toEqual([]);
        });

        it('keeps an aside folder with a timestamp slightly in the future', () => {
            makeFolder(`${ASIDE_DIR_NAME}/${NOW + 1000}`);

            cleanupAsideFolders(targetDir, { now: NOW });

            expect(asideDirs()).toEqual([`${NOW + 1000}`]);
        });

        it('falls back to the mtime for a folder name without a timestamp', () => {
            makeFolder(`${ASIDE_DIR_NAME}/manual`);

            cleanupAsideFolders(targetDir, { now: Date.now() });
            expect(asideDirs()).toEqual(['manual']);

            cleanupAsideFolders(targetDir, { now: Date.now() + ASIDE_MIN_AGE_MS + 1000 });
            expect(asideDirs()).toEqual([]);
        });

        it('leaves a folder that cannot be removed for the next start', () => {
            makeFolder(`${ASIDE_DIR_NAME}/${old}`);
            makeFolder(`${ASIDE_DIR_NAME}/${old}-1`);

            cleanupAsideFolders(targetDir, { now: NOW, fsOps: failingFsOps('rmSync', old, 'EPERM') });

            expect(asideDirs()).toEqual([old]);
            expect(mocks.log.debug).toHaveBeenCalled();
        });

        it('does nothing and does not throw without aside folders or a target folder', () => {
            expect(() => cleanupAsideFolders(targetDir)).not.toThrow();
            expect(() => cleanupAsideFolders(path.join(tempDir, 'missing'))).not.toThrow();
        });
    });
});
