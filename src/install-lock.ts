import * as fs from 'fs';
import * as path from 'path';
import { formatError } from './utils.js';
import { log } from './logger.js';

/**
 * Lock file in the analyzers folder, held while an install runs. Every VS Code window runs its
 * own extension host, and all of them install into the same AL extension folder, so the lock
 * has to work across processes: it is created exclusively (`wx`), which fails when it exists.
 */
export const INSTALL_LOCK_FILE_NAME = '.alcops-install.lock';

/** A lock older than this counts as stale (its holder crashed or hangs) and may be taken over. */
export const STALE_LOCK_AGE_MS = 10 * 60 * 1000;

/**
 * A lock file that cannot be parsed is normally left behind by a crash, but it can also be one
 * that another window has just created and not written yet. Only one older than this counts as stale.
 */
export const UNPARSEABLE_LOCK_GRACE_MS = 5 * 1000;

/** The content of the lock file. */
export interface InstallLockInfo {
    pid: number;
    /** When the lock was taken, in epoch milliseconds. */
    startedAt: number;
}

/** Only injectable so tests can control the time, the pid and which processes are alive. */
export interface InstallLockDeps {
    now?: () => number;
    pid?: number;
    isProcessAlive?: (pid: number) => boolean;
}

/** The result of {@link tryAcquireInstallLock}. `holder` is null when the lock file could not be parsed. */
export type AcquireResult =
    | { acquired: true; release: () => void }
    | { acquired: false; holder: InstallLockInfo | null };

/** The result of {@link withInstallLock}. */
export type WithLockResult<T> =
    | { acquired: true; result: T }
    | { acquired: false; holder: InstallLockInfo | null };

/** The lock info in a parsed lock file, or null when it is not valid. */
export function parseLockInfo(value: unknown): InstallLockInfo | null {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return null;
    }
    const raw = value as Record<string, unknown>;
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) {
        return null;
    }
    if (typeof raw.startedAt !== 'number' || !Number.isFinite(raw.startedAt)) {
        return null;
    }
    return { pid: raw.pid, startedAt: raw.startedAt };
}

/**
 * True when the lock may be taken over: its process no longer exists, or it was taken more than
 * {@link STALE_LOCK_AGE_MS} ago. The age is compared in both directions, so a `startedAt` far in
 * the future (clock skew) counts as stale too.
 */
export function isLockStale(info: InstallLockInfo, now: number, isProcessAlive: (pid: number) => boolean): boolean {
    return !isProcessAlive(info.pid) || Math.abs(now - info.startedAt) > STALE_LOCK_AGE_MS;
}

/**
 * True when a process with this pid exists. `EPERM` means it exists but belongs to someone else.
 * The current process is always alive. A pid can be reused by an unrelated process after its
 * holder exited; the age limit of {@link isLockStale} covers that case.
 */
export function isProcessAlive(pid: number): boolean {
    if (pid === process.pid) {
        return true;
    }
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

function errorCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Create the lock file exclusively. False when it already exists; other errors are thrown. */
function tryCreateLockFile(lockPath: string, info: InstallLockInfo): boolean {
    let fd: number;
    try {
        fd = fs.openSync(lockPath, 'wx');
    } catch (error) {
        if (errorCode(error) === 'EEXIST') {
            return false;
        }
        throw error;
    }
    try {
        fs.writeSync(fd, JSON.stringify(info));
    } catch (error) {
        // Clean up best effort; the write error is the one that matters
        try {
            fs.closeSync(fd);
        } catch (closeError) {
            log.debug(`Could not close the install lock file: ${formatError(closeError)}`);
        }
        try {
            removeLockFile(lockPath);
        } catch (removeError) {
            log.warn(`Could not remove the incomplete install lock file: ${formatError(removeError)}`);
        }
        throw error;
    }
    fs.closeSync(fd);
    return true;
}

/** Remove the lock file; a missing file is fine. */
function removeLockFile(lockPath: string): void {
    try {
        fs.unlinkSync(lockPath);
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
            throw error;
        }
    }
}

type LockFileState =
    | { state: 'missing' }
    | { state: 'invalid'; mtimeMs: number }
    | { state: 'valid'; info: InstallLockInfo };

/** Read the lock file. Read errors other than a missing file are thrown. */
function readLockFile(lockPath: string): LockFileState {
    let text: string;
    let mtimeMs: number;
    try {
        mtimeMs = fs.statSync(lockPath).mtimeMs;
        text = fs.readFileSync(lockPath, 'utf-8');
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            return { state: 'missing' };
        }
        throw error;
    }
    let info: InstallLockInfo | null = null;
    try {
        info = parseLockInfo(JSON.parse(text));
    } catch {
        // Not JSON: invalid
    }
    return info ? { state: 'valid', info } : { state: 'invalid', mtimeMs };
}

function sameLockInfo(a: InstallLockInfo, b: InstallLockInfo): boolean {
    return a.pid === b.pid && a.startedAt === b.startedAt;
}

/** True for an invalid lock file that is old enough to count as stale ({@link UNPARSEABLE_LOCK_GRACE_MS}). */
function isInvalidLockStale(mtimeMs: number, now: number): boolean {
    return Math.abs(now - mtimeMs) >= UNPARSEABLE_LOCK_GRACE_MS;
}

/**
 * Move the lock file judged stale (`seen`) out of the way with an atomic rename to a name unique
 * to this attempt, so of several windows taking over the same stale lock only one succeeds (the
 * others get `ENOENT`). The moved file is checked again: when it is not the stale lock that was
 * judged (another window replaced it with a fresh lock in between), it is put back.
 * @returns true when the stale lock was moved away and removed
 */
function takeOverStaleLock(lockPath: string, seen: LockFileState, info: InstallLockInfo, now: number): boolean {
    const asidePath = `${lockPath}.stale-${info.pid}-${info.startedAt}`;
    try {
        fs.renameSync(lockPath, asidePath);
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            // Another window moved it first, or its holder released it
            return false;
        }
        throw error;
    }

    const moved = readLockFile(asidePath);
    const isJudgedStaleLock = seen.state === 'valid'
        ? moved.state === 'valid' && sameLockInfo(moved.info, seen.info)
        : moved.state === 'invalid' && isInvalidLockStale(moved.mtimeMs, now);
    if (!isJudgedStaleLock) {
        restoreLockFile(asidePath, lockPath);
        return false;
    }

    try {
        fs.unlinkSync(asidePath);
    } catch (error) {
        log.warn(`Could not remove the stale install lock ${path.basename(asidePath)}: ${formatError(error)}`);
    }
    return true;
}

/**
 * Put back a lock file that was moved away by mistake. A hard link fails when a lock exists
 * already, so it never replaces another window's lock; without hard link support the file is
 * renamed back only while no lock exists.
 */
function restoreLockFile(asidePath: string, lockPath: string): void {
    try {
        try {
            fs.linkSync(asidePath, lockPath);
            fs.unlinkSync(asidePath);
        } catch (error) {
            if (errorCode(error) === 'EEXIST') {
                // Another window holds the lock now; the moved lock's holder no longer counts on it
                fs.unlinkSync(asidePath);
            } else if (!fs.existsSync(lockPath)) {
                fs.renameSync(asidePath, lockPath);
            } else {
                fs.unlinkSync(asidePath);
            }
        }
    } catch (error) {
        log.warn(`Could not restore the install lock of another window: ${formatError(error)}`);
    }
}

function describeHolder(info: InstallLockInfo): string {
    return `pid ${info.pid}, started ${new Date(info.startedAt).toISOString()}`;
}

/**
 * Take the install lock in `dir`, or report who holds it. A stale lock ({@link isLockStale}), or
 * an invalid lock file older than {@link UNPARSEABLE_LOCK_GRACE_MS}, is moved away with an atomic
 * rename and removed ({@link takeOverStaleLock}), and the lock is taken once more; when another
 * process wins that race, the lock is reported as held.
 * Other errors (e.g. `EACCES`, or `ENOENT` for a missing folder) are thrown.
 *
 * `release()` removes the lock file only while it still holds this lock's content, so a holder
 * whose lock was taken over as stale never removes the new holder's lock. It never throws and
 * may be called more than once.
 */
export function tryAcquireInstallLock(dir: string, deps: InstallLockDeps = {}): AcquireResult {
    const lockPath = path.join(dir, INSTALL_LOCK_FILE_NAME);
    const now = deps.now ?? Date.now;
    const alive = deps.isProcessAlive ?? isProcessAlive;
    const info: InstallLockInfo = { pid: deps.pid ?? process.pid, startedAt: now() };

    const acquired = (): AcquireResult => ({ acquired: true, release: () => releaseLock(lockPath, info) });

    if (tryCreateLockFile(lockPath, info)) {
        return acquired();
    }

    const existing = readLockFile(lockPath);
    // A lock with this process's own pid is a leftover (e.g. a release that could not remove the
    // file): installs within one process are already serialized by AutoUpdater.install()
    const ownLeftover = existing.state === 'valid' && existing.info.pid === info.pid;
    if (existing.state === 'valid' && !ownLeftover && !isLockStale(existing.info, now(), alive)) {
        return { acquired: false, holder: existing.info };
    }
    if (existing.state === 'invalid' && !isInvalidLockStale(existing.mtimeMs, now())) {
        // Possibly created by another window that has not written its content yet
        return { acquired: false, holder: null };
    }

    if (existing.state !== 'missing') {
        if (ownLeftover) {
            log.info('Taking over this window\'s own leftover install lock.');
        } else {
            log.info(existing.state === 'valid'
                ? `Taking over a stale install lock (${describeHolder(existing.info)}).`
                : 'Taking over an invalid install lock.');
        }
        // When this window loses the takeover, the create below fails and reports the lock as held
        takeOverStaleLock(lockPath, existing, info, now());
    }

    if (tryCreateLockFile(lockPath, info)) {
        return acquired();
    }
    // Another window took the lock first
    const winner = readLockFile(lockPath);
    return { acquired: false, holder: winner.state === 'valid' ? winner.info : null };
}

function releaseLock(lockPath: string, info: InstallLockInfo): void {
    try {
        const current = readLockFile(lockPath);
        if (current.state === 'missing') {
            return;
        }
        if (current.state === 'valid' && sameLockInfo(current.info, info)) {
            removeLockFile(lockPath);
        } else {
            log.warn('The install lock was taken over by another window; leaving it in place.');
        }
    } catch (error) {
        log.warn(`Failed to release the install lock: ${formatError(error)}`);
    }
}

/** Options of {@link cleanupStaleLockFiles}; only injectable for tests. */
export interface CleanupStaleLockDeps {
    now?: () => number;
}

/**
 * Best-effort removal of `.alcops-install.lock.stale-*` files that a takeover could not delete,
 * once their mtime is more than {@link STALE_LOCK_AGE_MS} away from now (in either direction).
 * Never throws; a missing folder is fine.
 */
export function cleanupStaleLockFiles(dir: string, deps: CleanupStaleLockDeps = {}): void {
    const now = (deps.now ?? Date.now)();
    const prefix = `${INSTALL_LOCK_FILE_NAME}.stale-`;
    let entries: string[];
    try {
        entries = fs.readdirSync(dir).filter(name => name.startsWith(prefix));
    } catch (error) {
        log.debug(`Could not list ${dir} for stale install lock files: ${formatError(error)}`);
        return;
    }
    for (const name of entries) {
        const filePath = path.join(dir, name);
        try {
            if (Math.abs(now - fs.statSync(filePath).mtimeMs) > STALE_LOCK_AGE_MS) {
                fs.unlinkSync(filePath);
                log.debug(`Removed the stale install lock file ${name}`);
            }
        } catch (error) {
            log.debug(`Could not remove the stale install lock file ${name}: ${formatError(error)}`);
        }
    }
}

/**
 * Run `fn` while holding the install lock in `dir`, and release it afterwards, also when `fn`
 * throws. Returns the holder without running `fn` when another process holds the lock.
 */
export async function withInstallLock<T>(dir: string, fn: () => Promise<T>, deps?: InstallLockDeps): Promise<WithLockResult<T>> {
    const lock = tryAcquireInstallLock(dir, deps);
    if (!lock.acquired) {
        return { acquired: false, holder: lock.holder };
    }
    try {
        return { acquired: true, result: await fn() };
    } finally {
        lock.release();
    }
}
