import * as vscode from 'vscode';
import { formatError } from './utils.js';
import { log } from './logger.js';

/** How available updates are handled. */
export type UpdateMode = 'auto' | 'notify' | 'manual';
/** Which NuGet release channel updates follow. */
export type UpdateChannel = 'stable' | 'beta' | 'alpha';

/** The resolved update settings. */
export interface UpdateSettings {
    mode: UpdateMode;
    channel: UpdateChannel;
    checkIntervalHours: number;
}

/** Section to pass to `affectsConfiguration` for the update settings. */
export const UPDATE_SETTINGS_SECTION = 'alcops.updates';

/** Keys of the update settings, relative to the `alcops` section. */
export const NEW_KEYS = {
    mode: 'updates.mode',
    channel: 'updates.channel',
    checkInterval: 'updates.checkInterval',
} as const;

/** Deprecated keys, relative to the `alcops` section. Removed in a later release. */
export const LEGACY_KEYS = ['automaticUpdates', 'updateNotification', 'versionChannel', 'checkUpdateInterval'] as const;
export type LegacyKey = typeof LEGACY_KEYS[number];
export type NewKey = typeof NEW_KEYS[keyof typeof NEW_KEYS];

/** Full setting ids of the deprecated keys, for `affectsConfiguration`. */
export const LEGACY_SETTING_IDS: readonly string[] = LEGACY_KEYS.map(key => `alcops.${key}`);

export const DEFAULT_UPDATE_SETTINGS: Readonly<UpdateSettings> = {
    mode: 'notify',
    channel: 'stable',
    checkIntervalHours: 24,
};

export const MIN_CHECK_INTERVAL_HOURS = 1;
export const MAX_CHECK_INTERVAL_HOURS = 720;

/** Largest delay `setTimeout` accepts (2^31 - 1 ms, about 24.8 days); larger values fire immediately. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

const HOUR_MS = 60 * 60 * 1000;

/** Raw values of the new keys as stored in one scope (unvalidated). */
export interface RawNewSettings {
    mode?: unknown;
    channel?: unknown;
    checkInterval?: unknown;
}

/** Raw values of the legacy keys as stored in one scope (unvalidated). */
export type RawLegacySettings = Partial<Record<LegacyKey, unknown>>;

const MODES: readonly UpdateMode[] = ['auto', 'notify', 'manual'];
const CHANNELS: readonly UpdateChannel[] = ['stable', 'beta', 'alpha'];

function toMode(value: unknown): UpdateMode | undefined {
    return MODES.find(mode => mode === value);
}

function toChannel(value: unknown): UpdateChannel | undefined {
    return CHANNELS.find(channel => channel === value);
}

/** A finite number clamped to the allowed interval range, or undefined for anything else. */
function toInterval(value: unknown): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return undefined;
    }
    return Math.min(MAX_CHECK_INTERVAL_HOURS, Math.max(MIN_CHECK_INTERVAL_HOURS, value));
}

/**
 * Map the legacy settings of one scope to the new ones. Only values that carry a
 * meaning are mapped: `automaticUpdates: true` (the old default) maps to nothing,
 * and unknown values are dropped.
 */
export function mapLegacyToNew(legacy: RawLegacySettings): Partial<UpdateSettings> {
    const result: Partial<UpdateSettings> = {};

    if (legacy.automaticUpdates === false) {
        result.mode = 'manual'; // Takes precedence over updateNotification
    } else {
        switch (legacy.updateNotification) {
            case 'auto-install':
                result.mode = 'auto';
                break;
            case 'notify-only':
                result.mode = 'notify';
                break;
            case 'manual':
                result.mode = 'manual';
                break;
        }
    }

    const channel = toChannel(legacy.versionChannel);
    if (channel) {
        result.channel = channel;
    }

    const interval = toInterval(legacy.checkUpdateInterval);
    if (interval !== undefined) {
        result.checkIntervalHours = interval;
    }

    return result;
}

/** The settings writes and removals a migration of one scope performs. */
export interface MigrationPlan {
    writes: Array<[NewKey, UpdateMode | UpdateChannel | number]>;
    removals: LegacyKey[];
    /**
     * Legacy keys kept because their value differs from a new key that was already set
     * (e.g. a per-profile legacy value next to the application-scoped new key). The new
     * value wins; the legacy key stays so its deprecation warning remains visible.
     */
    conflicts: LegacyKey[];
}

/** Which legacy keys feed which new key. */
const MIGRATION_GROUPS: ReadonlyArray<{
    newKey: NewKey;
    field: keyof RawNewSettings;
    mappedField: keyof UpdateSettings;
    legacyKeys: readonly LegacyKey[];
}> = [
    { newKey: NEW_KEYS.mode, field: 'mode', mappedField: 'mode', legacyKeys: ['automaticUpdates', 'updateNotification'] },
    { newKey: NEW_KEYS.channel, field: 'channel', mappedField: 'channel', legacyKeys: ['versionChannel'] },
    { newKey: NEW_KEYS.checkInterval, field: 'checkInterval', mappedField: 'checkIntervalHours', legacyKeys: ['checkUpdateInterval'] },
];

/**
 * Plan the migration of one scope. A new key is written only when it is not set yet,
 * so an explicit new value is never overwritten. A set legacy key is removed when it was
 * migrated in this run, when its mapped value equals the new value, or when it maps to
 * nothing (`automaticUpdates: true`, unknown values). A legacy key that conflicts with an
 * already-set new key is kept and reported as a conflict. The plan is idempotent: after
 * applying it, planning again gives no writes and no removals.
 */
export function planMigration(currentNew: RawNewSettings, currentLegacy: RawLegacySettings): MigrationPlan {
    const mapped = mapLegacyToNew(currentLegacy);
    const plan: MigrationPlan = { writes: [], removals: [], conflicts: [] };

    for (const group of MIGRATION_GROUPS) {
        const setKeys = group.legacyKeys.filter(key => currentLegacy[key] !== undefined);
        if (setKeys.length === 0) {
            continue;
        }

        const mappedValue = mapped[group.mappedField];
        const existing = currentNew[group.field];
        if (mappedValue === undefined || existing === mappedValue) {
            plan.removals.push(...setKeys); // Nothing to migrate, or already in place
        } else if (existing === undefined) {
            plan.writes.push([group.newKey, mappedValue]);
            plan.removals.push(...setKeys);
        } else {
            // Conflict: keep the keys that carry a value; `automaticUpdates: true` maps to nothing
            for (const key of setKeys) {
                if (key === 'automaticUpdates' && currentLegacy[key] === true) {
                    plan.removals.push(key);
                } else {
                    plan.conflicts.push(key);
                }
            }
        }
    }

    // Keep the removals in the declared key order
    plan.removals.sort((a, b) => LEGACY_KEYS.indexOf(a) - LEGACY_KEYS.indexOf(b));
    return plan;
}

/**
 * Resolve the effective settings: a valid new value, else the mapped legacy value,
 * else the default. Invalid enum values are ignored, the interval is clamped to 1-720 hours.
 */
export function resolveUpdateSettings(currentNew: RawNewSettings, currentLegacy: RawLegacySettings): UpdateSettings {
    const mapped = mapLegacyToNew(currentLegacy);
    return {
        mode: toMode(currentNew.mode) ?? mapped.mode ?? DEFAULT_UPDATE_SETTINGS.mode,
        channel: toChannel(currentNew.channel) ?? mapped.channel ?? DEFAULT_UPDATE_SETTINGS.channel,
        checkIntervalHours: toInterval(currentNew.checkInterval)
            ?? mapped.checkIntervalHours
            ?? DEFAULT_UPDATE_SETTINGS.checkIntervalHours,
    };
}

/**
 * Milliseconds until the next update check is due: 0 when it was never checked or is
 * overdue, else the remaining time. Never more than one interval (guards against a clock
 * that went back) and never more than {@link MAX_TIMEOUT_MS}, so `setTimeout` does not overflow.
 */
export function computeNextCheckDelay(lastCheck: number | undefined, intervalHours: number, now: number): number {
    const intervalMs = intervalHours * HOUR_MS;
    if (lastCheck === undefined) {
        return 0;
    }
    const remaining = lastCheck + intervalMs - now;
    return Math.min(MAX_TIMEOUT_MS, intervalMs, Math.max(0, remaining));
}

function readGlobal(config: vscode.WorkspaceConfiguration, key: string): unknown {
    return config.inspect<unknown>(key)?.globalValue;
}

function readGlobalNew(config: vscode.WorkspaceConfiguration): RawNewSettings {
    return {
        mode: readGlobal(config, NEW_KEYS.mode),
        channel: readGlobal(config, NEW_KEYS.channel),
        checkInterval: readGlobal(config, NEW_KEYS.checkInterval),
    };
}

function readGlobalLegacy(config: vscode.WorkspaceConfiguration): RawLegacySettings {
    const legacy: RawLegacySettings = {};
    for (const key of LEGACY_KEYS) {
        legacy[key] = readGlobal(config, key);
    }
    return legacy;
}

/**
 * The effective update settings. Only the user (Global) scope is read: the settings are
 * application-scoped because one install serves every window. Falls back to the legacy
 * Global values when the new keys are not set (e.g. when the migration could not write).
 */
export function getUpdateSettings(): UpdateSettings {
    const config = vscode.workspace.getConfiguration('alcops');
    return resolveUpdateSettings(readGlobalNew(config), readGlobalLegacy(config));
}

/**
 * Move the legacy update settings in the user (Global) scope to `alcops.updates.*`.
 * Workspace and folder values are never touched, so checked-in settings files stay as they are.
 * Legacy keys are only removed when every write succeeded. Never throws.
 */
export async function migrateLegacySettings(): Promise<void> {
    try {
        const config = vscode.workspace.getConfiguration('alcops');
        const plan = planMigration(readGlobalNew(config), readGlobalLegacy(config));
        for (const key of plan.conflicts) {
            log.info(`Ignoring deprecated setting alcops.${key}: it differs from the alcops.updates.* setting that is already set. Remove it from the user settings.`);
        }

        for (const [key, value] of plan.writes) {
            await config.update(key, value, vscode.ConfigurationTarget.Global);
            log.info(`Migrated update setting: alcops.${key} = ${JSON.stringify(value)}`);
        }
        for (const key of plan.removals) {
            await config.update(key, undefined, vscode.ConfigurationTarget.Global);
            log.info(`Removed deprecated setting alcops.${key} from the user settings.`);
        }
    } catch (error) {
        log.warn(`Failed to migrate the ALCops update settings: ${formatError(error)}`);
    }
}

/** Section to pass to `affectsConfiguration` for the MCP server settings. */
export const MCP_SETTINGS_SECTION = 'alcops.mcp';

/** The resolved MCP server settings (`alcops.mcp.*`). */
export interface McpSettings {
    /** Offer the ALCops MCP server to VS Code; false turns off the server, its install and notifications. */
    enabled: boolean;
    /** Executable to use instead of the managed install (skips the SDK check, install and updates). */
    serverPath: string | undefined;
    /** Folder with the AL development tools, passed as `--devtools-path`. */
    devToolsPath: string | undefined;
    /** Proxy Microsoft's `almcp` tools; false adds `--no-proxy`. */
    proxyAlmcp: boolean;
    /** Extra arguments appended after the ones ALCops sets. */
    additionalArgs: string[];
}

/** Raw values of the `alcops.mcp.*` keys (unvalidated). */
export interface RawMcpSettings {
    enabled?: unknown;
    serverPath?: unknown;
    devToolsPath?: unknown;
    proxyAlmcp?: unknown;
    additionalArgs?: unknown;
}

export const DEFAULT_MCP_SETTINGS: Readonly<McpSettings> = {
    enabled: true,
    serverPath: undefined,
    devToolsPath: undefined,
    proxyAlmcp: true,
    additionalArgs: [],
};

/** A trimmed, non-empty string, or undefined for anything else. */
function toOptionalPath(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
}

/**
 * Resolve the MCP server settings: values of the wrong type fall back to the default,
 * paths are trimmed (empty means not set), and `additionalArgs` keeps only non-empty strings.
 */
export function resolveMcpSettings(raw: RawMcpSettings): McpSettings {
    return {
        enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_MCP_SETTINGS.enabled,
        serverPath: toOptionalPath(raw.serverPath),
        devToolsPath: toOptionalPath(raw.devToolsPath),
        proxyAlmcp: typeof raw.proxyAlmcp === 'boolean' ? raw.proxyAlmcp : DEFAULT_MCP_SETTINGS.proxyAlmcp,
        additionalArgs: Array.isArray(raw.additionalArgs)
            ? raw.additionalArgs.filter((arg): arg is string => typeof arg === 'string' && arg.trim() !== '')
            : [...DEFAULT_MCP_SETTINGS.additionalArgs],
    };
}

/**
 * The effective MCP server settings (`alcops.mcp.*`). `serverPath`, `devToolsPath` and
 * `additionalArgs` are read from the user (Global) scope only: a workspace's
 * `.vscode/settings.json` must not choose the executable, the DLLs or the arguments.
 */
export function getMcpSettings(): McpSettings {
    const config = vscode.workspace.getConfiguration('alcops');
    return resolveMcpSettings({
        enabled: config.get<unknown>('mcp.enabled'),
        serverPath: readGlobal(config, 'mcp.serverPath'),
        devToolsPath: readGlobal(config, 'mcp.devToolsPath'),
        proxyAlmcp: config.get<unknown>('mcp.proxyAlmcp'),
        additionalArgs: readGlobal(config, 'mcp.additionalArgs'),
    });
}
