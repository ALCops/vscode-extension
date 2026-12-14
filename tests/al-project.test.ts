import { describe, it, expect } from 'vitest';
import { isAlAppJson } from '../src/mcp/al-project.js';

describe('isAlAppJson', () => {
    const alManifest = {
        id: '8d2d3b4a-6b1e-4b8e-9d39-4bb1c55e8a11',
        name: 'My App',
        publisher: 'Contoso',
        version: '1.0.0.0',
        platform: '27.0.0.0',
        application: '27.0.0.0',
        idRanges: [{ from: 50100, to: 50149 }],
        runtime: '16.0',
    };

    it('accepts an AL app manifest', () => {
        expect(isAlAppJson(JSON.stringify(alManifest, null, 2))).toBe(true);
    });

    it('accepts a manifest with only one of the AL keys', () => {
        const { id, publisher, version } = alManifest;
        expect(isAlAppJson(JSON.stringify({ id, publisher, version, runtime: '16.0' }))).toBe(true);
        expect(isAlAppJson(JSON.stringify({ id, publisher, version, idRanges: [] }))).toBe(true);
    });

    it('accepts a manifest with a byte order mark', () => {
        expect(isAlAppJson(`﻿${JSON.stringify(alManifest)}`)).toBe(true);
    });

    it('rejects an Expo manifest', () => {
        expect(isAlAppJson(JSON.stringify({ expo: { name: 'my-app', slug: 'my-app', version: '1.0.0' } }))).toBe(false);
    });

    it('rejects a manifest without the AL keys', () => {
        expect(isAlAppJson(JSON.stringify({ id: 'x', publisher: 'y', version: '1.0.0' }))).toBe(false);
        expect(isAlAppJson(JSON.stringify({ publisher: 'y', version: '1.0.0', runtime: '16.0' }))).toBe(false);
        expect(isAlAppJson(JSON.stringify({ id: 1, publisher: 'y', version: '1.0.0', runtime: '16.0' }))).toBe(false);
    });

    it('rejects invalid JSON and non-objects', () => {
        expect(isAlAppJson('{ "id": ')).toBe(false);
        expect(isAlAppJson('')).toBe(false);
        expect(isAlAppJson('[]')).toBe(false);
        expect(isAlAppJson('null')).toBe(false);
        expect(isAlAppJson('"text"')).toBe(false);
    });
});
