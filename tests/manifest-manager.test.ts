import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { getLegacyPendingUpdate, clearLegacyPendingUpdate, MANIFEST_FILE_NAME } from '../src/manifest-manager.js';

describe('legacy pending update', () => {
    let tempDir: string;
    let manifestPath: string;

    const base = {
        alcopsVersion: '1.0.0',
        alExtensionVersion: '18.0.0',
        downloadedAt: '2026-01-01T00:00:00.000Z',
        targetFramework: 'net8.0',
        files: ['ALCops.Common.dll'],
    };

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-manifest-test-'));
        manifestPath = path.join(tempDir, MANIFEST_FILE_NAME);
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function writeRaw(manifest: object): void {
        fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    }

    function readRaw(): Record<string, unknown> {
        return JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>;
    }

    it('returns the pending version only when the flag and the version are set', () => {
        writeRaw({ ...base, pendingUpdate: true, pendingVersion: '2.0.0' });
        expect(getLegacyPendingUpdate(tempDir)).toBe('2.0.0');

        writeRaw({ ...base, pendingUpdate: false });
        expect(getLegacyPendingUpdate(tempDir)).toBeNull();

        writeRaw(base);
        expect(getLegacyPendingUpdate(tempDir)).toBeNull();
    });

    it('returns null without a manifest', () => {
        expect(getLegacyPendingUpdate(tempDir)).toBeNull();
    });

    it('removes the pending fields and keeps the rest', () => {
        writeRaw({ ...base, pendingUpdate: true, pendingVersion: '2.0.0' });

        clearLegacyPendingUpdate(tempDir);

        expect(readRaw()).toEqual(base);
    });

    it('also removes a leftover pendingUpdate: false', () => {
        writeRaw({ ...base, pendingUpdate: false });

        clearLegacyPendingUpdate(tempDir);

        expect(readRaw()).toEqual(base);
    });

    it('does not write a manifest without pending fields, nor create one', () => {
        writeRaw(base);
        const before = fs.readFileSync(manifestPath, 'utf-8');
        fs.writeFileSync(manifestPath, before.replace(/\n/g, '\r\n'));
        const marker = fs.readFileSync(manifestPath, 'utf-8');

        clearLegacyPendingUpdate(tempDir);
        expect(fs.readFileSync(manifestPath, 'utf-8')).toBe(marker);

        fs.rmSync(manifestPath);
        clearLegacyPendingUpdate(tempDir);
        expect(fs.existsSync(manifestPath)).toBe(false);
    });
});
