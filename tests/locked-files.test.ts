import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    checkDirectoryForLockedFiles: vi.fn(),
    promptUserForLockedFiles: vi.fn(),
    markAsPendingUpdate: vi.fn(),
    showTimedMessage: vi.fn(),
    launchNewVSCodeWindow: vi.fn(),
    executeCommand: vi.fn(),
}));

vi.mock('vscode', () => ({
    commands: { executeCommand: mocks.executeCommand },
}));

vi.mock('../src/file-lock-handler.js', () => ({
    checkDirectoryForLockedFiles: mocks.checkDirectoryForLockedFiles,
}));

vi.mock('../src/al-extension-handler.js', () => ({
    getALExtension: vi.fn(),
    promptUserForLockedFiles: mocks.promptUserForLockedFiles,
}));

vi.mock('../src/manifest-manager.js', () => ({
    readManifest: vi.fn(),
    writeManifest: vi.fn(),
    createManifest: vi.fn(),
    markAsPendingUpdate: mocks.markAsPendingUpdate,
    clearPendingUpdate: vi.fn(),
}));

vi.mock('../src/vscode-launcher.js', () => ({
    launchNewVSCodeWindow: mocks.launchNewVSCodeWindow,
}));

vi.mock('../src/utils.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../src/utils.js')>()),
    showTimedMessage: mocks.showTimedMessage,
}));

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { handleLockedFiles } from '../src/downloader.js';

describe('handleLockedFiles', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.checkDirectoryForLockedFiles.mockReturnValue({ isLocked: true, lockedFiles: ['ALCops.Common.dll'] });
    });

    it('proceeds without prompting when nothing is locked', async () => {
        mocks.checkDirectoryForLockedFiles.mockReturnValue({ isLocked: false, lockedFiles: [] });

        expect(await handleLockedFiles('/al/bin', '2.0.0', 'defer')).toBe('proceed');
        expect(mocks.promptUserForLockedFiles).not.toHaveBeenCalled();
    });

    it('defer policy: no modal, marks the pending update and shows a timed message', async () => {
        expect(await handleLockedFiles('/al/bin', '2.0.0', 'defer')).toBe('deferred');

        expect(mocks.promptUserForLockedFiles).not.toHaveBeenCalled();
        expect(mocks.markAsPendingUpdate).toHaveBeenCalledWith('/al/bin', '2.0.0');
        expect(mocks.showTimedMessage).toHaveBeenCalledWith('ALCops v2.0.0 will be installed on next VS Code startup.');
    });

    it('prompt policy (default): asks the user', async () => {
        mocks.promptUserForLockedFiles.mockResolvedValue('defer');

        expect(await handleLockedFiles('/al/bin', '2.0.0')).toBe('deferred');

        expect(mocks.promptUserForLockedFiles).toHaveBeenCalledWith('/al/bin', '2.0.0');
        expect(mocks.markAsPendingUpdate).toHaveBeenCalledWith('/al/bin', '2.0.0');
    });

    it('prompt policy: cancel leaves no pending update', async () => {
        mocks.promptUserForLockedFiles.mockResolvedValue('cancel');

        expect(await handleLockedFiles('/al/bin', '2.0.0', 'prompt')).toBe('cancelled');
        expect(mocks.markAsPendingUpdate).not.toHaveBeenCalled();
    });
});
