import * as vscode from 'vscode';

/** Button of the update prompt that installs the offered version. */
export const INSTALL_NOW = 'Install Now';
/** Button of the update prompt that skips the offered version in automatic checks. */
export const SKIP_VERSION = 'Skip This Version';

/** The user's answer to an update prompt; undefined when it was dismissed. */
export type UpdatePromptChoice = 'install' | 'skip' | undefined;

/**
 * Text of the update prompt, e.g. `ALCops update available: 1.0.0 → 2.0.0`, or
 * `ALCops: Ready to install version 2.0.0` when nothing is installed yet.
 * @param product Product name at the start of the message, e.g. `ALCops` or `ALCops MCP server`
 */
export function formatUpdateMessage(product: string, currentVersion: string | null | undefined, version: string): string {
    return currentVersion
        ? `${product} update available: ${currentVersion} → ${version}`
        : `${product}: Ready to install version ${version}`;
}

/**
 * Show a non-modal update prompt with "Install Now" and "Skip This Version".
 * The caller owns the busy tracking and what happens with the answer.
 */
export async function showUpdatePrompt(message: string): Promise<UpdatePromptChoice> {
    const result = await vscode.window.showInformationMessage(message, INSTALL_NOW, SKIP_VERSION);
    if (result === INSTALL_NOW) {
        return 'install';
    }
    if (result === SKIP_VERSION) {
        return 'skip';
    }
    return undefined;
}
