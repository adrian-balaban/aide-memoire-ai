// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';
import { resolveDataDir } from '../../scripts/data-dir.mjs';

// 3.0.0 renamed the data dir ~/.total-recall → ~/.aide-memoire-ai. resolveDataDir is the
// one rule every caller (server, hook scripts, .mjs scripts) applies; the first caller
// after the upgrade moves the old dir and leaves a relative symlink at the old path.
// Every case runs under a mkdtemp HOME: these tests rename and delete directories.

let home = '';
afterEach(() => {
  if (home) fs.rmSync(home, { recursive: true, force: true });
  home = '';
});

function makeHome(): { home: string; oldDir: string; newDir: string } {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'am-datadir-'));
  return { home, oldDir: path.join(home, '.total-recall'), newDir: path.join(home, '.aide-memoire-ai') };
}

// A 2.x data dir: vault with a nested .git, the models cache, and a config with absolute vault paths.
function seedLegacy(oldDir: string): void {
  fs.mkdirSync(path.join(oldDir, 'personal-vault', '.git'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'personal-vault', '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(oldDir, 'personal-vault', 'decisions'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'personal-vault', 'decisions', 'a.md'), '# a\n');
  fs.mkdirSync(path.join(oldDir, 'models', 'Xenova'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'models', 'Xenova', 'w.bin'), 'w');
  fs.writeFileSync(path.join(oldDir, 'config.json'),
    JSON.stringify({ personalVault: path.join(oldDir, 'personal-vault') }));
}

const quiet = () => {};

describe('resolveDataDir — rule 1: an explicit directory in the environment', () => {
  it('uses AIDE_MEMOIRE_AI_DIR and migrates nothing', () => {
    const { home, oldDir } = makeHome();
    seedLegacy(oldDir);
    const r = resolveDataDir(home, { AIDE_MEMOIRE_AI_DIR: '/x/custom' }, quiet);
    expect(r).toEqual({ dir: '/x/custom', state: 'env' });
    expect(fs.lstatSync(oldDir).isDirectory()).toBe(true);
  });
  it('accepts the legacy TOTAL_RECALL_DIR the same way (3.x only)', () => {
    const { home } = makeHome();
    expect(resolveDataDir(home, { TOTAL_RECALL_DIR: '/x/legacy' }, quiet)).toEqual({ dir: '/x/legacy', state: 'env' });
  });
  it('prefers AIDE_MEMOIRE_AI_DIR when both are set', () => {
    const { home } = makeHome();
    expect(resolveDataDir(home, { AIDE_MEMOIRE_AI_DIR: '/a', TOTAL_RECALL_DIR: '/b' }, quiet).dir).toBe('/a');
  });
});

describe('resolveDataDir — rule 2: no real legacy directory', () => {
  it('fresh install: neither exists → ~/.aide-memoire-ai, nothing created', () => {
    const { home, newDir } = makeHome();
    expect(resolveDataDir(home, {}, quiet)).toEqual({ dir: newDir, state: 'current' });
    expect(fs.existsSync(newDir)).toBe(false);
  });
  it('already migrated: the legacy path is a symlink → ~/.aide-memoire-ai', () => {
    const { home, oldDir, newDir } = makeHome();
    fs.mkdirSync(newDir);
    fs.symlinkSync('.aide-memoire-ai', oldDir);
    expect(resolveDataDir(home, {}, quiet)).toEqual({ dir: newDir, state: 'current' });
  });
  it('a user-made legacy symlink to elsewhere, no new dir → keeps using the legacy path', () => {
    const { home, oldDir } = makeHome();
    const target = path.join(home, 'data-elsewhere');
    fs.mkdirSync(target);
    fs.symlinkSync(target, oldDir);
    expect(resolveDataDir(home, {}, quiet)).toEqual({ dir: oldDir, state: 'legacy-link' });
    expect(fs.existsSync(path.join(home, '.aide-memoire-ai'))).toBe(false);
  });
});

describe('resolveDataDir — rule 3: migration', () => {
  it('moves the whole tree, leaves a relative symlink and logs one line', () => {
    const { home, oldDir, newDir } = makeHome();
    seedLegacy(oldDir);
    expect(resolveDataDir(home, {}, quiet)).toEqual({ dir: newDir, state: 'migrated' });
    expect(fs.readFileSync(path.join(newDir, 'personal-vault', '.git', 'HEAD'), 'utf8')).toContain('refs/heads/main');
    expect(fs.readFileSync(path.join(newDir, 'models', 'Xenova', 'w.bin'), 'utf8')).toBe('w');
    expect(fs.lstatSync(oldDir).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(oldDir)).toBe('.aide-memoire-ai');
    // Absolute paths written by 2.x into config.json still resolve through the symlink.
    const cfg = JSON.parse(fs.readFileSync(path.join(newDir, 'config.json'), 'utf8'));
    expect(fs.existsSync(path.join(cfg.personalVault, 'decisions', 'a.md'))).toBe(true);
    const log = fs.readFileSync(path.join(newDir, '.migration.log'), 'utf8').trim().split('\n');
    expect(log).toHaveLength(1);
    expect(log[0]).toContain('.total-recall');
  });
  it('a second call is a no-op', () => {
    const { home, oldDir, newDir } = makeHome();
    seedLegacy(oldDir);
    resolveDataDir(home, {}, quiet);
    expect(resolveDataDir(home, {}, quiet)).toEqual({ dir: newDir, state: 'current' });
    expect(fs.readFileSync(path.join(newDir, '.migration.log'), 'utf8').trim().split('\n')).toHaveLength(1);
  });
});

describe('resolveDataDir — rule 4: an empty new directory', () => {
  it('is replaced by the legacy tree', () => {
    const { home, oldDir, newDir } = makeHome();
    seedLegacy(oldDir);
    fs.mkdirSync(newDir);
    expect(resolveDataDir(home, {}, quiet)).toEqual({ dir: newDir, state: 'migrated' });
    expect(fs.existsSync(path.join(newDir, 'personal-vault', 'decisions', 'a.md'))).toBe(true);
  });
});

describe('resolveDataDir — rule 5: both directories hold data', () => {
  it('keeps the legacy dir, deletes nothing and warns', () => {
    const { home, oldDir, newDir } = makeHome();
    seedLegacy(oldDir);
    fs.mkdirSync(newDir);
    fs.writeFileSync(path.join(newDir, 'keep.txt'), 'new');
    const warnings: string[] = [];
    expect(resolveDataDir(home, {}, m => warnings.push(m))).toEqual({ dir: oldDir, state: 'conflict' });
    expect(fs.readFileSync(path.join(newDir, 'keep.txt'), 'utf8')).toBe('new');
    expect(fs.existsSync(path.join(oldDir, 'personal-vault', 'decisions', 'a.md'))).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(oldDir);
    expect(warnings[0]).toContain(newDir);
  });
});

describe('resolveDataDir — rule 6: the move fails', () => {
  it('a concurrent caller migrated first: the re-check lands on the new dir', () => {
    const { home, oldDir, newDir } = makeHome();
    seedLegacy(oldDir);
    // Simulate the race: the other process completes the move between our check and our rename.
    let raced = false;
    const racing = {
      ...fs,
      renameSync: (a: fs.PathLike, b: fs.PathLike) => {
        if (!raced) {
          raced = true;
          fs.renameSync(a, b);
          fs.symlinkSync('.aide-memoire-ai', oldDir);
          throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
        }
        fs.renameSync(a, b);
      },
    };
    expect(resolveDataDir(home, {}, quiet, racing)).toEqual({ dir: newDir, state: 'current' });
  });
  it('any other failure: falls back to the legacy dir with a warning, deletes nothing', () => {
    const { home, oldDir } = makeHome();
    seedLegacy(oldDir);
    const failing = {
      ...fs,
      renameSync: () => {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
      },
    };
    const warnings: string[] = [];
    expect(resolveDataDir(home, {}, m => warnings.push(m), failing)).toEqual({ dir: oldDir, state: 'error' });
    expect(fs.existsSync(path.join(oldDir, 'personal-vault', 'decisions', 'a.md'))).toBe(true);
    expect(warnings.join('\n')).toContain('EXDEV');
  });
});

describe('data-dir.mjs --resolve (the shell helper calls this)', () => {
  it('prints the directory and the state, and migrates', () => {
    const { home, oldDir, newDir } = makeHome();
    seedLegacy(oldDir);
    const script = path.resolve(__dirname, '../../scripts/data-dir.mjs');
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home };
    delete env.AIDE_MEMOIRE_AI_DIR;
    delete env.TOTAL_RECALL_DIR;
    const out = execFileSync(process.execPath, [script, '--resolve'], { env, encoding: 'utf8' });
    expect(out).toBe(`${newDir}\nmigrated\n`);
    expect(fs.lstatSync(oldDir).isSymbolicLink()).toBe(true);
  });
});
