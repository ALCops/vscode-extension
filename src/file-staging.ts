import * as fs from 'fs';
import * as path from 'path';
import { MANIFEST_FILE_NAME } from './manifest-manager.js';
import { formatError } from './utils.js';
import { log } from './logger.js';

/**
 * Folder inside the analyzers folder that holds the replaced files, one subfolder per install.
 * The AL Language server keeps old analyzer DLLs memory-mapped on Windows: they cannot be
 * overwritten or deleted, but they can be renamed within the same volume.
 */
export const ASIDE_DIR_NAME = '.alcops-old';

/** Prefix of the backup folders written by earlier versions of the extension. */
const LEGACY_BACKUP_PREFIX = '.backup-';

/**
 * Aside folders younger than this are left alone by the cleanup: another VS Code window may
 * have just created one and still need it to roll back its install.
 */
export const ASIDE_MIN_AGE_MS = 15 * 60 * 1000;

/**
 * Result of staging and replacing files
 */
export interface StagingResult {
    success: boolean;
    replacedCount: number;
    failedFiles: string[];
    reason?: string;
    /** The `code` of the error that made staging fail (e.g. `EBUSY`), if it had one. */
    errorCode?: string;
}

/**
 * The file system calls that change the analyzers folder. Only injectable so tests can make one fail.
 */
export interface StagingFsOps {
    renameSync(oldPath: string, newPath: string): void;
    copyFileSync(src: string, dest: string): void;
    unlinkSync(filePath: string): void;
    rmSync(target: string, options: fs.RmOptions): void;
}

const defaultFsOps: StagingFsOps = {
    renameSync: (oldPath, newPath) => fs.renameSync(oldPath, newPath),
    copyFileSync: (src, dest) => fs.copyFileSync(src, dest),
    unlinkSync: (filePath) => fs.unlinkSync(filePath),
    rmSync: (target, options) => fs.rmSync(target, options),
};

export interface StagingOptions {
    /** Files of the previous install that the new package no longer contains; they are moved aside too. */
    staleFiles?: string[];
    /**
     * Runs after all files are in place, e.g. to write the manifest. If it throws, the files are
     * rolled back and staging fails with that error.
     */
    commit?: () => void;
    fsOps?: StagingFsOps;
}

/** Only plain file names directly in the target folder; never the manifest. */
function isPlainFileName(name: string): boolean {
    return name.length > 0
        && name !== '.'
        && name !== '..'
        && path.basename(name) === name
        && name !== MANIFEST_FILE_NAME;
}

/** True for an existing regular file (not a directory or a link). */
function isRegularFile(filePath: string): boolean {
    return fs.lstatSync(filePath, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** A new, unused aside folder: `<targetDir>/.alcops-old/<timestamp>[-n]`. */
function createAsideDir(targetDir: string): string {
    const base = path.join(targetDir, ASIDE_DIR_NAME, String(Date.now()));
    let candidate = base;
    for (let suffix = 1; fs.existsSync(candidate); suffix++) {
        candidate = `${base}-${suffix}`;
    }
    fs.mkdirSync(candidate, { recursive: true });
    return candidate;
}

/**
 * Replace the files in `targetDir` with the files from `sourceDir`.
 *
 * An existing target file is renamed into `<targetDir>/.alcops-old/<timestamp>/` before the new
 * file is copied in. That works even while the AL Language server has the old DLL loaded
 * (a mapped file can be renamed, not overwritten). Stale files are moved aside as well.
 *
 * On any failure, including a throwing `commit` callback, the folder is rolled back to its exact
 * previous state: every new file is deleted and every moved file is renamed back. A failed rollback step is logged and the rest
 * still runs.
 */
export function stageAndReplaceFiles(
    sourceDir: string,
    targetDir: string,
    opts: StagingOptions = {}
): StagingResult {
    const fsOps = opts.fsOps ?? defaultFsOps;

    let sourceFiles: string[];
    try {
        sourceFiles = fs.readdirSync(sourceDir).filter(file => fs.statSync(path.join(sourceDir, file)).isFile());
    } catch (error) {
        return { success: false, replacedCount: 0, failedFiles: [], reason: `Staging failed: ${formatError(error)}` };
    }

    const skipped = sourceFiles.filter(file => !isPlainFileName(file));
    if (skipped.length > 0) {
        log.warn(`Not deploying unexpected package file(s): ${skipped.join(', ')}`);
        sourceFiles = sourceFiles.filter(isPlainFileName);
    }

    if (sourceFiles.length === 0) {
        try {
            opts.commit?.();
        } catch (error) {
            return { success: false, replacedCount: 0, failedFiles: [], reason: formatError(error) };
        }
        return { success: true, replacedCount: 0, failedFiles: [] };
    }

    const staleFiles = [...new Set(opts.staleFiles ?? [])]
        .filter(isPlainFileName)
        .filter(file => !sourceFiles.includes(file));

    // Journal of every change, so a failure can restore the exact previous state
    const movedAside: string[] = [];
    const written: string[] = [];
    let asideDir: string | undefined;
    const moveAside = (file: string): void => {
        asideDir ??= createAsideDir(targetDir);
        fsOps.renameSync(path.join(targetDir, file), path.join(asideDir, file));
        movedAside.push(file);
    };

    let currentFile: string | undefined;
    try {
        for (const file of staleFiles) {
            currentFile = file;
            // Only regular files: never move an AL-owned folder aside
            if (isRegularFile(path.join(targetDir, file))) {
                moveAside(file);
            }
        }

        for (const file of sourceFiles) {
            currentFile = file;
            const targetFile = path.join(targetDir, file);
            const targetStat = fs.lstatSync(targetFile, { throwIfNoEntry: false });
            if (targetStat && !targetStat.isFile()) {
                // Never move an AL-owned folder or link aside
                throw new Error(`${file} exists in the analyzers folder but is not a regular file`);
            }
            if (targetStat) {
                moveAside(file);
            }
            // Recorded before the copy, so a partly written file is removed on rollback too
            written.push(file);
            fsOps.copyFileSync(path.join(sourceDir, file), targetFile);
        }

        currentFile = undefined;
        opts.commit?.();
    } catch (error) {
        const errorCode = (error as NodeJS.ErrnoException | undefined)?.code;
        if (currentFile === undefined) {
            log.error('Failed to complete the installation after copying the files:', error);
        } else {
            log.error(`Failed to replace file ${currentFile}:`, error);
        }
        log.warn('Rolling back the analyzer files...');
        rollback(targetDir, asideDir, written, movedAside, fsOps);
        return currentFile === undefined
            ? { success: false, replacedCount: 0, failedFiles: [], reason: formatError(error), errorCode }
            : {
                success: false,
                replacedCount: 0,
                failedFiles: [currentFile],
                reason: `Failed to replace ${currentFile}: ${formatError(error)}`,
                errorCode,
            };
    }

    return { success: true, replacedCount: sourceFiles.length, failedFiles: [] };
}

/**
 * Undo a partial replacement: delete the new files, rename the moved files back,
 * then remove the aside folder if it is empty. Each step is logged on failure and the rest still runs.
 */
function rollback(
    targetDir: string,
    asideDir: string | undefined,
    written: string[],
    movedAside: string[],
    fsOps: StagingFsOps
): void {
    for (const file of [...written].reverse()) {
        try {
            fsOps.unlinkSync(path.join(targetDir, file));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                log.error(`Rollback: failed to remove new file ${file}:`, error);
            }
        }
    }

    if (asideDir) {
        for (const file of [...movedAside].reverse()) {
            try {
                fsOps.renameSync(path.join(asideDir, file), path.join(targetDir, file));
            } catch (error) {
                log.error(`Rollback: failed to restore ${file}:`, error);
            }
        }

        try {
            if (fs.readdirSync(asideDir).length === 0) {
                fsOps.rmSync(asideDir, { recursive: true, force: true });
            }
        } catch (error) {
            log.error(`Rollback: failed to remove ${asideDir}:`, error);
        }
    }
}

export interface CleanupOptions {
    fsOps?: StagingFsOps;
    /** Current time in ms; injectable for tests. */
    now?: number;
}

/**
 * Creation time of an aside folder: the leading `<timestamp>` of its name, else its mtime.
 */
function asideFolderTime(folder: string): number {
    const match = /^(\d+)/.exec(path.basename(folder));
    return match ? Number(match[1]) : fs.statSync(folder).mtimeMs;
}

/**
 * Best-effort removal of the files moved aside by earlier installs (`.alcops-old/*`) and of the
 * legacy `.backup-*` folders. Aside folders younger than {@link ASIDE_MIN_AGE_MS} (possibly still
 * needed by an install in another window) and folders that are still locked are left for a
 * later start. Never throws.
 */
export function cleanupAsideFolders(targetDir: string, opts: CleanupOptions = {}): void {
    const fsOps = opts.fsOps ?? defaultFsOps;
    const now = opts.now ?? Date.now();
    const tryRemove = (folder: string): boolean => {
        try {
            fsOps.rmSync(folder, { recursive: true, force: true });
            return true;
        } catch (error) {
            log.debug(`Could not remove ${folder} yet (probably still in use), retrying on the next start: ${formatError(error)}`);
            return false;
        }
    };

    try {
        for (const entry of fs.readdirSync(targetDir)) {
            if (entry.startsWith(LEGACY_BACKUP_PREFIX) && tryRemove(path.join(targetDir, entry))) {
                log.info(`Removed old backup folder ${entry}`);
            }
        }

        const asideRoot = path.join(targetDir, ASIDE_DIR_NAME);
        if (!fs.existsSync(asideRoot)) {
            return;
        }
        for (const entry of fs.readdirSync(asideRoot)) {
            const folder = path.join(asideRoot, entry);
            let created: number;
            try {
                created = asideFolderTime(folder);
            } catch (error) {
                log.debug(`Could not read ${ASIDE_DIR_NAME}/${entry}: ${formatError(error)}`);
                continue;
            }
            // Recent means within the threshold in either direction: an mtime can be slightly ahead
            // of `now`, while a timestamp far in the future (clock skew) counts as old enough
            const age = now - created;
            if (Math.abs(age) < ASIDE_MIN_AGE_MS) {
                log.debug(`Keeping recent ${ASIDE_DIR_NAME}/${entry} until a later start.`);
                continue;
            }
            if (tryRemove(folder)) {
                log.info(`Removed replaced analyzer files ${ASIDE_DIR_NAME}/${entry}`);
            }
        }
        if (fs.readdirSync(asideRoot).length === 0) {
            tryRemove(asideRoot);
        }
    } catch (error) {
        log.warn(`Failed to clean up old analyzer files: ${formatError(error)}`);
    }
}
