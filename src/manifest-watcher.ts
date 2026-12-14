import * as vscode from 'vscode';
import { MANIFEST_FILE_NAME, LEGACY_UNKNOWN_VERSION, type ALCopsManifest } from './manifest-manager.js';
import { formatError } from './utils.js';
import { log } from './logger.js';

/** How long to wait after the last manifest event before reading it; one write can raise several events. */
export const DEBOUNCE_MS = 500;

/** The manifest fields that identify one install. */
export interface ManifestSnapshot {
    alcopsVersion: string;
    downloadedAt: string;
}

/**
 * The snapshot of a manifest, or null without (a valid) one. A legacy manifest with the
 * placeholder version `'unknown'` has no usable version and counts as none.
 */
export function snapshotOf(manifest: ALCopsManifest | null): ManifestSnapshot | null {
    if (!manifest || manifest.alcopsVersion === LEGACY_UNKNOWN_VERSION) {
        return null;
    }
    return { alcopsVersion: manifest.alcopsVersion, downloadedAt: manifest.downloadedAt };
}

/**
 * True when the manifest now describes another install than the last one seen. A rewrite with
 * the same version and `downloadedAt` (e.g. removing the legacy pending fields) is not an
 * install, and neither is a deleted or invalid manifest.
 */
export function isExternalInstall(previous: ManifestSnapshot | null, current: ManifestSnapshot | null): boolean {
    return current !== null && (
        previous === null
        || previous.alcopsVersion !== current.alcopsVersion
        || previous.downloadedAt !== current.downloadedAt);
}

/** Dependencies of {@link ManifestWatcher}. */
export interface ManifestWatcherOptions {
    /** The analyzers folder that holds the manifest. */
    analyzersDir: string;
    /** Read the current manifest; null when it is missing or invalid. */
    readSnapshot: () => ManifestSnapshot | null;
    /** True while this window's own install runs; its manifest write is not reported. */
    isInstalling: () => boolean;
    /** Called once per install that another process (another VS Code window) wrote. */
    onExternalInstall: (snapshot: ManifestSnapshot) => void;
    debounceMs?: number;
}

/**
 * Watches `.alcops-manifest.json` in the analyzers folder for installs written by another VS Code
 * window, so this window can refresh its status bar and offer a reload. The folder is outside the
 * workspace; a file system watcher with a `RelativePattern` on an absolute folder covers that.
 * Never throws: when the watcher cannot be created, it logs a warning and does nothing.
 */
export class ManifestWatcher implements vscode.Disposable {
    private readonly debounceMs: number;
    private lastSeen: ManifestSnapshot | null = null;
    private timer: ReturnType<typeof setTimeout> | undefined;
    private disposables: vscode.Disposable[] = [];
    private disposed = false;

    constructor(private readonly options: ManifestWatcherOptions) {
        this.debounceMs = options.debounceMs ?? DEBOUNCE_MS;
        try {
            this.lastSeen = options.readSnapshot();
            const watcher = vscode.workspace.createFileSystemWatcher(
                new vscode.RelativePattern(vscode.Uri.file(options.analyzersDir), MANIFEST_FILE_NAME),
                false, false, true);
            this.disposables.push(watcher);
            // A temp file renamed over the manifest can surface as a create or a change event
            this.disposables.push(watcher.onDidCreate(() => this.schedule()));
            this.disposables.push(watcher.onDidChange(() => this.schedule()));
        } catch (error) {
            log.warn(`Could not watch the ALCops manifest for installs from other windows: ${formatError(error)}`);
            this.dispose();
        }
    }

    /**
     * Remember the manifest this window just wrote, so its own install is not reported as one
     * from another window. Call after a successful install, before firing the install event.
     */
    markOwnInstall(): void {
        this.lastSeen = this.options.readSnapshot();
    }

    private schedule(): void {
        if (this.disposed) {
            return;
        }
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.check();
        }, this.debounceMs);
    }

    private check(): void {
        if (this.disposed) {
            return;
        }
        try {
            const current = this.options.readSnapshot();
            if (this.options.isInstalling()) {
                // This window's own install; it reports itself
                this.lastSeen = current;
                return;
            }
            const external = isExternalInstall(this.lastSeen, current);
            this.lastSeen = current;
            if (external && current) {
                this.options.onExternalInstall(current);
            }
        } catch (error) {
            log.warn(`Failed to handle a change of the ALCops manifest: ${formatError(error)}`);
        }
    }

    dispose(): void {
        this.disposed = true;
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables = [];
    }
}
