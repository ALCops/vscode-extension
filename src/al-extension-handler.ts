import * as vscode from 'vscode';
import { resolveAnalyzersDir } from './analyzers-layout.js';

const AL_EXTENSION_ID = 'ms-dynamics-smb.al';

/**
 * The subset of an extension's package.json that ALCops reads.
 * VS Code types `Extension.packageJSON` as `any`.
 */
export interface ExtensionPackageJson {
    version: string;
}

/**
 * Get the AL extension, or null if not installed
 */
export function getALExtension(): vscode.Extension<unknown> | null {
    return vscode.extensions.getExtension(AL_EXTENSION_ID) || null;
}

/**
 * Get the path to the folder where analyzer DLLs live inside the AL extension.
 * Handles both the flat `bin` layout (AL 18+) and the legacy `bin/Analyzers`
 * layout (AL <=17). Returns null if the AL extension is not installed or the
 * layout could not be determined.
 */
export function getAnalyzersPath(): string | null {
    const ext = getALExtension();
    return ext ? resolveAnalyzersDir(ext.extensionPath) : null;
}
