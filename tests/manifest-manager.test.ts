import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('vscode', () => ({}));

vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { getLegacyPendingUpdate, clearLegacyPendingUpdate, verifyAnalyzerInstallation, createManifest, writeManifest, readManifest, MANIFEST_FILE_NAME } from '../src/manifest-manager.js';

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

describe('manifest files', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-manifest-files-test-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('createManifest lists only regular files', () => {
        fs.writeFileSync(path.join(tempDir, 'A.dll'), 'a');
        fs.mkdirSync(path.join(tempDir, 'sub'));

        expect(createManifest('2.0.0', '18.0.0', 'net8.0', tempDir).files).toEqual(['A.dll']);
    });

    it('verifyAnalyzerInstallation reports files listed in the manifest that are missing', () => {
        fs.writeFileSync(path.join(tempDir, 'A.dll'), 'a');
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify({ alcopsVersion: '1.0.0', files: ['A.dll', 'B.dll'] }));

        expect(verifyAnalyzerInstallation(tempDir)).toEqual({ isValid: false, missingFiles: ['B.dll'], reason: 'Missing 1 file(s)' });

        fs.writeFileSync(path.join(tempDir, 'B.dll'), 'b');
        expect(verifyAnalyzerInstallation(tempDir)).toEqual({ isValid: true, missingFiles: [] });
    });

    it('verifyAnalyzerInstallation is invalid without a manifest', () => {
        expect(verifyAnalyzerInstallation(tempDir)).toMatchObject({ isValid: false, missingFiles: [] });
    });
});

describe('writeManifest', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-manifest-write-test-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    const manifest = { alcopsVersion: '2.0.0', alExtensionVersion: '18.0.0', downloadedAt: 'now', targetFramework: 'net8.0', files: ['A.dll'] };

    it('replaces the manifest without leaving a temp file', () => {
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), '{"alcopsVersion":"1.0.0"}');

        writeManifest(tempDir, manifest);

        expect(readManifest(tempDir)).toEqual(manifest);
        expect(fs.readdirSync(tempDir)).toEqual([MANIFEST_FILE_NAME]);
    });

    it('throws and keeps the old manifest when the write fails', () => {
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), '{"alcopsVersion":"1.0.0"}');
        // A directory where the temp file should go makes the write fail
        fs.mkdirSync(path.join(tempDir, `${MANIFEST_FILE_NAME}.tmp`));

        expect(() => writeManifest(tempDir, manifest)).toThrow(/^Failed to write manifest file: /);
        expect(readManifest(tempDir)?.alcopsVersion).toBe('1.0.0');
    });
});
