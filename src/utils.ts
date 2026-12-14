import * as vscode from 'vscode';
import { log } from './logger.js';

/** How long a status message stays in the status bar. */
const STATUS_MESSAGE_TIMEOUT_MS = 5000;

/**
 * Format an unknown error value into a human-readable string
 */
export function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Show a status message that needs no user action: logged in the ALCops output channel
 * and shown in the status bar for a few seconds.
 *
 * @param message The message to display.
 */
export function showStatusMessage(message: string): void {
    log.info(message);
    vscode.window.setStatusBarMessage(message, STATUS_MESSAGE_TIMEOUT_MS);
}
