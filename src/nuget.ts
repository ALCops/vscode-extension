import * as os from 'os';
import * as fs from 'fs';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { compare, eq, prerelease, valid } from 'semver';
import { fetchJson } from './http.js';
import { log } from './logger.js';

/**
 * NuGet client: registration queries, the catalog package hash, the package URL and the
 * version validation. Every request goes through `http.ts` with {@link nugetHeaders}.
 */

export const PACKAGE_NAME = 'ALCops.Analyzers';

function getUserAgent(): string {
    const extension = vscode.extensions.getExtension('arthurvdv.alcops');
    // packageJSON is typed `any` by VS Code. The User-Agent logic is deliberately left untouched (see AGENTS.md).
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access
    const version = extension?.packageJSON?.version ?? '0.0.0';
    return `NuGet VS VSIX/${version} (Node.js ${process.version}; ${os.type()} ${os.release()})`;
}

/** The headers of every NuGet request (registration, catalog and package download). */
export function nugetHeaders(): Record<string, string> {
    return { 'User-Agent': getUserAgent() };
}

/**
 * True for a normalized SemVer version (no `v` prefix, no whitespace, no build metadata),
 * the only form that may go into a NuGet URL or a path.
 */
export function isValidPackageVersion(version: string): boolean {
    return typeof version === 'string' && valid(version) === version;
}

/** Throws `Invalid ALCops version "<v>"` unless {@link isValidPackageVersion}. */
export function assertValidPackageVersion(version: string): void {
    if (!isValidPackageVersion(version)) {
        throw new Error(`Invalid ALCops version "${String(version)}"`);
    }
}

/** The flat-container download URL of the package. Throws on an invalid version. */
export function getPackageDownloadUrl(version: string): string {
    assertValidPackageVersion(version);
    const lowerPackageName = PACKAGE_NAME.toLowerCase();
    const lowerVersion = version.toLowerCase();
    return `https://api.nuget.org/v3-flatcontainer/${lowerPackageName}/${lowerVersion}/${lowerPackageName}.${lowerVersion}.nupkg`;
}

export interface RegistrationVersion {
    version: string;
    listed: boolean;
    packageContent: string;
    /** The catalog leaf of this version, which publishes the package hash. */
    catalogEntryUrl: string;
}

interface RegistrationCatalogEntry {
    '@id': string;
    version: string;
    listed?: boolean;
}

interface RegistrationLeaf {
    catalogEntry: RegistrationCatalogEntry;
    packageContent: string;
}

interface RegistrationPage {
    '@id': string;
    items?: RegistrationLeaf[];
}

export interface RegistrationIndex {
    items: RegistrationPage[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRegistrationLeaf(value: unknown): value is RegistrationLeaf {
    if (!isRecord(value) || typeof value.packageContent !== 'string' || !isRecord(value.catalogEntry)) {
        return false;
    }
    const entry = value.catalogEntry;
    return typeof entry['@id'] === 'string'
        && typeof entry.version === 'string'
        && (entry.listed === undefined || typeof entry.listed === 'boolean');
}

function hasRegistrationLeaves(value: unknown): value is { items: RegistrationLeaf[] } {
    return isRecord(value) && Array.isArray(value.items) && value.items.every(isRegistrationLeaf);
}

function isRegistrationPage(value: unknown): value is RegistrationPage {
    return isRecord(value)
        && typeof value['@id'] === 'string'
        && (value.items === undefined || hasRegistrationLeaves(value));
}

function isRegistrationIndex(value: unknown): value is RegistrationIndex {
    return isRecord(value) && Array.isArray(value.items) && value.items.every(isRegistrationPage);
}

/**
 * Parses a NuGet V3 Registration index response into a flat list of versions.
 * Handles the nested page/leaf/catalogEntry structure. All pages must have their
 * items inlined (external pages should be resolved before calling this function).
 */
export function parseRegistrationIndex(json: RegistrationIndex): RegistrationVersion[] {
    const versions: RegistrationVersion[] = [];
    for (const page of json.items) {
        if (page.items) {
            for (const leaf of page.items) {
                versions.push({
                    version: leaf.catalogEntry.version,
                    listed: leaf.catalogEntry.listed ?? true,
                    packageContent: leaf.packageContent,
                    catalogEntryUrl: leaf.catalogEntry['@id'],
                });
            }
        }
    }
    return versions;
}

/**
 * Queries the NuGet V3 Registration API for package versions with metadata.
 *
 * Uses the `registration5-gz-semver2` hive which includes SemVer 2.0.0 packages
 * and provides listing status per version. The response is gzip-compressed.
 *
 * For packages with <128 versions, all page data is inlined in the index response.
 * For packages with 128+ versions, pages are external references that must be
 * fetched separately. External pages are fetched in parallel (and validated by `http.ts`
 * like every other URL).
 */
export async function queryNuGetRegistration(packageId: string): Promise<RegistrationVersion[]> {
    const registrationUrl = `https://api.nuget.org/v3/registration5-gz-semver2/${packageId.toLowerCase()}/index.json`;
    const index = await fetchJson(registrationUrl, { headers: nugetHeaders() });
    if (!isRegistrationIndex(index)) {
        throw new Error(`Unexpected NuGet registration response from ${registrationUrl}`);
    }

    const externalPages = index.items.filter(page => !page.items);
    if (externalPages.length > 0) {
        const fetched = await Promise.all(
            externalPages.map(page => fetchJson(page['@id'], { headers: nugetHeaders() }))
        );
        for (let i = 0; i < externalPages.length; i++) {
            const page = fetched[i];
            if (!hasRegistrationLeaves(page)) {
                throw new Error(`Unexpected NuGet registration response from ${externalPages[i]['@id']}`);
            }
            externalPages[i].items = page.items;
        }
    }

    return parseRegistrationIndex(index);
}

/**
 * Query the latest version from NuGet based on the specified release channel
 *
 * Channel behavior:
 * - stable: Only versions without pre-release suffix (e.g., 1.0.0)
 * - beta: Stable + beta versions (e.g., 1.0.0, 1.0.0-beta.1)
 * - alpha: All versions including alpha pre-releases
 */
export async function queryLatestVersion(channel: 'stable' | 'beta' | 'alpha'): Promise<string | null> {
    try {
        const registrationVersions = await queryNuGetRegistration(PACKAGE_NAME);

        const filtered = registrationVersions
            .filter(v => v.listed)
            .filter(v => isValidPackageVersion(v.version))
            .filter(v => {
                const pre = prerelease(v.version);
                switch (channel) {
                    case 'stable': return pre === null;
                    case 'beta': return pre === null || !pre.includes('alpha');
                    case 'alpha': return true;
                    default: return false;
                }
            });

        if (filtered.length === 0) {
            return null;
        }

        return filtered.sort((a, b) => compare(a.version, b.version)).at(-1)!.version;
    } catch (error) {
        log.error('Error querying NuGet for latest version:', error);
        return null;
    }
}

/** The package hash NuGet publishes in the catalog leaf of a version. */
export interface PackageHash {
    algorithm: 'SHA512';
    /** The base64 SHA-512 of the `.nupkg` (64 bytes once decoded). */
    base64: string;
    /** The package size in bytes, when the catalog leaf has it. Caps the download: a larger body cannot match the hash. */
    size?: number;
}

const SHA512_BYTES = 64;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Fetch the SHA-512 hash NuGet publishes for a version: registration index → the leaf of
 * the version → its catalog leaf (`packageHash`, `packageHashAlgorithm`). The registration
 * leaf itself has no hash. Throws when the version is not published or has no SHA-512 hash.
 */
export async function fetchPackageHash(version: string): Promise<PackageHash> {
    assertValidPackageVersion(version);
    const versions = await queryNuGetRegistration(PACKAGE_NAME);
    const leaf = versions.find(v => isValidPackageVersion(v.version) && eq(v.version, version));
    if (!leaf) {
        throw new Error(`ALCops.Analyzers ${version} is not published on NuGet`);
    }

    const catalogLeaf = await fetchJson(leaf.catalogEntryUrl, { headers: nugetHeaders() });
    const missingHash = new Error(`NuGet does not publish a SHA-512 hash for ALCops.Analyzers ${version}`);
    if (!isRecord(catalogLeaf) || catalogLeaf.packageHashAlgorithm !== 'SHA512') {
        throw missingHash;
    }
    const hash = catalogLeaf.packageHash;
    if (typeof hash !== 'string' || !BASE64_PATTERN.test(hash) || Buffer.from(hash, 'base64').length !== SHA512_BYTES) {
        throw missingHash;
    }
    const size = catalogLeaf.packageSize;
    return {
        algorithm: 'SHA512',
        base64: hash,
        ...(typeof size === 'number' && Number.isFinite(size) ? { size } : {}),
    };
}

/** The SHA-512 of a file, streamed. */
function sha512OfFile(filePath: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha512');
        const stream = fs.createReadStream(filePath);
        stream.on('error', reject);
        stream.on('data', (chunk) => hash.update(chunk));
        stream.on('end', () => resolve(hash.digest()));
    });
}

/**
 * Check a downloaded package against the hash published by NuGet. Throws on a mismatch.
 */
export async function verifyPackageHash(filePath: string, expected: PackageHash, version: string): Promise<void> {
    const actual = await sha512OfFile(filePath);
    const expectedBytes = Buffer.from(expected.base64, 'base64');
    if (actual.length !== expectedBytes.length || !crypto.timingSafeEqual(actual, expectedBytes)) {
        throw new Error(`Integrity check failed: the downloaded ALCops.Analyzers ${version} package does not match the SHA-512 hash published by NuGet. Nothing was installed.`);
    }
}
