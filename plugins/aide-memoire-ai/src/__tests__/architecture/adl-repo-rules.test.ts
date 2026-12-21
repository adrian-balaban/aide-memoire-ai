// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// Repository-level rules from architecture/adl/*.adl that read files rather than import graphs:
// hook coupling [TR-R5], manifest versions [TR-Q3], test hygiene [TR-Q4, TR-Q5], and the CI gates [TR-Q6..Q8].

const ROOT = path.resolve(__dirname, '..', '..', '..');
const REPO = path.resolve(ROOT, '..', '..');
const read = (...p: string[]) => fs.readFileSync(path.join(...p), 'utf8');
const SELF = path.basename(__filename);

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? (e.name === '__fixtures__' ? [] : walk(p)) : [p];
  });
}
const testFiles = walk(path.join(ROOT, 'src', '__tests__')).filter((f) => f.endsWith('.test.ts') && path.basename(f) !== SELF);

// The tests of one file, split at each it( / it.each( / it.fails( call.
function testBodies(src: string): string[] {
  return src.split(/\n\s*it(?:\.fails|\.each\([^\n]*?\))?\(/).slice(1);
}

describe('repository rules', () => {
  it('[TR-R5] only session-end.sh names dist/index.js among the hook scripts', () => {
    const dir = path.join(ROOT, 'hooks', 'scripts');
    const users = fs.readdirSync(dir).filter((f) => /dist\/index\.js/.test(read(dir, f)));
    expect(users).toEqual(['session-end.sh']);
  });

  it('[TR-Q3] the plugin manifest and the Gemini extension declare the package.json version', () => {
    const version = JSON.parse(read(ROOT, 'package.json')).version;
    expect(JSON.parse(read(ROOT, '.claude-plugin', 'plugin.json')).version).toBe(version);
    expect(JSON.parse(read(ROOT, 'gemini-extension.json')).version).toBe(version);
  });

  it('[TR-Q4] every test contains at least one assertion', () => {
    const empty = testFiles.flatMap((f) =>
      testBodies(read(f))
        .filter((body) => !/\b(expect|assert\w*|toPassAsync)\b/.test(body.split(/\n\s*(?:describe|it)\(/)[0]!))
        .map((body) => `${path.relative(ROOT, f)}: ${body.split('\n')[0]!.slice(0, 80)}`),
    );
    expect(empty).toEqual([]);
  });

  it('[TR-Q5] no test asserts a tautology', () => {
    const tautology = /expect\(\s*(true|false|null|1|0|'[^']*'|"[^"]*")\s*\)\s*\.(?:toBe|toEqual|toStrictEqual)\(\s*\1\s*\)/;
    const bad = testFiles.filter((f) => tautology.test(read(f))).map((f) => path.relative(ROOT, f));
    expect(bad).toEqual([]);
  });

  it('[TR-Q6] the Stryker break threshold is at least 65', () => {
    expect(JSON.parse(read(ROOT, 'stryker.conf.json')).thresholds.break).toBeGreaterThanOrEqual(65);
  });

  it('[TR-Q7] the quality-gate workflow audits dependencies before the build', () => {
    const wf = read(REPO, '.github', 'workflows', 'quality-gate.yml');
    const audit = wf.indexOf('npm audit');
    expect(audit).toBeGreaterThan(-1);
    expect(audit).toBeLessThan(wf.indexOf('npm run build'));
  });

  it('[TR-Q8] the release workflow publishes only after a successful quality-gate run', () => {
    const wf = read(REPO, '.github', 'workflows', 'release.yml');
    expect(wf).toMatch(/workflow_run:\s*\n\s*workflows:\s*\[quality-gate\]/);
    expect(wf).toContain("github.event.workflow_run.conclusion == 'success'");
  });

  it('[TR-W3] store_memory writes the .md file before it updates the index', () => {
    const src = read(ROOT, 'src', 'tools', 'store.ts');
    const file = src.indexOf('fs.writeFileSync(filePath, fileContent)');
    const index = src.indexOf('memIndex[key] = meta');
    expect(file).toBeGreaterThan(-1);
    expect(index).toBeGreaterThan(file);
  });

  // [TR-R7] The optional native stack is optional at runtime: if esbuild inlined
  // it into dist, a machine without the deps could not even load the bundle and
  // the TR-R1/R3 degradation story would collapse. Pin the build flags.
  it('[TR-R7] the esbuild bundle keeps the optional native dependencies external', () => {
    const pkg = JSON.parse(read(ROOT, 'package.json'));
    const bundle = String(pkg.scripts['build:esbuild']);
    for (const dep of ['fsevents', '@huggingface/transformers', 'better-sqlite3', 'sqlite-vec']) {
      expect(bundle).toContain(`--external:${dep}`);
    }
  });

  // [TR-A2] — the quanta rule made load-bearing. The hooks quantum must not reach the
  // server quantum's entry: the build-index-cache bundle (and its vault-walk / index-cache
  // leaves) import none of src/index.ts / src/server.ts, and among the hook scripts only
  // session-end.sh names dist/index.js (the server entry).
  it('[TR-A2] hook bundles import nothing from the server entry (session-end.sh is the one exception)', () => {
    const dir = path.join(ROOT, 'hooks', 'scripts');
    const naming = fs.readdirSync(dir).filter((f) => f.endsWith('.sh') && /dist\/index\.js/.test(read(dir, f)));
    expect(naming).toEqual(['session-end.sh']);
    for (const f of ['src/hooks/build-index-cache.ts', 'src/index-cache.ts', 'src/vault-walk.ts']) {
      expect(read(ROOT, f)).not.toMatch(/from\s+['"](?:\.\.\/)+index(?:\.js)?['"]|from\s+['"](?:\.\.\/)+server(?:\.js)?['"]/);
    }
  });
});
