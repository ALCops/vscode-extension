import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    showInformationMessage: vi.fn(),
}));

vi.mock('vscode', () => ({
    window: { showInformationMessage: mocks.showInformationMessage },
}));

import { formatUpdateMessage, showUpdatePrompt, INSTALL_NOW, SKIP_VERSION } from '../src/update-prompt.js';

describe('formatUpdateMessage', () => {
    it('shows the current and the new version', () => {
        expect(formatUpdateMessage('ALCops', '1.0.0', '2.0.0')).toBe('ALCops update available: 1.0.0 → 2.0.0');
        expect(formatUpdateMessage('ALCops MCP server', '0.2.0', '0.3.0-alpha.1'))
            .toBe('ALCops MCP server update available: 0.2.0 → 0.3.0-alpha.1');
    });

    it('offers a first install when nothing is installed', () => {
        expect(formatUpdateMessage('ALCops', null, '2.0.0')).toBe('ALCops: Ready to install version 2.0.0');
        expect(formatUpdateMessage('ALCops MCP server', undefined, '0.2.0')).toBe('ALCops MCP server: Ready to install version 0.2.0');
    });
});

describe('showUpdatePrompt', () => {
    beforeEach(() => {
        mocks.showInformationMessage.mockReset();
    });

    it('offers "Install Now" and "Skip This Version"', async () => {
        mocks.showInformationMessage.mockResolvedValue(undefined);

        await showUpdatePrompt('message');

        expect(mocks.showInformationMessage).toHaveBeenCalledWith('message', 'Install Now', 'Skip This Version');
    });

    it('maps the buttons to the choice', async () => {
        mocks.showInformationMessage.mockResolvedValueOnce(INSTALL_NOW);
        expect(await showUpdatePrompt('m')).toBe('install');

        mocks.showInformationMessage.mockResolvedValueOnce(SKIP_VERSION);
        expect(await showUpdatePrompt('m')).toBe('skip');

        mocks.showInformationMessage.mockResolvedValueOnce(undefined);
        expect(await showUpdatePrompt('m')).toBeUndefined();
    });
});
