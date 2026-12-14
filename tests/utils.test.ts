import { describe, it, expect, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    setStatusBarMessage: vi.fn(),
    logInfo: vi.fn(),
}));

vi.mock('vscode', () => ({
    window: { setStatusBarMessage: mocks.setStatusBarMessage },
}));

vi.mock('../src/logger.js', () => ({
    log: { info: mocks.logInfo, warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { showStatusMessage } from '../src/utils.js';

describe('showStatusMessage', () => {
    it('shows the message in the status bar for 5 seconds and logs it', () => {
        showStatusMessage('ALCops v2.0.0 installed successfully.');

        expect(mocks.setStatusBarMessage).toHaveBeenCalledWith('ALCops v2.0.0 installed successfully.', 5000);
        expect(mocks.logInfo).toHaveBeenCalledWith('ALCops v2.0.0 installed successfully.');
    });
});
