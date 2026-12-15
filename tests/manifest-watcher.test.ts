import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

interface FakeWatcher {
    fireCreate(): void;
    fireChange(): void;
    dispose: ReturnType<typeof vi.fn>;
    disposed: boolean;
}

const mocks = vi.hoisted(() => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    createFileSystemWatcher: vi.fn(),
    watchers: [] as FakeWatcher[],
}));

vi.mock('vscode', () => {
    class RelativePattern {
        constructor(public base: unknown, public pattern: string) { }
    }
    return {
        RelativePattern,
        Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
        workspace: { createFileSystemWatcher: mocks.createFileSystemWatcher },
        window: { setStatusBarMessage: vi.fn() },
    };
});

vi.mock('../src/logger.js', () => ({
    log: mocks.log,
}));

import { ManifestWatcher, isExternalInstall, snapshotOf, DEBOUNCE_MS, type ManifestSnapshot } from '../src/manifest-watcher.js';

/** A fake file system watcher whose listeners the test can trigger. */
function createFakeWatcher(): FakeWatcher & Record<string, unknown> {
    let createListeners: Array<() => void> = [];
    let changeListeners: Array<() => void> = [];
    const subscribe = (list: () => Array<() => void>, set: (l: Array<() => void>) => void) => (listener: () => void) => {
        set([...list(), listener]);
        return { dispose: () => set(list().filter(l => l !== listener)) };
    };
    const watcher = {
        disposed: false,
        onDidCreate: subscribe(() => createListeners, (l) => { createListeners = l; }),
        onDidChange: subscribe(() => changeListeners, (l) => { changeListeners = l; }),
        onDidDelete: vi.fn(),
        fireCreate: () => createListeners.forEach(l => l()),
        fireChange: () => changeListeners.forEach(l => l()),
        dispose: vi.fn(() => { watcher.disposed = true; }),
    };
    return watcher;
}

const V1: ManifestSnapshot = { alcopsVersion: '1.0.0', downloadedAt: '2026-01-01T00:00:00.000Z' };
const V2: ManifestSnapshot = { alcopsVersion: '2.0.0', downloadedAt: '2026-02-01T00:00:00.000Z' };

describe('snapshotOf', () => {
    it('keeps the version and the download time', () => {
        expect(snapshotOf({ ...V1, alExtensionVersion: '18.0.0', targetFramework: 'net8.0', files: ['A.dll'] })).toEqual(V1);
    });

    it('is null without a manifest', () => {
        expect(snapshotOf(null)).toBeNull();
    });

    it('is null for the legacy placeholder version', () => {
        expect(snapshotOf({ ...V1, alcopsVersion: 'unknown', alExtensionVersion: '18.0.0', targetFramework: 'net8.0', files: [] })).toBeNull();
    });
});

describe('isExternalInstall', () => {
    it('is true for a new version, a new download time, or a first manifest', () => {
        expect(isExternalInstall(V1, V2)).toBe(true);
        expect(isExternalInstall(V1, { ...V1, downloadedAt: 'later' })).toBe(true);
        expect(isExternalInstall(null, V1)).toBe(true);
    });

    it('is false for the same install or without a manifest', () => {
        expect(isExternalInstall(V1, { ...V1 })).toBe(false);
        expect(isExternalInstall(V1, null)).toBe(false);
        expect(isExternalInstall(null, null)).toBe(false);
    });
});

describe('ManifestWatcher', () => {
    let current: ManifestSnapshot | null;
    let installing: boolean;
    let notified: ManifestSnapshot[];
    let watcher: ManifestWatcher;

    function fake(): FakeWatcher {
        return mocks.watchers[mocks.watchers.length - 1];
    }

    function create(): ManifestWatcher {
        return new ManifestWatcher({
            analyzersDir: '/al/bin',
            readSnapshot: () => current,
            isInstalling: () => installing,
            onExternalInstall: (snapshot) => notified.push(snapshot),
        });
    }

    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        mocks.watchers = [];
        mocks.createFileSystemWatcher.mockImplementation(() => {
            const w = createFakeWatcher();
            mocks.watchers.push(w);
            return w;
        });
        current = V1;
        installing = false;
        notified = [];
        watcher = create();
    });

    afterEach(() => {
        watcher.dispose();
        vi.useRealTimers();
    });

    it('watches only the manifest in the analyzers folder, ignoring deletes', () => {
        expect(mocks.createFileSystemWatcher).toHaveBeenCalledTimes(1);
        const [pattern, ignoreCreate, ignoreChange, ignoreDelete] = mocks.createFileSystemWatcher.mock.calls[0] as [
            { base: { fsPath: string }; pattern: string }, boolean, boolean, boolean];
        expect(pattern.base.fsPath).toBe('/al/bin');
        expect(pattern.pattern).toBe('.alcops-manifest.json');
        expect([ignoreCreate, ignoreChange, ignoreDelete]).toEqual([false, false, true]);
    });

    it('reports one install for a create and a change within the debounce time', () => {
        current = V2;
        fake().fireCreate();
        vi.advanceTimersByTime(DEBOUNCE_MS / 2);
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS - 1);
        expect(notified).toEqual([]);

        vi.advanceTimersByTime(1);
        expect(notified).toEqual([V2]);

        // The same manifest again is not a new install
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([V2]);
    });

    it('does not report a rewrite of the same install', () => {
        current = { ...V1 };
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);

        expect(notified).toEqual([]);
    });

    it('does not report a write during the own install, and remembers it', () => {
        installing = true;
        current = V2;
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([]);

        installing = false;
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([]);
    });

    it('does not report the own install after markOwnInstall, but a later external one', () => {
        current = V2;
        watcher.markOwnInstall();
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([]);

        const v3 = { alcopsVersion: '3.0.0', downloadedAt: '2026-03-01T00:00:00.000Z' };
        current = v3;
        fake().fireCreate();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([v3]);
    });

    it('does not report a missing or invalid manifest, and reports the next valid one', () => {
        current = null;
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([]);

        current = V1;
        fake().fireCreate();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(notified).toEqual([V1]);
    });

    it('logs and keeps watching when reading the manifest throws', () => {
        const throwing = new ManifestWatcher({
            analyzersDir: '/al/bin',
            readSnapshot: () => {
                if (current === V2) {
                    throw new Error('boom');
                }
                return current;
            },
            isInstalling: () => false,
            onExternalInstall: (snapshot) => notified.push(snapshot),
        });
        current = V2;
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
        throwing.dispose();
    });

    it('stops after dispose', () => {
        current = V2;
        fake().fireChange();
        watcher.dispose();
        vi.advanceTimersByTime(DEBOUNCE_MS);
        fake().fireChange();
        vi.advanceTimersByTime(DEBOUNCE_MS);

        expect(notified).toEqual([]);
        expect(fake().dispose).toHaveBeenCalled();
    });

    it('stays inert when the watcher cannot be created', () => {
        mocks.createFileSystemWatcher.mockImplementationOnce(() => { throw new Error('no watcher'); });

        const inert = create();
        inert.markOwnInstall();
        inert.dispose();

        expect(mocks.log.warn).toHaveBeenCalledWith(expect.stringContaining('no watcher'));
    });
});
