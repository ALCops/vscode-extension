import * as path from 'node:path';
import * as fs from 'node:fs';
import type { StagingFsOps } from '../../src/file-staging.js';

/** The real file system calls, as `StagingFsOps`. */
export const realFsOps: StagingFsOps = {
    renameSync: (a, b) => fs.renameSync(a, b),
    copyFileSync: (a, b) => fs.copyFileSync(a, b),
    unlinkSync: (a) => fs.unlinkSync(a),
    rmSync: (a, o) => fs.rmSync(a, o),
};

/** Real fs, except that the given call throws for the given file name. */
export function failingFsOps(op: keyof StagingFsOps, fileName: string, code = 'EBUSY'): StagingFsOps {
    const fail = (p: string): void => {
        if (path.basename(p) === fileName) {
            throw Object.assign(new Error(`${code}: injected failure on ${fileName}`), { code });
        }
    };
    return {
        renameSync: (a, b) => { if (op === 'renameSync') { fail(a); } realFsOps.renameSync(a, b); },
        copyFileSync: (a, b) => { if (op === 'copyFileSync') { fail(b); } realFsOps.copyFileSync(a, b); },
        unlinkSync: (a) => { if (op === 'unlinkSync') { fail(a); } realFsOps.unlinkSync(a); },
        rmSync: (a, o) => { if (op === 'rmSync') { fail(a); } realFsOps.rmSync(a, o); },
    };
}
