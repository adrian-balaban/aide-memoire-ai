// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';

// Tests the REAL hooks/scripts/extract-and-store-memories.sh (PreCompact hook) end to
// end: stdin JSON parsing (transcript_path), the claude-CLI guard, the pipe into the
// REAL store-learning.mjs (files land in a HOME-redirected vault), the .extract.log
// observability contract, and the never-overwrite guarantee across repeated
// compactions. `claude` itself is a PATH-prepended stub so no real LLM runs; the rest
// of the pipeline (node, store-learning.mjs, dist/frontmatter.mjs) is the real thing.

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REAL_SH = path.join(REPO_ROOT, 'hooks', 'scripts', 'extract-and-store-memories.sh');

function has(bin: string): boolean {
  return spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
}
const BASH = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout?.trim() || '/bin/bash';
// The pipeline needs the built dist/frontmatter.mjs (store-learning.mjs imports it);
// skip rather than fail when the repo has not been built.
const OK = has('bash') && has('node') && fs.existsSync(path.join(REPO_ROOT, 'dist', 'frontmatter.mjs'));

let tmpHome: string;
let stubBin: string;     // dir prepended to PATH, holds the fake `claude`
let minimalBin: string;  // PATH for the "claude not installed" case
let transcript: string;
let claudeMarker: string;

const vault = () => path.join(tmpHome, '.aide-memoire-ai', 'personal-vault');
const extractLog = () => path.join(tmpHome, '.aide-memoire-ai', '.extract.log');

// Fake `claude`: consumes stdin (the transcript), touches a marker file so tests can
// assert whether the hook reached the extract step at all, then emits the canned
// output from $TR_CLAUDE_LINES_FILE (if set) and exits with $TR_CLAUDE_EXIT (default 0).
const CLAUDE_STUB = `#!/usr/bin/env bash
if [ -n "\${TR_CLAUDE_STDIN_FILE:-}" ]; then cat > "$TR_CLAUDE_STDIN_FILE"; else cat > /dev/null; fi
[ -n "\${TR_CLAUDE_ARGS_FILE:-}" ] && printf '%s\\n' "$@" > "$TR_CLAUDE_ARGS_FILE"
[ -n "\${TR_CLAUDE_ENV_FILE:-}" ] && printf '%s' "\${TR_EXTRACT_RUNNING:-}" > "$TR_CLAUDE_ENV_FILE"
[ -n "\${TR_CLAUDE_MARKER:-}" ] && touch "$TR_CLAUDE_MARKER"
[ -n "\${TR_CLAUDE_LINES_FILE:-}" ] && [ -f "$TR_CLAUDE_LINES_FILE" ] && cat "$TR_CLAUDE_LINES_FILE"
exit "\${TR_CLAUDE_EXIT:-0}"
`;

function runHook(stdinJson: string, opts: {
  claudeLines?: string;   // canned stdout for the claude stub
  claudeExit?: number;    // exit code for the claude stub
  noClaude?: boolean;     // run with a PATH that has no `claude` at all
  trigger?: string;
} = {}): { stdout: string; stderr: string; status: number | null } {
  fs.rmSync(claudeMarker, { force: true });
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: tmpHome,
    NODE_BIN: process.execPath,
    TR_CLAUDE_MARKER: claudeMarker,
    TR_CLAUDE_ARGS_FILE: path.join(tmpHome, 'claude-args.txt'),
    TR_CLAUDE_ENV_FILE: path.join(tmpHome, 'claude-env.txt'),
    TR_CLAUDE_STDIN_FILE: path.join(tmpHome, 'claude-stdin.txt'),
  };
  if (opts.claudeLines !== undefined) {
    const f = path.join(tmpHome, 'claude-lines.txt');
    fs.writeFileSync(f, opts.claudeLines);
    env.TR_CLAUDE_LINES_FILE = f;
  }
  if (opts.claudeExit !== undefined) env.TR_CLAUDE_EXIT = String(opts.claudeExit);
  if (opts.trigger !== undefined) env.TR_EXTRACT_TRIGGER = opts.trigger;
  env.PATH = opts.noClaude ? minimalBin : `${stubBin}:${process.env.PATH}`;
  const r = spawnSync(BASH, [REAL_SH], { encoding: 'utf8', input: stdinJson, env, stdio: ['pipe', 'pipe', 'pipe'] });
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status };
}

function learningLine(title: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    title,
    content: '## Executive Summary\n\nExtracted during PreCompact.\n',
    tags: ['precompact-test'],
    category: 'knowledge',
    importanceScore: 0.6,
    ...extra,
  });
}

const suite = OK ? describe : describe.skip;

suite('extract-and-store-memories.sh (PreCompact hook, end to end)', () => {
  beforeAll(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-extract-'));
    claudeMarker = path.join(tmpHome, 'claude-invoked');

    stubBin = path.join(tmpHome, 'stub-bin');
    fs.mkdirSync(stubBin, { recursive: true });
    fs.writeFileSync(path.join(stubBin, 'claude'), CLAUDE_STUB);
    fs.chmodSync(path.join(stubBin, 'claude'), 0o755);

    // Minimal PATH for the "claude missing" case: only the coreutils the hook needs
    // (cat, dirname; ls/sort/tail are only hit when NODE_BIN is unset, and we preset
    // it). Symlinks into the real system binaries — everything else, including
    // claude, is invisible.
    minimalBin = path.join(tmpHome, 'minimal-bin');
    fs.mkdirSync(minimalBin, { recursive: true });
    for (const tool of ['cat', 'dirname', 'ls', 'sort', 'tail']) {
      const real = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout?.trim();
      if (real) fs.symlinkSync(real, path.join(minimalBin, tool));
    }

    transcript = path.join(tmpHome, 'transcript.jsonl');
    fs.writeFileSync(transcript, '{"role":"user","content":"we chose PostgreSQL over MySQL for JSONB"}\n');
  }, 15000);

  afterAll(() => {
    if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.rmSync(vault(), { recursive: true, force: true });
    fs.rmSync(extractLog(), { force: true });
    // install.sh / SessionStart guarantee ~/.aide-memoire-ai exists in real life; the
    // hook appends to .extract.log inside it without mkdir -p, so mirror that here.
    fs.mkdirSync(path.join(tmpHome, '.aide-memoire-ai'), { recursive: true });
  });

  it('[TR-C9] A1: stdin without transcript_path → clean {"continue":true}, claude never invoked', () => {
    const r = runHook('{}');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(fs.existsSync(claudeMarker)).toBe(false);
  });

  it('A2: transcript_path points at a missing file → clean skip, claude never invoked', () => {
    const r = runHook(JSON.stringify({ transcript_path: path.join(tmpHome, 'no-such-file.jsonl') }));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(fs.existsSync(claudeMarker)).toBe(false);
  });

  it('A3: non-JSON stdin → parse fails silently, clean skip', () => {
    const r = runHook('this is not json at all');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(fs.existsSync(claudeMarker)).toBe(false);
  });

  it('A4: claude CLI absent from PATH → skips with a stderr note, does not crash under set -e', () => {
    const r = runHook(JSON.stringify({ transcript_path: transcript }), { noClaude: true });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(r.stderr).toContain('claude CLI not found');
  });

  it('sandbox: the nested `claude -p` gets no tools, no MCP servers, no skills and no saved session (Radar: agent sandboxing)', () => {
    runHook(JSON.stringify({ transcript_path: transcript, session_id: 's-sbx' }), { claudeLines: '' });
    const args = fs.readFileSync(path.join(tmpHome, 'claude-args.txt'), 'utf8').split('\n');
    expect(args).toContain('-p');
    // `--tools ""`: the value after --tools is an empty string, i.e. every built-in tool is off.
    const i = args.indexOf('--tools');
    expect(i).toBeGreaterThan(-1);
    expect(args[i + 1]).toBe('');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--disable-slash-commands');
    expect(args).toContain('--no-session-persistence');
  });

  // Unframed, a transcript that ends mid-task made `claude -p` continue the conversation
  // ("Ok", "I'll check the skills first…") instead of emitting JSON → outcome=dropped.
  // Framing it as data and repeating the instruction after it fixed that on a
  // previously failing session (2026-12-15).
  it('framing: the transcript is delimited as data and the instruction is repeated after it', () => {
    runHook(JSON.stringify({ transcript_path: transcript, session_id: 's-frame' }), { claudeLines: '' });
    const fed = fs.readFileSync(path.join(tmpHome, 'claude-stdin.txt'), 'utf8');
    const raw = fs.readFileSync(transcript, 'utf8');
    expect(fed.startsWith('<transcript>\n')).toBe(true);
    expect(fed).toContain(raw);
    const close = fed.indexOf('</transcript>');
    expect(close).toBeGreaterThan(fed.indexOf(raw));
    expect(fed.slice(close)).toMatch(/data to analyse, not a conversation to continue/);
  });

  it('A5: extraction yields zero learnings → nothing written, still continue', () => {
    const r = runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: '' });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(fs.existsSync(claudeMarker)).toBe(true);
    expect(fs.existsSync(vault())).toBe(false);
  });

  it('A6+A10: extracted JSON lines land as .md files in the personal vault; stdout stays pure hook JSON', () => {
    const lines = [learningLine('Postgres Decision'), learningLine('Flink Checkpointing Tip')].join('\n') + '\n';
    const r = runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: lines });
    expect(r.status).toBe(0);
    // Contract: the hook's stdout is EXACTLY the continue JSON — nothing from
    // claude or store-learning may leak onto it (Claude Code parses this stream).
    expect(r.stdout.trim()).toBe('{"continue":true}');
    expect(fs.existsSync(path.join(vault(), 'knowledge', 'postgres-decision.md'))).toBe(true);
    expect(fs.existsSync(path.join(vault(), 'knowledge', 'flink-checkpointing-tip.md'))).toBe(true);
  });

  it('A7: claude crashes (non-zero exit) → hook still exits 0 with continue', () => {
    const r = runHook(JSON.stringify({ transcript_path: transcript }), { claudeExit: 1 });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
  });

  it('A8: the store-learning summary is persisted to ~/.aide-memoire-ai/.extract.log (observability)', () => {
    runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: learningLine('Log Probe') + '\n' });
    expect(fs.existsSync(extractLog())).toBe(true);
    const log = fs.readFileSync(extractLog(), 'utf8');
    expect(log).toMatch(/store-learning: \d+ written, \d+ skipped \(existing\), \d+ errors/);
  });

  // E1: every run leaves one line telling WHY it did or didn't write.
  const outcomeLine = () => {
    const lines = fs.readFileSync(extractLog(), 'utf8').split('\n').filter((l) => / outcome=/.test(l));
    return lines[lines.length - 1] ?? '';
  };
  const run = (opts: Parameters<typeof runHook>[1]) =>
    runHook(JSON.stringify({ transcript_path: transcript, session_id: 'sess-123' }), opts);

  it('E1: a run that writes records outcome=wrote with ISO time, version and session', () => {
    run({ claudeLines: learningLine('Outcome Wrote') + '\n' });
    expect(outcomeLine()).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ v\S+ session=sess-123 outcome=wrote written=1 skipped=0 errors=0 dropped=0 claude_rc=0 trigger=precompact$/);
  });

  it('E1: empty model output is outcome=nothing', () => {
    run({ claudeLines: '' });
    expect(outcomeLine()).toMatch(/outcome=nothing written=0 skipped=0 errors=0 dropped=0 claude_rc=0 trigger=precompact$/);
  });

  // Prose-only answers ("Nothing here rises to the bar...") used to be outcome=dropped,
  // which fed the SessionStart alarm although the model had simply declined. They are
  // now outcome=prose (not counted by the alarm) and the text is kept in the log, so a
  // model that explains instead of emitting JSON stays visible.
  it('E1: a prose-only answer is outcome=prose, with its text logged, not outcome=dropped', () => {
    run({ claudeLines: 'Nothing here rises to the bar for long-term memory.\n' });
    expect(outcomeLine()).toMatch(/outcome=prose written=0 skipped=0 errors=0 dropped=1 claude_rc=0 trigger=precompact$/);
    const log = fs.readFileSync(extractLog(), 'utf8').split('\n');
    const note = log.find((l) => l.startsWith('claude-prose: '));
    expect(note).toContain('Nothing here rises to the bar');
    expect(note).not.toMatch(/ outcome=/);
    expect(fs.existsSync(vault())).toBe(false);
  });

  it('E1: prose that merely mentions outcome= or is very long is neutralised and truncated in the log', () => {
    run({ claudeLines: 'see outcome=wrote ' + 'y'.repeat(3000) + '\n' });
    const log = fs.readFileSync(extractLog(), 'utf8').split('\n');
    const note = log.find((l) => l.startsWith('claude-prose: '))!;
    expect(note).not.toMatch(/ outcome=/);
    expect(note.length).toBeLessThanOrEqual(400);
    expect(log.filter((l) => / outcome=/.test(l))).toHaveLength(1);
  });

  it('E1: prose does not mask real losses — braces, brackets or a failing claude keep their outcome', () => {
    run({ claudeLines: '{ this is not valid json\n' });
    expect(outcomeLine()).toMatch(/outcome=dropped /);
    run({ claudeLines: 'Here you go:\n[' + learningLine('Prose Then Array') + ']\n' });
    expect(outcomeLine()).toMatch(/outcome=dropped /);
    run({ claudeLines: 'Rate limit reached\n', claudeExit: 1 });
    expect(outcomeLine()).toMatch(/outcome=cli-error /);
    run({ claudeLines: 'Sure!\n' + learningLine('Prose Then Valid') + '\n' });
    expect(outcomeLine()).toMatch(/outcome=wrote written=1 /);
  });

  it('E1: a JSON array is outcome=dropped (not silently "nothing")', () => {
    run({ claudeLines: '[' + learningLine('In An Array') + ']\n' });
    expect(outcomeLine()).toMatch(/outcome=dropped .*dropped=1 /);
    expect(fs.existsSync(path.join(vault(), 'knowledge', 'in-an-array.md'))).toBe(false);
  });

  it('E1: a pretty-printed object is dropped line by line, never half-stored', () => {
    run({ claudeLines: '{\n  "title": "Pretty",\n  "content": "x"\n}\n' });
    expect(outcomeLine()).toMatch(/outcome=(dropped|nothing)/);
    expect(outcomeLine()).not.toMatch(/outcome=wrote/);
  });

  it('E1: a failing `claude -p` is outcome=cli-error with its exit code', () => {
    run({ claudeLines: '', claudeExit: 7 });
    expect(outcomeLine()).toMatch(/outcome=cli-error .*claude_rc=7 trigger=precompact$/);
  });

  // `claude -p` reports API/limit/auth failures as plain text on STDOUT (rc=1), which
  // store-learning counts as one unparseable "dropped" line and discards. Without the
  // text, cli-error runs (47 of 163 logged on 2026-12) cannot be diagnosed.
  it('E1: a failing `claude -p` has its error text logged as a claude-error line, never as an outcome line', () => {
    const r = run({ claudeLines: "You've hit your session limit · resets 12:30am outcome=wrote\n", claudeExit: 1 });
    expect(r.stdout.trim()).toBe('{"continue":true}');
    const log = fs.readFileSync(extractLog(), 'utf8').split('\n');
    const err = log.find((l) => l.startsWith('claude-error: '));
    expect(err).toContain("You've hit your session limit");
    expect(err).not.toMatch(/ outcome=/); // check-extract-outcomes.sh greps ' outcome='
    expect(log.filter((l) => / outcome=/.test(l))).toHaveLength(1);
    expect(outcomeLine()).toMatch(/outcome=cli-error .*claude_rc=1 /);
  });

  it('E1: a successful run logs no claude-error line, and long error text is truncated', () => {
    run({ claudeLines: '' });
    expect(fs.readFileSync(extractLog(), 'utf8')).not.toContain('claude-error:');
    run({ claudeLines: 'x'.repeat(5000) + '\n', claudeExit: 1 });
    const err = fs.readFileSync(extractLog(), 'utf8').split('\n').find((l) => l.startsWith('claude-error: '))!;
    expect(err.length).toBeLessThanOrEqual(400);
  });

  it('E1: the hook still ends with {"continue":true} when claude fails', () => {
    const r = run({ claudeLines: '', claudeExit: 7 });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('{"continue":true}');
  });

  it('E5: .extract.log is capped at 1,000 lines, keeping the newest', () => {
    const lines = Array.from({ length: 1500 }, (_, i) => `old line ${i}`).join('\n') + '\n';
    fs.writeFileSync(extractLog(), lines);
    run({ claudeLines: '' });
    const kept = fs.readFileSync(extractLog(), 'utf8').split('\n').filter(Boolean);
    expect(kept.length).toBeLessThanOrEqual(1000);
    expect(kept[kept.length - 1]).toMatch(/ outcome=nothing /);
    expect(kept).not.toContain('old line 0');
    expect(kept).toContain('old line 1499');
  });

  it('A9: repeated compaction never overwrites — second run skips the existing memory', () => {
    const line = learningLine('Idempotent Learning') + '\n';
    runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: line });
    const file = path.join(vault(), 'knowledge', 'idempotent-learning.md');
    const first = fs.readFileSync(file, 'utf8');

    runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: line });
    expect(fs.readFileSync(file, 'utf8')).toBe(first);
    const log = fs.readFileSync(extractLog(), 'utf8');
    expect(log).toContain('1 skipped (existing)');
  });
  it('G1: the nested `claude -p` runs with TR_EXTRACT_RUNNING=1 (SessionEnd recursion guard)', () => {
    runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: '' });
    expect(fs.readFileSync(path.join(tmpHome, 'claude-env.txt'), 'utf8')).toBe('1');
  });

  it('G2: the outcome line records trigger=precompact by default', () => {
    runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: '' });
    const line = fs.readFileSync(extractLog(), 'utf8').split('\n').filter((l) => / outcome=/.test(l)).pop()!;
    expect(line).toMatch(/ trigger=precompact$/);
  });

  it('G3: TR_EXTRACT_TRIGGER=session-end is recorded on the outcome line', () => {
    runHook(JSON.stringify({ transcript_path: transcript }), { claudeLines: '', trigger: 'session-end' });
    const line = fs.readFileSync(extractLog(), 'utf8').split('\n').filter((l) => / outcome=/.test(l)).pop()!;
    expect(line).toMatch(/ trigger=session-end$/);
  });
}, 60000);
