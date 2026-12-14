import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('vscode', () => ({}));

const logMocks = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../src/logger.js', () => ({
    log: { info: vi.fn(), warn: logMocks.warn, error: vi.fn(), debug: vi.fn() },
}));

import {
    getLegacyPendingUpdate, clearLegacyPendingUpdate, verifyAnalyzerInstallation, createManifest, writeManifest, readManifest,
    parseManifest, isPlainFileName, MANIFEST_FILE_NAME,
} from '../src/manifest-manager.js';

const validManifest = {
    alcopsVersion: '1.0.0',
    alExtensionVersion: '18.0.0',
    downloadedAt: '2026-01-01T00:00:00.000Z',
    targetFramework: 'net8.0',
    files: ['ALCops.Common.dll', 'ALCops.dll'],
};

afterEach(() => {
    logMocks.warn.mockClear();
});

describe('isPlainFileName', () => {
    it.each(['A.dll', 'ALCops.Common.dll', '.hidden'])('accepts %j', (name) => {
        expect(isPlainFileName(name)).toBe(true);
    });

    it.each(['', '.', '..', '../x.dll', 'sub/x.dll', 'sub\\x.dll', 'C:\\x.dll', 'C:x.dll', '/x.dll', 'x\0.dll'])('rejects %j', (name) => {
        expect(isPlainFileName(name)).toBe(false);
    });
});

describe('parseManifest', () => {
    it('accepts a valid manifest and returns only the known keys', () => {
        expect(parseManifest({ ...validManifest, extra: 'x' })).toEqual({ manifest: validManifest });
        expect(parseManifest({ ...validManifest, pendingUpdate: true, pendingVersion: '2.0.0' }).manifest)
            .toEqual({ ...validManifest, pendingUpdate: true, pendingVersion: '2.0.0' });
    });

    it.each(['unknown', '1.5.0-beta.1'])('accepts alcopsVersion %j', (alcopsVersion) => {
        expect(parseManifest({ ...validManifest, alcopsVersion }).manifest).toEqual({ ...validManifest, alcopsVersion });
    });

    it.each(['v1.5.0', '1.5.0+build', '../1.5.0', ''])('rejects alcopsVersion %j', (alcopsVersion) => {
        expect(parseManifest({ ...validManifest, alcopsVersion })).toEqual({ manifest: null, error: 'alcopsVersion is not a valid version' });
    });

    it('accepts the legacy placeholder "unknown"', () => {
        const legacy = { ...validManifest, alcopsVersion: 'unknown', alExtensionVersion: 'unknown', targetFramework: 'unknown' };
        expect(parseManifest(legacy).manifest).toEqual(legacy);
    });

    it.each([
        ['not an object', null, 'the manifest is not an object'],
        ['an array', [], 'the manifest is not an object'],
        ['a string', 'manifest', 'the manifest is not an object'],
        ['a missing alcopsVersion', { ...validManifest, alcopsVersion: undefined }, 'alcopsVersion is not a string'],
        ['a missing alExtensionVersion', { ...validManifest, alExtensionVersion: undefined }, 'alExtensionVersion is not a string'],
        ['a numeric downloadedAt', { ...validManifest, downloadedAt: 1 }, 'downloadedAt is not a string'],
        ['a missing targetFramework', { ...validManifest, targetFramework: undefined }, 'targetFramework is not a string'],
        ['missing files', { ...validManifest, files: undefined }, 'files is not an array'],
        ['files as a string', { ...validManifest, files: 'A.dll' }, 'files is not an array'],
        ['files with ../x.dll', { ...validManifest, files: ['A.dll', '../x.dll'] }, 'files[1] is not a plain file name'],
        ['files with sub/x.dll', { ...validManifest, files: ['sub/x.dll'] }, 'files[0] is not a plain file name'],
        ['files with C:\\x.dll', { ...validManifest, files: ['C:\\x.dll'] }, 'files[0] is not a plain file name'],
        ['files with ..', { ...validManifest, files: ['..'] }, 'files[0] is not a plain file name'],
        ['files with a number', { ...validManifest, files: [1] }, 'files[0] is not a plain file name'],
        ['a non-boolean pendingUpdate', { ...validManifest, pendingUpdate: 'yes' }, 'pendingUpdate is not a boolean'],
        ['a non-string pendingVersion', { ...validManifest, pendingUpdate: true, pendingVersion: 2 }, 'pendingVersion is not a string'],
    ])('rejects %s', (_case, value, error) => {
        expect(parseManifest(value)).toEqual({ manifest: null, error });
    });
});

describe('readManifest', () => {
    let tempDir: string;

    beforeEach(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alcops-manifest-read-test-'));
    });

    afterEach(() => {
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    it('returns the manifest', () => {
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify(validManifest));
        expect(readManifest(tempDir)).toEqual(validManifest);
        expect(logMocks.warn).not.toHaveBeenCalled();
    });

    it('returns null and logs a warning for an invalid manifest', () => {
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify({ ...validManifest, files: ['A.dll', '../x.dll'] }));

        expect(readManifest(tempDir)).toBeNull();
        expect(logMocks.warn).toHaveBeenCalledWith('Ignoring invalid manifest: files[1] is not a plain file name');
    });

    it('returns null and logs a warning for invalid JSON', () => {
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), '{not json');

        expect(readManifest(tempDir)).toBeNull();
        expect(logMocks.warn).toHaveBeenCalledWith(expect.stringMatching(/^Failed to read manifest file: /));
    });

    it('treats an invalid manifest as no valid installation', () => {
        fs.writeFileSync(path.join(tempDir, 'A.dll'), 'a');
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify({ ...validManifest, files: ['sub/A.dll'] }));

        expect(verifyAnalyzerInstallation(tempDir)).toEqual({ isValid: false, missingFiles: [], reason: 'No manifest file found' });
    });
});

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

    it('ignores an invalid pending version and removes the pending fields', () => {
        writeRaw({ ...base, pendingUpdate: true, pendingVersion: '../x' });

        expect(getLegacyPendingUpdate(tempDir)).toBeNull();
        expect(readRaw()).toEqual(base);
    });

    it('ignores an invalid pending version with a warning', () => {
        for (const pendingVersion of ['../2.0.0', 'v2.0.0', '2.0']) {
            logMocks.warn.mockClear();
            writeRaw({ ...base, pendingUpdate: true, pendingVersion });

            expect(getLegacyPendingUpdate(tempDir)).toBeNull();
            expect(logMocks.warn).toHaveBeenCalledWith(`Ignoring the legacy pending update: invalid version "${pendingVersion}"`);
        }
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
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify({ ...validManifest, files: ['A.dll', 'B.dll'] }));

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
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify(validManifest));

        writeManifest(tempDir, manifest);

        expect(readManifest(tempDir)).toEqual(manifest);
        expect(fs.readdirSync(tempDir)).toEqual([MANIFEST_FILE_NAME]);
    });

    it('throws and keeps the old manifest when the write fails', () => {
        fs.writeFileSync(path.join(tempDir, MANIFEST_FILE_NAME), JSON.stringify(validManifest));
        // A directory where the temp file should go makes the write fail
        fs.mkdirSync(path.join(tempDir, `${MANIFEST_FILE_NAME}.tmp`));

        expect(() => writeManifest(tempDir, manifest)).toThrow(/^Failed to write manifest file: /);
        expect(readManifest(tempDir)?.alcopsVersion).toBe('1.0.0');
    });
});
