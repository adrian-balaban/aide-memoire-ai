// Type declarations for scripts/data-dir.mjs (paired like atomic-write.d.mts: the .mjs
// is outside rootDir=src and allowJs is off). esbuild bundles the .mjs into dist/.
import type * as fs from 'node:fs';

export type DataDirState = 'env' | 'current' | 'legacy-link' | 'migrated' | 'conflict' | 'error';
export interface DataDir { dir: string; state: DataDirState }
export type DataDirFs = Pick<typeof fs,
  'lstatSync' | 'readdirSync' | 'rmdirSync' | 'renameSync' | 'symlinkSync' | 'appendFileSync'>;

export const DATA_DIR_NAME: '.aide-memoire-ai';
export const LEGACY_DIR_NAME: '.total-recall';
export function resolveDataDir(
  home: string,
  env?: Record<string, string | undefined>,
  warn?: (message: string) => void,
  fs?: DataDirFs,
): DataDir;
