// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';

// Automatic install of the optional vector deps on boot (a `claude plugin update`
// version dir has no node_modules). The default __installImpl is a no-op under
// NODE_ENV=test; each test injects a fake so no npm runs.

describe('vectorStore — autoInstallVectorDeps', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('does nothing when opted out', async () => {
    const vs = await import('../vectorStore.js');
    const impl = vi.fn(async () => ({ attempted: true, ok: true }));
    vs.__testsSetInstallImpl(impl);
    expect(await vs.autoInstallVectorDeps(false, async () => true)).toBe(false);
    expect(impl).not.toHaveBeenCalled();
  });

  it('returns false silently when nothing needed installing', async () => {
    const vs = await import('../vectorStore.js');
    const { errors } = await import('../state.js');
    vs.__testsSetInstallImpl(async () => ({ attempted: false, ok: false }));
    expect(await vs.autoInstallVectorDeps(true, async () => false)).toBe(false);
    expect(errors).toHaveLength(0);
  });

  it('returns true when the install ran and the deps now load, and runs once per process', async () => {
    const vs = await import('../vectorStore.js');
    const impl = vi.fn(async () => ({ attempted: true, ok: true }));
    vs.__testsSetInstallImpl(impl);
    expect(await vs.autoInstallVectorDeps(true, async () => true)).toBe(true);
    expect(await vs.autoInstallVectorDeps(true, async () => true)).toBe(false);
    expect(impl).toHaveBeenCalledTimes(1);
  });

  it('records an actionable error when npm fails', async () => {
    const vs = await import('../vectorStore.js');
    const { errors } = await import('../state.js');
    vs.__testsSetInstallImpl(async () => ({ attempted: true, ok: false, detail: 'exit 1: ENOTFOUND' }));
    expect(await vs.autoInstallVectorDeps(true, async () => false)).toBe(false);
    const msg = errors.map((e) => e.msg).join('\n');
    expect(msg).toMatch(/npm install failed \(exit 1: ENOTFOUND\)/);
    expect(msg).toMatch(/npm install --no-save --omit=dev @huggingface\/transformers better-sqlite3 sqlite-vec/);
  });

  it('does not trust npm exit 0 when the deps still fail to load', async () => {
    const vs = await import('../vectorStore.js');
    const { errors } = await import('../state.js');
    vs.__testsSetInstallImpl(async () => ({ attempted: true, ok: true }));
    expect(await vs.autoInstallVectorDeps(true, async () => false)).toBe(false);
    expect(errors.map((e) => e.msg).join('\n')).toMatch(/npm exited 0 but they still fail to load/);
  });

  it('missingVectorDeps lists the packages absent from node_modules', async () => {
    const vs = await import('../vectorStore.js');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-autoinstall-'));
    try {
      expect(vs.missingVectorDeps(root)).toEqual(['@huggingface/transformers', 'better-sqlite3', 'sqlite-vec']);
      fs.mkdirSync(path.join(root, 'node_modules', '@huggingface', 'transformers'), { recursive: true });
      fs.mkdirSync(path.join(root, 'node_modules', 'sqlite-vec'), { recursive: true });
      expect(vs.missingVectorDeps(root)).toEqual(['better-sqlite3']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
