// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import * as fs from 'fs';
import * as path from 'path';
import { TELEMETRY_DIR, loadConfig } from './paths.js';

// Persisted per-call telemetry: one JSON line per tool call in TELEMETRY_DIR/YYYY-MM.jsonl.
// O_APPEND writes under 4 KB are atomic on local filesystems, so the one-server-per-session
// processes can share a file without locks. Never holds arguments or memory content
// ([TR-S19]: depends only on paths). The event shape is declared here, not imported from
// tools/registry.ts ([TR-S2]); the registry's CallEvent matches it structurally.

export interface CallRecord {
  tool: string; ms: number; outChars: number; ok: boolean;
  keys?: string[]; fetched?: true;
  cache?: { hits: number; misses: number };   // only on the '_cache' shutdown record
}
export interface TelemetryEvent extends CallRecord { t: string; pid: number }

const RETAIN_MONTHS = 3;
const CHARS_PER_TOKEN = 4;
const FOLLOW_UP_MS = 10 * 60 * 1000;
const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/;

export function telemetryEnabled(): boolean {
  return loadConfig().telemetry !== false;
}

export function monthFile(d: Date): string {
  return path.join(TELEMETRY_DIR, `${d.toISOString().slice(0, 7)}.jsonl`);
}

export function appendCallEvent(e: CallRecord, now: Date = new Date()): void {
  const line: TelemetryEvent = { t: now.toISOString(), pid: process.pid, ...e };
  fs.mkdirSync(TELEMETRY_DIR, { recursive: true });
  fs.appendFileSync(monthFile(now), JSON.stringify(line) + '\n');
}

function parseLine(line: string, from: number, to: number): TelemetryEvent | null {
  try {
    const ev = JSON.parse(line) as TelemetryEvent;
    const t = new Date(ev.t).getTime();
    return t >= from && t <= to ? ev : null;
  } catch { return null; }   // a torn or corrupt line is skipped
}

function monthFiles(): string[] {
  try { return fs.readdirSync(TELEMETRY_DIR).filter((f) => MONTH_FILE.test(f)).sort(); }
  catch { return []; }
}

function fileEvents(file: string, from: number, to: number): TelemetryEvent[] {
  const lines = fs.readFileSync(path.join(TELEMETRY_DIR, file), 'utf8').split('\n').filter(Boolean);
  return lines.map((l) => parseLine(l, from, to)).filter((e): e is TelemetryEvent => e !== null);
}

export function readEvents(from: Date, to: Date): TelemetryEvent[] {
  const lo = from.toISOString().slice(0, 7), hi = to.toISOString().slice(0, 7);
  return monthFiles()
    .filter((f) => f.slice(0, 7) >= lo && f.slice(0, 7) <= hi)
    .flatMap((f) => fileEvents(f, from.getTime(), to.getTime()));
}

export function pruneTelemetry(now: Date = new Date()): void {
  const cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (RETAIN_MONTHS - 1), 1))
    .toISOString().slice(0, 7);
  for (const f of monthFiles().filter((m) => m.slice(0, 7) < cutoff)) {
    fs.rmSync(path.join(TELEMETRY_DIR, f), { force: true });
  }
}

export interface ToolUsage { calls: number; errors: number; tokensOut: number; p50: number; p95: number }
export interface Usage {
  tools: Record<string, ToolUsage>;
  totals: { calls: number; errors: number; tokensOut: number };
  searchPrecision: { searches: number; used: number; ratio: number };
}

function toolUsage(list: TelemetryEvent[]): ToolUsage {
  const ms = list.map((e) => e.ms).sort((a, b) => a - b);
  const pct = (p: number) => ms[Math.min(ms.length - 1, Math.floor(ms.length * p))] ?? 0;
  return {
    calls: list.length,
    errors: list.filter((e) => !e.ok).length,
    tokensOut: Math.floor(list.reduce((s, e) => s + e.outChars, 0) / CHARS_PER_TOKEN),
    p50: pct(0.5),
    p95: pct(0.95),
  };
}

const hasKeys = (e: TelemetryEvent): boolean => Boolean(e.keys?.length);
const isSearch = (e: TelemetryEvent): boolean => e.tool === 'search_index' && e.ok && hasKeys(e);
const at = (e: TelemetryEvent): number => new Date(e.t).getTime();

const withinFollowUp = (search: TelemetryEvent, f: TelemetryEvent): boolean =>
  f.pid === search.pid && at(f) >= at(search) && at(f) - at(search) <= FOLLOW_UP_MS;

function followedUp(search: TelemetryEvent, fetches: TelemetryEvent[]): boolean {
  const wanted = new Set(search.keys);
  const touchesWanted = (f: TelemetryEvent): boolean => (f.keys ?? []).some((k) => wanted.has(k));
  return fetches.some((f) => withinFollowUp(search, f) && touchesWanted(f));
}

// Share of search_index calls whose results were followed, in the same process within
// 10 minutes, by a fetch (get_memories_by_keys / recall_memory full=true) of one of the keys.
function searchPrecision(events: TelemetryEvent[]): Usage['searchPrecision'] {
  const searches = events.filter(isSearch);
  const fetches = events.filter((e) => e.fetched && e.ok);
  const used = searches.filter((s) => followedUp(s, fetches)).length;
  const ratio = searches.length ? Math.round((used / searches.length) * 100) / 100 : 0;
  return { searches: searches.length, used, ratio };
}

export function aggregate(events: TelemetryEvent[]): Usage {
  const byTool = new Map<string, TelemetryEvent[]>();
  for (const e of events) {
    const list = byTool.get(e.tool);
    if (list) list.push(e); else byTool.set(e.tool, [e]);
  }
  const tools: Record<string, ToolUsage> = {};
  for (const [tool, list] of byTool) tools[tool] = toolUsage(list);
  const totals = Object.values(tools).reduce(
    (s, u) => ({ calls: s.calls + u.calls, errors: s.errors + u.errors, tokensOut: s.tokensOut + u.tokensOut }),
    { calls: 0, errors: 0, tokensOut: 0 },
  );
  return { tools, totals, searchPrecision: searchPrecision(events) };
}
