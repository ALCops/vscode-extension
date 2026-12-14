/** Glob of the AL app manifest; other ecosystems (Expo, React Native) use the same file name. */
export const APP_JSON_GLOB = '**/app.json';
/** Folders never searched for an app manifest. */
export const APP_JSON_EXCLUDE = '**/node_modules/**';
/** How many `app.json` candidates are read before giving up. */
export const MAX_APP_JSON_CANDIDATES = 5;

/** Keys of which an AL `app.json` has at least one, next to `id`, `publisher` and `version`. */
const AL_SPECIFIC_KEYS = ['platform', 'application', 'runtime', 'idRanges'] as const;

/**
 * True when the text is an AL app manifest: a JSON object with string `id`, `publisher` and
 * `version`, plus at least one of `platform`, `application`, `runtime` or `idRanges`.
 * An Expo/React Native `app.json` (`{ "expo": { ... } }`) or invalid JSON is not.
 */
export function isAlAppJson(text: string): boolean {
    let parsed: unknown;
    try {
        // The AL Language extension may write a BOM
        parsed = JSON.parse(text.replace(/^﻿/, ''));
    } catch {
        return false;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return false;
    }
    const manifest = parsed as Record<string, unknown>;
    const hasIdentity = ['id', 'publisher', 'version'].every(key => typeof manifest[key] === 'string');
    return hasIdentity && AL_SPECIFIC_KEYS.some(key => manifest[key] !== undefined);
}
