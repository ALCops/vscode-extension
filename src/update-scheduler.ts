import { computeNextCheckDelay, MAX_TIMEOUT_MS, type UpdateSettings } from './settings.js';
import { formatError } from './utils.js';
import { log } from './logger.js';

/** Minimum time between two periodic ticks, so a failing check (e.g. offline) cannot busy-loop. */
export const RETRY_FLOOR_MS = 60 * 60 * 1000;

/**
 * Added to a non-zero delay so the timer does not fire a few ms before the check is due,
 * which would make the interval gate skip the check and push it back by the retry floor.
 */
export const DUE_MARGIN_MS = 1000;

/** Upper bound of the random delay added to every timer, so windows do not check at the same moment. */
export const MAX_JITTER_MS = 5 * 60 * 1000;

interface Disposable {
    dispose(): void;
}

/** Everything the scheduler needs, injected so it can be tested without VS Code. */
export interface UpdateSchedulerDeps {
    getSettings(): UpdateSettings;
    /** Time of the last update check (shared by all windows through globalState). */
    getLastCheckTime(): number | undefined;
    /** True while an update prompt is open or an install is running; the tick is skipped then. */
    isBusy(): boolean;
    /** The periodic update check. Expected to gate itself on the check interval. */
    runCheck(): Promise<void>;
    /** Subscribe to changes of the update settings. */
    onSettingsChanged(listener: () => void): Disposable;
    now?(): number;
    /** Random number in [0, 1) for the jitter; defaults to `Math.random`. */
    random?(): number;
}

/**
 * Runs the update check periodically during a long session with a self-rescheduling
 * `setTimeout` that fires when the last check is one interval old. No timer runs in
 * `manual` mode. Settings changes reschedule the timer.
 */
export class UpdateScheduler implements Disposable {
    private timer: ReturnType<typeof setTimeout> | undefined;
    private settingsListener: Disposable | undefined;
    private tickRunning = false;
    private disposed = false;

    constructor(private readonly deps: UpdateSchedulerDeps) { }

    /**
     * Start the timer. Called after the startup checks, which already ran an update check,
     * so the first tick waits at least {@link RETRY_FLOOR_MS}.
     */
    start(): void {
        if (this.disposed || this.settingsListener) {
            return;
        }
        this.settingsListener = this.deps.onSettingsChanged(() => this.schedule(false));
        this.schedule(true);
    }

    /** Whether a timer is currently pending (for tests and diagnostics). */
    get isScheduled(): boolean {
        return this.timer !== undefined;
    }

    private schedule(applyRetryFloor: boolean): void {
        this.clearTimer();
        if (this.disposed) {
            return;
        }

        let settings: UpdateSettings;
        try {
            settings = this.deps.getSettings();
        } catch (error) {
            log.warn(`Periodic update check not scheduled: ${formatError(error)}`);
            return;
        }
        if (settings.mode === 'manual') {
            log.debug('Update mode is manual. No periodic update check scheduled.');
            return;
        }

        const now = this.deps.now?.() ?? Date.now();
        let delay = computeNextCheckDelay(this.deps.getLastCheckTime(), settings.checkIntervalHours, now);
        if (delay > 0) {
            delay += DUE_MARGIN_MS;
        }
        if (applyRetryFloor) {
            delay = Math.max(delay, RETRY_FLOOR_MS);
        }
        const random = this.deps.random?.() ?? Math.random();
        delay = Math.min(MAX_TIMEOUT_MS, delay + Math.floor(random * MAX_JITTER_MS));

        this.timer = setTimeout(() => void this.tick(), delay);
        log.debug(`Next periodic update check in ${Math.round(delay / 60000)} minutes.`);
    }

    private async tick(): Promise<void> {
        this.timer = undefined;
        if (this.tickRunning) {
            return; // The running tick reschedules when it finishes
        }

        this.tickRunning = true;
        try {
            if (this.deps.isBusy()) {
                log.debug('Skipping the periodic update check: an update prompt or install is in progress.');
            } else {
                await this.deps.runCheck();
            }
        } catch (error) {
            log.error(`Periodic update check failed: ${formatError(error)}`);
        } finally {
            this.tickRunning = false;
            this.schedule(true);
        }
    }

    private clearTimer(): void {
        if (this.timer !== undefined) {
            clearTimeout(this.timer);
            this.timer = undefined;
        }
    }

    dispose(): void {
        this.disposed = true;
        this.clearTimer();
        this.settingsListener?.dispose();
        this.settingsListener = undefined;
    }
}
