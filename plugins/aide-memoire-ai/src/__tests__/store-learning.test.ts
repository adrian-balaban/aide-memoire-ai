// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';

// Drives the REAL hooks/scripts/store-learning.mjs directly (PreCompact helper that
// writes extracted learnings straight to the personal vault — no MCP round-trip, so
// it bypasses store.ts's clampImportanceScore). Pins that the direct-write path
// clamps importanceScore to [0, 1] itself, mirroring src/ebbinghaus.ts
// clampImportanceScore: a model-hallucinated 5 / -1 / "high" / omitted must not
// persist unclamped to disk. Spawns node with a redirected HOME so the vault lands
// in a temp dir; reads the written .md back and parses the importanceScore line.

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT = path.join(REPO_ROOT, 'hooks', 'scripts', 'store-learning.mjs');

function has(bin: string): boolean {
  return spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
}
const OK = has('node');

// Symlinks are needed to plant the category-escape vector. Linux/macOS allow them;
// skip on a FS that doesn't.
const CAN_SYMLINK = (() => {
  try {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-store-sym-'));
    fs.symlinkSync('nonexistent-target', path.join(d, 'link'));
    fs.rmSync(d, { recursive: true, force: true });
    return true;
  } catch { return false; }
})();

let tmpHome: string;
let vault: string;
let prevHome: string | undefined;

function runMjs(lines: string[]): { stdout: string; stderr: string; status: number | null } {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmpHome };
  const r = spawnSync('node', [SCRIPT], { encoding: 'utf8', input: lines.join('\n'), env, stdio: ['pipe', 'pipe', 'pipe'] });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
}

// Each line is a unique learning so existsSync never skips (store-learning.mjs never
// overwrites). Reads the persisted frontmatter `importanceScore` back as a number.
function readImportance(slug: string, category = 'knowledge'): number {
  const file = path.join(vault, category, `${slug}.md`);
  const raw = fs.readFileSync(file, 'utf8');
  const m = raw.match(/^importanceScore:\s*(.+)$/m);
  if (!m) throw new Error(`no importanceScore in ${file}:\n${raw}`);
  return Number(m[1]);
}

function line(slug: string, importanceScore: unknown): string {
  return JSON.stringify({
    title: slug.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    content: '## Executive Summary\n\nClamp probe.\n',
    tags: ['clamp-probe'],
    category: 'knowledge',
    importanceScore,
  });
}

const suite = OK ? describe : describe.skip;

suite('store-learning.mjs clamps importanceScore to [0, 1] on write', () => {
  beforeAll(() => {
    prevHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-storelearn-'));
    vault = path.join(tmpHome, '.aide-memoire-ai', 'personal-vault');
  }, 30000);

  afterAll(() => {
    process.env.HOME = prevHome;
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('clamps an out-of-range-high value (5) down to 1', () => {
    runMjs([line('clamp-high', 5)]);
    expect(readImportance('clamp-high')).toBe(1);
  });

  it('clamps a negative value (-1) up to 0', () => {
    runMjs([line('clamp-low', -1)]);
    expect(readImportance('clamp-low')).toBe(0);
  });

  it('falls back to 0.5 for a non-numeric value ("high") — NaN must not propagate', () => {
    // Number("high") is NaN; Math.min(1, NaN) is NaN, so the Number.isFinite guard
    // must catch it and fall back to 0.5 (not 0, which Math.max(0, NaN)=NaN would
    // leave if the guard were missing and 0 were the floor's naive result).
    runMjs([line('clamp-str', 'high')]);
    expect(readImportance('clamp-str')).toBe(0.5);
  });

  it('falls back to 0.5 when importanceScore is omitted', () => {
    runMjs([JSON.stringify({
      title: 'Clamp Omitted',
      content: '## Executive Summary\n\nOmitted probe.\n',
      tags: ['clamp-probe'],
      category: 'knowledge',
    })]);
    expect(readImportance('clamp-omitted')).toBe(0.5);
  });

  it('preserves a normal in-range value (0.7)', () => {
    runMjs([line('clamp-normal', 0.7)]);
    expect(readImportance('clamp-normal')).toBeCloseTo(0.7);
  });

  // Pass 6 fix: the direct PreCompact write path must enforce the same org/personal
  // namespace invariants as store.ts. A model-extracted learning with category 'org'
  // or tag 'org' would otherwise be written to personal-vault/org/ and ignored by
  // reconcileIndex, polluting the reserved org key prefix.
  it('rejects category "org" to keep the org namespace reserved', () => {
    runMjs([JSON.stringify({
      title: 'Org Category',
      content: '## Executive Summary\n\nShould not land in org/.\n',
      tags: ['extract'],
      category: 'org',
    })]);
    expect(fs.existsSync(path.join(vault, 'org', 'org-category.md'))).toBe(false);
  });

  it('rejects a line tagged "org" so extracts never masquerade as org memories', () => {
    runMjs([JSON.stringify({
      title: 'Org Tag',
      content: '## Executive Summary\n\nOrg tag must be rejected.\n',
      tags: ['org'],
      category: 'knowledge',
    })]);
    expect(fs.existsSync(path.join(vault, 'knowledge', 'org-tag.md'))).toBe(false);
  });

  // T-F1: the pre-fix guard only rejected the exact string 'org' — a model-produced
  // category:'org/architecture' passed through and wrote to personal-vault/org/architecture/,
  // which reconcileIndex silently skips (it ignores the personal `org/` subtree). The
  // fixed guard also rejects any `org/`-prefixed category. Pin the prefix form.
  it('rejects a category with an org/ prefix (e.g. org/architecture) to prevent orphaned writes', () => {
    runMjs([JSON.stringify({
      title: 'Org Prefix Category',
      content: '## Executive Summary\n\nShould not land in org/architecture/.\n',
      tags: ['extract'],
      category: 'org/architecture',
    })]);
    // The file must not be written anywhere under vault/org/
    const orgDir = path.join(vault, 'org');
    const leaked = fs.existsSync(orgDir) &&
      fs.readdirSync(orgDir, { recursive: true } as any).some((f: any) => String(f).endsWith('.md'));
    expect(leaked).toBe(false);
  });

  const symTest = CAN_SYMLINK ? it : it.skip;
  symTest('rejects a symlinked category directory to prevent writes outside the vault', () => {
    const outside = path.join(tmpHome, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    const evil = path.join(vault, 'evil');
    fs.symlinkSync(outside, evil);
    runMjs([JSON.stringify({
      title: 'Symlink Escape',
      content: '## Executive Summary\n\nShould not escape the vault.\n',
      tags: ['extract'],
      category: 'evil',
    })]);
    expect(fs.existsSync(path.join(outside, 'symlink-escape.md'))).toBe(false);
    expect(fs.existsSync(path.join(vault, 'evil', 'symlink-escape.md'))).toBe(false);
  });

  // 8.1 (REVIEW C-8): store-learning.mjs must touch ~/.aide-memoire-ai/.reconcile-
  // requested when it writes ≥1 learning, so the long-running MCP server's 10s
  // poll picks up the new .md files same-session (otherwise they're invisible
  // until the next boot's reconcileIndex). Pre-fix the hook wrote .md files but
  // never signaled the server. The marker must be created on a real write and
  // NOT touched when nothing was written (all errors/skipped) — a spurious
  // marker on a no-op run would force a wasted reconcile every PreCompact.
  it('8.1: touches .reconcile-requested when a learning is written', () => {
    const marker = path.join(tmpHome, '.aide-memoire-ai', '.reconcile-requested');
    fs.rmSync(marker, { force: true });
    runMjs([line('reconcile-touch', 0.5)]);
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('8.1: does NOT touch .reconcile-requested when nothing is written', () => {
    const marker = path.join(tmpHome, '.aide-memoire-ai', '.reconcile-requested');
    fs.rmSync(marker, { force: true });
    // No title → errors++, written=0 → marker must NOT be created.
    runMjs([JSON.stringify({ content: 'no title here', tags: ['x'] })]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  // 8.2 (REVIEW C-16): store-learning.mjs must normalize the body through
  // withExecutiveSummary (already exported from dist/frontmatter.mjs) so an
  // extract lands with the "## Executive Summary" preamble the TS store_memory
  // path enforces. Pre-fix the hook built the body as a raw `\n${content}` and
  // skipped the normalization, so extracts without the header were inconsistent
  // with the rest of the vault. Pass content WITHOUT the header and assert the
  // written file gains exactly one.
  it('8.2: applies withExecutiveSummary to content lacking the header', () => {
    runMjs([JSON.stringify({
      title: 'Exec Summary Probe',
      content: 'raw body with no header',
      tags: ['exec-probe'],
      category: 'knowledge',
    })]);
    const file = path.join(vault, 'knowledge', 'exec-summary-probe.md');
    const raw = fs.readFileSync(file, 'utf8');
    const headers = raw.match(/^## Executive Summary$/gm) ?? [];
    expect(headers.length).toBe(1);
    // The body (after the closing ---) must start with the header, then the
    // original content — withExecutiveSummary prepended, not appended.
    expect(raw).toContain('## Executive Summary\n\nraw body with no header');
  });
}, 60000);