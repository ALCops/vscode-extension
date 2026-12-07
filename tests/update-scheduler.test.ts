import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// settings.ts and utils.ts import vscode; the scheduler itself does not use it
vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { UpdateScheduler, RETRY_FLOOR_MS, DUE_MARGIN_MS, MAX_JITTER_MS } from '../src/update-scheduler.js';
import { MAX_TIMEOUT_MS, type UpdateSettings } from '../src/settings.js';

const HOUR = 60 * 60 * 1000;

describe('UpdateScheduler', () => {
    let settings: UpdateSettings;
    let lastCheck: number | undefined;
    let busy: boolean;
    let runCheck: ReturnType<typeof vi.fn<() => Promise<void>>>;
    let settingsListener: (() => void) | undefined;
    let listenerDisposed: boolean;
    let scheduler: UpdateScheduler;
    let random: number;

    beforeEach(() => {
        vi.useFakeTimers();
        settings = { mode: 'notify', channel: 'stable', checkIntervalHours: 24 };
        lastCheck = Date.now();
        busy = false;
        listenerDisposed = false;
        random = 0;
        settingsListener = undefined;
        // A successful check records the check time, like AutoUpdater.performUpdateCheck
        runCheck = vi.fn(() => {
            lastCheck = Date.now();
            return Promise.resolve();
        });
        scheduler = new UpdateScheduler({
            getSettings: () => settings,
            getLastCheckTime: () => lastCheck,
            isBusy: () => busy,
            runCheck,
            onSettingsChanged: (listener) => {
                settingsListener = listener;
                return { dispose: () => { listenerDisposed = true; } };
            },
            random: () => random,
        });
    });

    afterEach(() => {
        scheduler.dispose();
        vi.useRealTimers();
    });

    it('fires when the last check is one interval old', async () => {
        lastCheck = Date.now() - 20 * HOUR;
        scheduler.start();

        // Fires just after the check is due (margin), not a few ms before it
        await vi.advanceTimersByTimeAsync(4 * HOUR);
        expect(runCheck).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(DUE_MARGIN_MS);
        expect(runCheck).toHaveBeenCalledTimes(1);

        // Reschedules one interval later
        await vi.advanceTimersByTimeAsync(24 * HOUR + DUE_MARGIN_MS);
        expect(runCheck).toHaveBeenCalledTimes(2);
    });

    it('adds a random jitter of up to five minutes', async () => {
        lastCheck = Date.now() - 20 * HOUR;
        random = 0.5;
        scheduler.start();

        await vi.advanceTimersByTimeAsync(4 * HOUR + DUE_MARGIN_MS + MAX_JITTER_MS / 2 - 1);
        expect(runCheck).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(runCheck).toHaveBeenCalledTimes(1);
        expect(MAX_JITTER_MS).toBe(5 * 60 * 1000);
    });

    it('waits at least the retry floor after start, because the startup already checked', async () => {
        lastCheck = undefined;
        scheduler.start();

        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS - 1);
        expect(runCheck).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(runCheck).toHaveBeenCalledTimes(1);
    });

    it('does not schedule in manual mode', async () => {
        settings.mode = 'manual';
        scheduler.start();

        expect(scheduler.isScheduled).toBe(false);
        await vi.advanceTimersByTimeAsync(800 * HOUR);
        expect(runCheck).not.toHaveBeenCalled();
    });

    it('reschedules on a settings change', async () => {
        scheduler.start();
        expect(scheduler.isScheduled).toBe(true);

        settings.mode = 'manual';
        settingsListener?.();
        expect(scheduler.isScheduled).toBe(false);

        settings.mode = 'auto';
        settings.checkIntervalHours = 1;
        lastCheck = Date.now() - 3 * HOUR;
        settingsListener?.();
        expect(scheduler.isScheduled).toBe(true);

        // Overdue after the change: runs right away (no retry floor for a settings change)
        await vi.advanceTimersByTimeAsync(0);
        expect(runCheck).toHaveBeenCalledTimes(1);
    });

    it('skips the check while busy and tries again later', async () => {
        lastCheck = Date.now() - 24 * HOUR;
        busy = true;
        scheduler.start();

        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS);
        expect(runCheck).not.toHaveBeenCalled();
        expect(scheduler.isScheduled).toBe(true);

        busy = false;
        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS);
        expect(runCheck).toHaveBeenCalledTimes(1);
    });

    it('applies the retry floor when a check fails, so it does not busy-loop', async () => {
        lastCheck = Date.now() - 48 * HOUR;
        runCheck.mockImplementation(() => Promise.reject(new Error('offline')));
        scheduler.start();

        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS);
        expect(runCheck).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS - 1);
        expect(runCheck).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        expect(runCheck).toHaveBeenCalledTimes(2);
    });

    it('caps the delay at the setTimeout maximum', async () => {
        settings.checkIntervalHours = 720;
        lastCheck = Date.now();
        scheduler.start();

        await vi.advanceTimersByTimeAsync(MAX_TIMEOUT_MS - 1);
        expect(runCheck).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(runCheck).toHaveBeenCalledTimes(1);
    });

    it('does not start a second tick while one is still running', async () => {
        lastCheck = Date.now() - 48 * HOUR;
        let finish: () => void = () => { /* replaced below */ };
        runCheck.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
        scheduler.start();

        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS);
        expect(runCheck).toHaveBeenCalledTimes(1);

        // A settings change during the running tick schedules an immediate tick, which is skipped
        settingsListener?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(runCheck).toHaveBeenCalledTimes(1);

        finish();
        await vi.advanceTimersByTimeAsync(RETRY_FLOOR_MS);
        expect(runCheck).toHaveBeenCalledTimes(2);
    });

    it('dispose clears the timer and the settings listener', async () => {
        scheduler.start();
        scheduler.dispose();

        expect(scheduler.isScheduled).toBe(false);
        expect(listenerDisposed).toBe(true);
        await vi.advanceTimersByTimeAsync(800 * HOUR);
        expect(runCheck).not.toHaveBeenCalled();

        // Starting again after dispose does nothing
        scheduler.start();
        expect(scheduler.isScheduled).toBe(false);
    });
});
