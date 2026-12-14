import * as path from 'node:path';
import * as os from 'node:os';
import { spawnSync } from 'node:child_process';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    /** Runs instead of the real unlinkSync when set (once). */
    unlinkOverride: undefined as ((filePath: string) => void) | undefined,
    /** Runs instead of the real renameSync when set (once). */
    renameOverride: undefined as ((oldPath: string, newPath: string) => void) | undefined,
}));

vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: mocks.log,
}));

// Real fs, except that a test can hook into unlinkSync and renameSync to simulate another window
vi.mock('fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('fs')>();
    return {
        ...actual,
        unlinkSync: (filePath: string) => {
            const override = mocks.unlinkOverride;
            mocks.unlinkOverride = undefined;
            if (override) {
                override(filePath);
            } else {
                actual.unlinkSync(filePath);
            }
        },
        renameSync: (oldPath: string, newPath: string) => {
            const override = mocks.renameOverride;
            mocks.renameOverride = undefined;
            if (override) {
                override(oldPath, newPath);
            } else {
                actual.renameSync(oldPath, newPath);
            }
        },
    };
});

import * as fs from 'fs';
import {
    INSTALL_LOCK_FILE_NAME, STALE_LOCK_AGE_MS, UNPARSEABLE_LOCK_GRACE_MS,
    cleanupStaleLockFiles, isLockStale, isProcessAlive, parseLockInfo, tryAcquireInstallLock, withInstallLock,
} from '../src/install-lock.js';

const OTHER_PID = 424242;
const NOW = 1_800_000_000_000;

describe('parseLockInfo', () => {
    it('accepts a pid and a start time', () => {
        expect(parseLockInfo({ pid: 12, startedAt: NOW, extra: true })).toEqual({ pid: 12, startedAt: NOW });
    });

    it.each([
        null, 'x', 12, [], {}, { pid: 12 }, { startedAt: NOW }, { pid: 0, startedAt: NOW }, { pid: -1, startedAt: NOW },
        { pid: 1.5, startedAt: NOW }, { pid: '12', startedAt: NOW }, { pid: 12, startedAt: '1' }, { pid: 12, startedAt: Infinity },
        { pid: 12, startedAt: NaN },
    ])('rejects %j', (value) => {
        expect(parseLockInfo(value)).toBeNull();
    });
});

describe('isLockStale', () => {
    const alive = (): boolean => true;
    const dead = (): boolean => false;

    it('is not stale for a live process within the age limit', () => {
        expect(isLockStale({ pid: OTHER_PID, startedAt: NOW - STALE_LOCK_AGE_MS }, NOW, alive)).toBe(false);
    });

    it('is stale when the process is gone', () => {
        expect(isLockStale({ pid: OTHER_PID, startedAt: NOW }, NOW, dead)).toBe(true);
    });

    it('is stale when older than the age limit, or far in the future', () => {
        expect(isLockStale({ pid: OTHER_PID, startedAt: NOW - STALE_LOCK_AGE_MS - 1 }, NOW, alive)).toBe(true);
        expect(isLockStale({ pid: OTHER_PID, startedAt: NOW + STALE_LOCK_AGE_MS + 1 }, NOW, alive)).toBe(true);
    });
});

describe('isProcessAlive', () => {
    it('is true for the current process', () => {
        expect(isProcessAlive(process.pid)).toBe(true);
    });

    it('is false for a process that has exited', () => {
        // Caveat: the OS may reuse the pid of an exited process for a new one, which would make this
        // flaky; that is very unlikely right after the exit. The lock's age limit covers reuse in practice.
        const child = spawnSync(process.execPath, ['-e', '']);
        expect(child.pid).toBeTypeOf('number');
        expect(isProcessAlive(child.pid)).toBe(false);
    });
});

describe('install lock', () => {
    let dir: string;
    let lockPath: string;

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.unlinkOverride = undefined;
        mocks.renameOverride = undefined;
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-lock-test-'));
        lockPath = path.join(dir, INSTALL_LOCK_FILE_NAME);
    });

    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
    });

    function readLock(): unknown {
        return JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    }

    function writeLock(content: unknown): void {
        fs.writeFileSync(lockPath, typeof content === 'string' ? content : JSON.stringify(content));
    }

    it('acquire writes the pid and the start time', () => {
        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234 });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toEqual({ pid: 1234, startedAt: NOW });
    });

    it('defaults to the current process and time', () => {
        const before = Date.now();
        const lock = tryAcquireInstallLock(dir);

        expect(lock.acquired).toBe(true);
        const info = readLock() as { pid: number; startedAt: number };
        expect(info.pid).toBe(process.pid);
        expect(info.startedAt).toBeGreaterThanOrEqual(before);
    });

    it('is not acquired while a live process holds it, and leaves its lock alone', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW - 1000 });

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, isProcessAlive: () => true });

        expect(lock).toEqual({ acquired: false, holder: { pid: OTHER_PID, startedAt: NOW - 1000 } });
        expect(readLock()).toEqual({ pid: OTHER_PID, startedAt: NOW - 1000 });
    });

    it('takes over a leftover lock of its own process, even when it is recent and the pid is alive', () => {
        // e.g. a release that could not remove the file; installs within one process are serialized by AutoUpdater
        writeLock({ pid: 1234, startedAt: NOW - 1000 });

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234, isProcessAlive: () => true });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toEqual({ pid: 1234, startedAt: NOW });
        expect(mocks.log.info).toHaveBeenCalledWith('Taking over this window\'s own leftover install lock.');
        expect(files()).toEqual([INSTALL_LOCK_FILE_NAME]);
    });

    it('takes over a lock older than the age limit', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW - STALE_LOCK_AGE_MS - 1 });

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234, isProcessAlive: () => true });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toEqual({ pid: 1234, startedAt: NOW });
        expect(mocks.log.info).toHaveBeenCalledWith(expect.stringContaining(`Taking over a stale install lock (pid ${OTHER_PID}, started`));
    });

    it('takes over a lock of a process that no longer exists', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW });

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234, isProcessAlive: (pid) => pid !== OTHER_PID });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toEqual({ pid: 1234, startedAt: NOW });
    });

    it('takes over an unparseable lock file once it is older than the grace period', () => {
        writeLock('not json');
        const mtime = fs.statSync(lockPath).mtimeMs;

        const lock = tryAcquireInstallLock(dir, { now: () => mtime + UNPARSEABLE_LOCK_GRACE_MS + 1, pid: 1234 });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toMatchObject({ pid: 1234 });
    });

    it('does not take over an unparseable lock file within the grace period (another window may still be writing it)', () => {
        writeLock('');
        const mtime = fs.statSync(lockPath).mtimeMs;

        const lock = tryAcquireInstallLock(dir, { now: () => mtime + 1, pid: 1234 });

        expect(lock).toEqual({ acquired: false, holder: null });
        expect(fs.readFileSync(lockPath, 'utf-8')).toBe('');
    });

    it('is not acquired when another window takes the stale lock first', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW });
        const winner = { pid: 5678, startedAt: NOW + 1 };
        // Another window removes the stale lock and takes it between our removal and our retry
        mocks.unlinkOverride = (filePath) => {
            fs.rmSync(filePath);
            writeLock(winner);
        };

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234, isProcessAlive: () => false });

        expect(lock).toEqual({ acquired: false, holder: winner });
        expect(readLock()).toEqual(winner);
    });

    /** The files in the lock folder, to check that no `.stale-*` file is left behind. */
    function files(): string[] {
        return fs.readdirSync(dir).sort();
    }

    it('loses the takeover when another window moved the stale lock first, and keeps its lock', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW });
        const winner = { pid: 5678, startedAt: NOW + 1 };
        // The other window renames the stale lock away and creates its own just before our rename
        mocks.renameOverride = (oldPath) => {
            fs.rmSync(oldPath);
            writeLock(winner);
            throw Object.assign(new Error('ENOENT: no such file or directory, rename'), { code: 'ENOENT' });
        };

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234, isProcessAlive: () => false });

        expect(lock).toEqual({ acquired: false, holder: winner });
        expect(readLock()).toEqual(winner);
        expect(files()).toEqual([INSTALL_LOCK_FILE_NAME]);
    });

    it('puts back a fresh lock that replaced the stale one before the takeover', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW });
        const winner = { pid: 5678, startedAt: NOW + 1 };
        const lock = tryAcquireInstallLock(dir, {
            now: () => NOW,
            pid: 1234,
            isProcessAlive: (pid) => {
                // Another window took the stale lock over right after we read it
                writeLock(winner);
                return pid === winner.pid;
            },
        });

        expect(lock).toEqual({ acquired: false, holder: winner });
        expect(readLock()).toEqual(winner);
        expect(files()).toEqual([INSTALL_LOCK_FILE_NAME]);
    });

    it('puts back a fresh unparseable lock that replaced the old unparseable one', () => {
        writeLock('');
        const old = new Date(Date.now() - 60_000);
        fs.utimesSync(lockPath, old, old);
        // Another window removed the old file and has just created its own, not written yet
        mocks.renameOverride = (oldPath, newPath) => {
            fs.rmSync(oldPath);
            writeLock('');
            fs.renameSync(oldPath, newPath);
        };

        const lock = tryAcquireInstallLock(dir, { pid: 1234 });

        expect(lock).toEqual({ acquired: false, holder: null });
        expect(fs.readFileSync(lockPath, 'utf-8')).toBe('');
        expect(files()).toEqual([INSTALL_LOCK_FILE_NAME]);
    });

    it('leaves no stale file behind after a takeover', () => {
        writeLock({ pid: OTHER_PID, startedAt: NOW });

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234, isProcessAlive: () => false });

        expect(lock.acquired).toBe(true);
        expect(files()).toEqual([INSTALL_LOCK_FILE_NAME]);
    });

    it('a leftover stale file does not block a later acquire', () => {
        fs.writeFileSync(`${lockPath}.stale-${OTHER_PID}-${NOW}`, JSON.stringify({ pid: OTHER_PID, startedAt: NOW }));

        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234 });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toEqual({ pid: 1234, startedAt: NOW });
    });

    it('acquires when the lock disappears between the attempt and the read', () => {
        // The holder released the lock right after our first attempt: the retry gets it
        writeLock({ pid: OTHER_PID, startedAt: NOW });
        const lock = tryAcquireInstallLock(dir, {
            now: () => NOW,
            pid: 1234,
            isProcessAlive: () => {
                fs.rmSync(lockPath, { force: true });
                return false;
            },
        });

        expect(lock.acquired).toBe(true);
        expect(readLock()).toEqual({ pid: 1234, startedAt: NOW });
    });

    it('throws when the folder does not exist', () => {
        expect(() => tryAcquireInstallLock(path.join(dir, 'missing'))).toThrow(/ENOENT/);
    });

    it('release removes the lock file and can be called again', () => {
        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234 });
        if (!lock.acquired) {
            throw new Error('expected the lock');
        }

        lock.release();
        expect(fs.existsSync(lockPath)).toBe(false);
        lock.release();
        expect(fs.existsSync(lockPath)).toBe(false);
        expect(mocks.log.warn).not.toHaveBeenCalled();
    });

    it('release does not remove a lock that another window has taken over', () => {
        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234 });
        if (!lock.acquired) {
            throw new Error('expected the lock');
        }
        writeLock({ pid: 5678, startedAt: NOW + STALE_LOCK_AGE_MS + 1 });

        lock.release();

        expect(readLock()).toEqual({ pid: 5678, startedAt: NOW + STALE_LOCK_AGE_MS + 1 });
    });

    it('release does not remove a lock of the same pid taken at another time', () => {
        const lock = tryAcquireInstallLock(dir, { now: () => NOW, pid: 1234 });
        if (!lock.acquired) {
            throw new Error('expected the lock');
        }
        writeLock({ pid: 1234, startedAt: NOW + 1 });

        lock.release();

        expect(fs.existsSync(lockPath)).toBe(true);
    });

    describe('cleanupStaleLockFiles', () => {
        function writeStale(name: string, ageMs: number): void {
            const filePath = path.join(dir, `${INSTALL_LOCK_FILE_NAME}.stale-${name}`);
            fs.writeFileSync(filePath, '{}');
            const time = new Date(Date.now() - ageMs);
            fs.utimesSync(filePath, time, time);
        }

        it('removes stale files older than the age limit and keeps recent ones and the lock', () => {
            writeStale('1-1', STALE_LOCK_AGE_MS + 60_000);
            writeStale('2-2', 60_000);
            writeLock({ pid: OTHER_PID, startedAt: 0 });
            fs.writeFileSync(path.join(dir, 'ALCops.dll'), 'x');

            cleanupStaleLockFiles(dir);

            expect(files()).toEqual([INSTALL_LOCK_FILE_NAME, `${INSTALL_LOCK_FILE_NAME}.stale-2-2`, 'ALCops.dll'].sort());
        });

        it('uses the injected time', () => {
            writeStale('1-1', 0);

            cleanupStaleLockFiles(dir, { now: () => Date.now() + STALE_LOCK_AGE_MS + 60_000 });

            expect(files()).toEqual([]);
        });

        it('does not throw for a missing folder', () => {
            expect(() => cleanupStaleLockFiles(path.join(dir, 'missing'))).not.toThrow();
        });
    });

    describe('withInstallLock', () => {
        it('runs the function with the lock held and releases it', async () => {
            const outcome = await withInstallLock(dir, () => {
                expect(readLock()).toMatchObject({ pid: process.pid });
                return Promise.resolve('done');
            });

            expect(outcome).toEqual({ acquired: true, result: 'done' });
            expect(fs.existsSync(lockPath)).toBe(false);
        });

        it('releases the lock when the function throws, and rethrows', async () => {
            await expect(withInstallLock(dir, () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');

            expect(fs.existsSync(lockPath)).toBe(false);
        });

        it('does not run the function while another process holds the lock', async () => {
            writeLock({ pid: OTHER_PID, startedAt: NOW });
            const fn = vi.fn(() => Promise.resolve('done'));

            const outcome = await withInstallLock(dir, fn, { now: () => NOW, isProcessAlive: () => true });

            expect(outcome).toEqual({ acquired: false, holder: { pid: OTHER_PID, startedAt: NOW } });
            expect(fn).not.toHaveBeenCalled();
            expect(fs.existsSync(lockPath)).toBe(true);
        });
    });
});
