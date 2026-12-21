// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';

// Tests the REAL hooks/scripts/sync-org-memory.sh plumbing (#2 fix): it must read the
// PostToolUse JSON from STDIN (not argv), extract `key` from tool_response (handling the
// raw content array shape [{"type":"text",text:"<json>"}] that Claude Code actually
// delivers, the MCP envelope shape {content:[{type:"text",text:"<json>"}]}, AND the
// unwrapped {key:...} shape), fall back to tool_input.key when the response carries
// none, and pass --delete when the tool is delete_memory. We run the real .sh against a
// fake plugin tree with a stub .mjs that records its argv, isolating the hook's parsing
// logic from the real git sync.

const REAL_SH = path.resolve(__dirname, '..', '..', 'hooks', 'scripts', 'sync-org-memory.sh');
// sync-org-memory.sh now sources _resolve-node.sh (nvm/stripped-PATH-safe node resolver,
// mirroring statusline.sh) — the fake tree must mirror the real layout or `set -e` aborts
// the script on the missing source. See finding #1 in review-fix.tmp.
const REAL_HELPER = path.resolve(__dirname, '..', '..', 'hooks', 'scripts', '_resolve-node.sh');

// Stub .mjs: records process.argv.slice(2) (the key + optional --delete) to a file named
// by TR_HOOK_ARGS_FILE. Lets us assert exactly what the hook invoked without running git.
const STUB_MJS = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argsFile = process.env.TR_HOOK_ARGS_FILE;
if (argsFile) {
  fs.mkdirSync(path.dirname(argsFile), { recursive: true });
  fs.writeFileSync(argsFile, process.argv.slice(2).join('\\n'));
}
console.log('stub-synced ' + process.argv[2]);
process.exit(0);
`;

function has(bin: string): boolean {
  return spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
}
// The hook parses its stdin JSON via `node` (ported from python3), so the only
// runtime deps are bash + flock + node — NOT python3. Requiring python3 here
// would wrongly skip the test on python3-less systems, where the hook now works.
const OK = has('bash') && has('flock') && has('node');

let fakeRoot: string;
let tmpHome: string;
let prevHome: string | undefined;
let argsFile: string;
let shPath: string;

function runHook(json: string): { stdout: string; status: number | null } {
  // Wipe the args file first so a stale write from a prior test can't masquerade as this
  // run's output (the backgrounded node writes ~instantly, but the .sh exits before it
  // finishes, so waitForArgs polls for the FRESH write).
  fs.rmSync(argsFile, { force: true });
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: tmpHome, TR_HOOK_ARGS_FILE: argsFile };
  const r = spawnSync('bash', [shPath], { encoding: 'utf8', input: json, env, stdio: ['pipe', 'pipe', 'pipe'] });
  return { stdout: r.stdout ?? '', status: r.status };
}

async function waitForArgs(timeoutMs = 4000): Promise<{ key: string; delete: boolean; force: boolean } | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(argsFile)) {
      const raw = fs.readFileSync(argsFile, 'utf8').trim();
      if (raw) {
        const parts = raw.split('\n');
        return { key: parts[0] ?? '', delete: parts.includes('--delete'), force: parts.includes('--force') };
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return null;
}

const suite = OK ? describe : describe.skip;

suite('sync-org-memory.sh hook plumbing (#2: stdin parse + --delete routing)', () => {
  beforeAll(() => {
    prevHome = process.env.HOME;
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-hook-'));
    fakeRoot = path.join(tmpHome, 'fake-plugin');
    argsFile = path.join(tmpHome, 'args.txt');
    shPath = path.join(fakeRoot, 'hooks', 'scripts', 'sync-org-memory.sh');

    // Fake plugin tree mirroring the layout the .sh resolves via BASH_SOURCE/../..
    fs.mkdirSync(path.join(fakeRoot, 'hooks', 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(fakeRoot, 'scripts'), { recursive: true });
    fs.copyFileSync(REAL_SH, shPath);
    fs.chmodSync(shPath, 0o755);
    // Mirror the real scripts/ layout: the .sh sources _resolve-node.sh from its own dir.
    const helperPath = path.join(fakeRoot, 'hooks', 'scripts', '_resolve-node.sh');
    fs.copyFileSync(REAL_HELPER, helperPath);
    fs.chmodSync(helperPath, 0o755);
    // ...and _resolve-data-dir.sh (3.0 rename), which runs scripts/data-dir.mjs only when a
    // legacy ~/.total-recall is present (never here), so the real helper is copied alone.
    fs.copyFileSync(path.resolve(__dirname, '..', '..', 'hooks', 'scripts', '_resolve-data-dir.sh'),
      path.join(fakeRoot, 'hooks', 'scripts', '_resolve-data-dir.sh'));
    fs.writeFileSync(path.join(fakeRoot, 'scripts', 'sync-org-memory.mjs'), STUB_MJS);
    // The .sh backgrounds build-memory-index.sh; keep it a harmless no-op.
    const bmi = path.join(fakeRoot, 'hooks', 'scripts', 'build-memory-index.sh');
    fs.writeFileSync(bmi, '#!/usr/bin/env bash\nexit 0\n');
    fs.chmodSync(bmi, 0o755);
  }, 10000);

  afterAll(() => {
    process.env.HOME = prevHome;
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  // F4: .sync.log lines carry a UTC timestamp and the log stays bounded.
  it('F4: worker output in .sync.log is timestamped, and the log is capped at 1,000 lines', async () => {
    const logPath = path.join(tmpHome, '.aide-memoire-ai', 'org', '.sync.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, Array.from({ length: 1500 }, (_, i) => `old ${i}`).join('\n') + '\n');
    const r = runHook(JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'X', content: '...', tags: ['org'] },
      tool_response: [{ type: 'text', text: JSON.stringify({ key: 'org/architecture/f4' }) }],
    }));
    expect(r.status).toBe(0);
    const deadline = Date.now() + 4000;
    let lines: string[] = [];
    while (Date.now() < deadline) {
      lines = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean);
      if (lines.some((l) => l.includes('stub-synced'))) break;
      await new Promise((res) => setTimeout(res, 30));
    }
    expect(lines.length).toBeLessThanOrEqual(1001);
    expect(lines.find((l) => l.includes('stub-synced'))).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ stub-synced org\/architecture\/f4$/);
    expect(lines).not.toContain('old 0');
  });

  it('extracts key from an MCP-envelope tool_response and syncs without --delete', async () => {
    const json = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'X', content: '...', tags: ['org'] },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'org/architecture/foo', message: 'stored' }) }] },
    });
    const r = runHook(json);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.key).toBe('org/architecture/foo');
    expect(args!.delete).toBe(false);
  });

  it('extracts key from a RAW-ARRAY tool_response (the shape Claude Code PostToolUse actually delivers)', async () => {
    // Production shape: Claude Code delivers tool_response as a bare content array
    // [{type:"text",text:"<json>"}] with NO {content:[...]} envelope. The original
    // parser gated extraction on `!Array.isArray(resp)`, so this shape skipped the
    // loop, KEY stayed empty, the -z guard fired, and org sync was a silent no-op
    // on EVERY real store/update/delete. The envelope-shaped tests above passed, so
    // the gap was invisible. Also exercise pretty-printed (multi-line) JSON text,
    // which is what the real CC payload uses.
    const json = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__plugin_aide-memoire-ai_aide-memoire-ai__store_memory',
      tool_input: { title: 'Y', content: '...', tags: ['org'] },
      tool_response: [{ type: 'text', text: JSON.stringify({ key: 'org/architecture/raw-array', message: 'stored' }, null, 2) }],
    });
    const r = runHook(json);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.key).toBe('org/architecture/raw-array');
    expect(args!.delete).toBe(false);
  });

  it('passes --delete when the tool is delete_memory', async () => {
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__delete_memory',
      tool_input: { key: 'org/architecture/bar' },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'org/architecture/bar', message: 'Memory deleted.' }) }] },
    });
    runHook(json);
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.key).toBe('org/architecture/bar');
    expect(args!.delete).toBe(true);
  });

  it('forwards --force when delete_memory was called with force=true (no-prune teardown)', async () => {
    // A deliberate no-prune teardown (delete_memory force=true) must reach the .mjs
    // WITH --force, or the .mjs delete guard would refuse the very delete the user
    // authorized. The hook serializes tool_input.force (boolean) onto the \x1f
    // third field and appends --force only when it is true.
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__delete_memory',
      tool_input: { key: 'org/decisions/adr-1', force: true },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'org/decisions/adr-1', message: 'Memory deleted.' }) }] },
    });
    runHook(json);
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.key).toBe('org/decisions/adr-1');
    expect(args!.delete).toBe(true);
    expect(args!.force).toBe(true);
  });

  it('does NOT forward --force when force is absent (refused delete stays force-less)', async () => {
    // The bypass direction: a refused (force-less) delete_memory must reach the .mjs
    // WITHOUT --force, so the .mjs no-prune guard fires. If the hook ever defaulted
    // force on, immortal org memories would be silently removed + pushed.
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__delete_memory',
      tool_input: { key: 'org/decisions/adr-2' },
      tool_response: { content: [{ type: 'text', text: 'deleted' }] },
    });
    runHook(json);
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.delete).toBe(true);
    expect(args!.force).toBe(false);
  });

  it('handles an unwrapped tool_response object (no MCP content envelope)', async () => {
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__update_memory',
      tool_response: { key: 'org/architecture/baz', message: 'updated' },
    });
    runHook(json);
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.key).toBe('org/architecture/baz');
    expect(args!.delete).toBe(false);
  });

  it('falls back to tool_input.key when the response carries no key', async () => {
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__delete_memory',
      tool_input: { key: 'org/architecture/qux' },
      tool_response: { content: [{ type: 'text', text: 'deleted' }] },
    });
    runHook(json);
    const args = await waitForArgs();
    expect(args).not.toBeNull();
    expect(args!.key).toBe('org/architecture/qux');
    expect(args!.delete).toBe(true);
  });

  it('does not consult the old "tool_result" field (regression guard)', async () => {
    // The old hook read a nonexistent "tool_result" field. With no tool_response and no
    // tool_input.key, the new hook must find nothing and short-circuit — proving it
    // depends on stdin + tool_response/tool_input, not the old field name.
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_result: { key: 'org/architecture/phantom' },
    });
    const r = runHook(json);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    const args = await waitForArgs(1500);
    expect(args).toBeNull();
  });

  it('[TR-C4] accepts camelCase host payloads (toolName/toolResponse/toolInput)', async () => {
    const r = runHook(JSON.stringify({
      toolName: 'aide-memoire-ai_store_memory',
      toolResponse: [{ type: 'text', text: JSON.stringify({ key: 'org/knowledge/camel' }) }],
    }));
    expect(r.status).toBe(0);
    expect((await waitForArgs())?.key).toBe('org/knowledge/camel');
  });

  it('[TR-C4] accepts a JSON-string tool response and camelCase toolInput.force', async () => {
    const r = runHook(JSON.stringify({
      toolName: 'mcp_aide-memoire-ai_delete_memory',
      toolInput: { key: 'org/knowledge/gone', force: true },
      toolResponse: 'not json',
    }));
    expect(r.status).toBe(0);
    const args = await waitForArgs();
    expect(args).toMatchObject({ key: 'org/knowledge/gone', delete: true, force: true });
  });

  it('[TR-C4] ignores a foreign tool even when it carries an org key (matcher-less hosts)', async () => {
    const r = runHook(JSON.stringify({
      tool_name: 'mcp__other__recall_memory',
      tool_response: { key: 'org/knowledge/read-only' },
    }));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(await waitForArgs(1500)).toBeNull();
  });

  describe('orgSync mode (ADR orgSync hook | server)', () => {
    const orgStore = JSON.stringify({
      tool_name: 'mcp__plugin_aide-memoire-ai_aide-memoire-ai__store_memory',
      tool_input: { title: 'X' },
      tool_response: { key: 'org/architecture/mode' },
    });
    const setMode = (mode?: string) => {
      fs.mkdirSync(path.join(tmpHome, '.aide-memoire-ai'), { recursive: true });
      fs.writeFileSync(path.join(tmpHome, '.aide-memoire-ai', 'config.json'), JSON.stringify(mode ? { orgSync: mode } : {}));
    };
    afterAll(() => fs.rmSync(path.join(tmpHome, '.aide-memoire-ai', 'config.json'), { force: true }));

    it('hook mode (default) pushes an org write', async () => {
      setMode();
      expect(runHook(orgStore).status).toBe(0);
      expect((await waitForArgs())?.key).toBe('org/architecture/mode');
    });

    it('server mode: the PostToolUse hook does nothing for an org key, so there is no double push', async () => {
      setMode('server');
      const r = runHook(orgStore);
      expect(r.status).toBe(0);
      expect(r.stdout.trim()).toBe('{"continue":true}');
      expect(await waitForArgs(1500)).toBeNull();
    });

    it('server mode: the server-started run (ORG_SYNC_FROM_SERVER=1) pushes', async () => {
      setMode('server');
      fs.rmSync(argsFile, { force: true });
      const env = { ...process.env, HOME: tmpHome, TR_HOOK_ARGS_FILE: argsFile, ORG_SYNC_FROM_SERVER: '1' };
      spawnSync('bash', [shPath], { encoding: 'utf8', input: orgStore, env });
      expect((await waitForArgs())?.key).toBe('org/architecture/mode');
    });
  });

  it('short-circuits and still returns continue when no key can be extracted', async () => {
    const json = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'X' },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ message: 'stored' }) }] },
    });
    const r = runHook(json);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    const args = await waitForArgs(1500);
    expect(args).toBeNull();
  });

  it('does NOT spawn the cjs git sync for a personal (non-org/) key (C1)', async () => {
    // A personal store returns a key NOT prefixed with org/; the hook must skip the
    // cjs org-vault sync entirely (it still rebuilds the cache, but the stub args
    // file proves the cjs was never invoked for this key).
    const json = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'Personal', content: '...', tags: [] },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'knowledge/personal-note', message: 'stored' }) }] },
    });
    const r = runHook(json);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    const args = await waitForArgs(1500);
    expect(args).toBeNull();
  });

  it('coalesces multiple org sync requests into a single worker session (G11)', async () => {
    // Use an append stub so we can see every key the worker actually processed.
    const coalesceArgsFile = path.join(tmpHome, 'coalesce-args.txt');
    const appendStub = `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const argsFile = process.env.TR_COALESCE_ARGS_FILE;
if (argsFile) {
  fs.mkdirSync(path.dirname(argsFile), { recursive: true });
  const argv = process.argv.slice(2);
  const key = argv[0] || '';
  const del = argv.includes('--delete') ? '1' : '0';
  const force = argv.includes('--force') ? '1' : '0';
  fs.appendFileSync(argsFile, [key, del, force].join('|') + '\\n');
}
process.exit(0);
`;
    const stubPath = path.join(fakeRoot, 'scripts', 'sync-org-memory.mjs');
    fs.writeFileSync(stubPath, appendStub);
    fs.chmodSync(stubPath, 0o755);

    const envBase = { ...process.env, HOME: tmpHome, TR_COALESCE_ARGS_FILE: coalesceArgsFile };
    const runCoalesceHook = (json: string, clear = false) => {
      if (clear) fs.rmSync(coalesceArgsFile, { force: true });
      return spawnSync('bash', [shPath], { encoding: 'utf8', input: json, env: envBase, stdio: ['pipe', 'pipe', 'pipe'] });
    };
    const waitForKeys = async (keys: string[], timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(coalesceArgsFile)) {
          const raw = fs.readFileSync(coalesceArgsFile, 'utf8').trim();
          const lines = raw ? raw.split('\n') : [];
          if (keys.every((k) => lines.some((l) => l.startsWith(k + '|')))) return lines;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    };

    const jsonA = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'A', content: '...', tags: ['org'] },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'org/coalesce/a', message: 'stored' }) }] },
    });
    const jsonB = JSON.stringify({
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'B', content: '...', tags: ['org'] },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'org/coalesce/b', message: 'stored' }) }] },
    });

    const rA = runCoalesceHook(jsonA, true);
    expect(rA.status).toBe(0);
    expect(rA.stdout.trim()).toBe('{"continue":true}');
    const linesA = await waitForKeys(['org/coalesce/a']);
    expect(linesA).not.toBeNull();

    const rB = runCoalesceHook(jsonB);
    expect(rB.status).toBe(0);
    expect(rB.stdout.trim()).toBe('{"continue":true}');
    const linesB = await waitForKeys(['org/coalesce/a', 'org/coalesce/b']);
    expect(linesB).not.toBeNull();

    const keys = linesB!.map((l) => l.split('|')[0]);
    expect(keys).toContain('org/coalesce/a');
    expect(keys).toContain('org/coalesce/b');

    // Give the worker time to finish before restoring the original overwrite stub.
    await new Promise((r) => setTimeout(r, 200));
    fs.writeFileSync(stubPath, STUB_MJS);
    fs.chmodSync(stubPath, 0o755);
  }, 10000);

  it('[TR-W5] leaves the failed job in the queue for retry when the sync stub fails (4.2)', async () => {
    // 4.2 (REVIEW 1.6): drain_queue must rm the job only AFTER a successful sync.
    // The old code did `rm -f` then ran the sync, so a failed push (network/auth
    // down) permanently dropped the org memory with no retry. With a failing
    // stub (exit 1), run_queued_sync returns non-zero, drain_queue logs + returns
    // 1 (instead of rm), and start_worker breaks — the job file survives for the
    // next PostToolUse org write to retry. Assert the job is NOT removed and
    // still carries our key.
    const failStub = `#!/usr/bin/env node
process.exit(1);
`;
    const stubPath = path.join(fakeRoot, 'scripts', 'sync-org-memory.mjs');
    fs.writeFileSync(stubPath, failStub);
    fs.chmodSync(stubPath, 0o755);
    const queueDir = path.join(tmpHome, '.aide-memoire-ai', 'org', '.sync-queue');
    fs.rmSync(queueDir, { recursive: true, force: true });

    const json = JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__aide-memoire-ai__store_memory',
      tool_input: { title: 'F', content: '...', tags: ['org'] },
      tool_response: { content: [{ type: 'text', text: JSON.stringify({ key: 'org/retry/fail', message: 'stored' }) }] },
    });
    const r = runHook(json);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');

    // Wait for the worker to create the job file (mv into the queue) and attempt
    // the failing drain. The stub exits instantly, so drain_queue returns 1 and
    // start_worker breaks — leaving the job in place.
    const deadline = Date.now() + 4000;
    let jobFiles: string[] = [];
    while (Date.now() < deadline) {
      jobFiles = fs.existsSync(queueDir) ? fs.readdirSync(queueDir) : [];
      if (jobFiles.length > 0) break;
      await new Promise((res) => setTimeout(res, 20));
    }
    expect(jobFiles.length).toBeGreaterThan(0);
    // Give the worker time to run drain_queue (stub exits instantly) and hit the
    // failure branch. If 4.2 regressed to rm-before-sync, the job would be gone.
    await new Promise((res) => setTimeout(res, 400));
    const jobFilesAfter = fs.existsSync(queueDir) ? fs.readdirSync(queueDir) : [];
    expect(jobFilesAfter.length).toBeGreaterThan(0);
    // The surviving job must be OUR job (carries the org/ key), not a stale file.
    const jobName = jobFilesAfter[0]!;
    const jobPath = path.join(queueDir, jobName);
    const content = fs.readFileSync(jobPath, 'utf8');
    expect(content).toContain('org/retry/fail');

    // Restore the original overwrite stub for subsequent tests.
    fs.writeFileSync(stubPath, STUB_MJS);
    fs.chmodSync(stubPath, 0o755);
  }, 10000);
}, 60000);