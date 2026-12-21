// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { parseAdl } from '../../spec/adl-parse.js';

// Structural checks on architecture/adl/*.adl that the coverage test does not
// make: element IDs are unique per system, and every DEFINE COMMUNICATION names
// elements that are defined (this replaces the cross-checks of the former CALM
// document; there is no ADL schema validator, the tests keep the notation honest).

const ADL_DIR = path.resolve(__dirname, '..', '..', '..', 'architecture', 'adl');
const docs = fs.readdirSync(ADL_DIR)
  .filter((f) => f.endsWith('.adl'))
  .map((f) => ({ file: f, doc: parseAdl(fs.readFileSync(path.join(ADL_DIR, f), 'utf8')) }));
const elements = docs.flatMap(({ file, doc }) => doc.elements.filter((e) => e.kind !== 'SYSTEM').map((e) => ({ ...e, file })));

// The distinct element ids an endpoint written in a DEFINE COMMUNICATION can mean:
// an exact element id wins, otherwise every element with that display name
// (case-insensitive). More than one hit means the endpoint is ambiguous.
function endpointMatches(endpoint: string, els: Array<{ elementId: string; name: string }>): string[] {
  const n = endpoint.trim().toLowerCase();
  const byId = els.filter((e) => e.elementId.toLowerCase() === n);
  if (byId.length) return [...new Set(byId.map((e) => e.elementId))];
  return [...new Set(els.filter((e) => e.name.toLowerCase() === n).map((e) => e.elementId))];
}

describe('ADL consistency', () => {
  it('parses every line of every file', () => {
    expect(docs.flatMap(({ file, doc }) => doc.other.map((o) => `${file}:${o.line} ${o.text}`))).toEqual([]);
  });

  it('an element is defined once per ADL file set, or repeated with the same name and kind', () => {
    const conflicts = elements.filter((e) => elements.some((x) => x.elementId === e.elementId && (x.name !== e.name || x.kind !== e.kind)));
    expect(conflicts.map((e) => `${e.elementId} in ${e.file}`)).toEqual([]);
  });

  it('every DEFINE COMMUNICATION endpoint names exactly one defined element', () => {
    const comms = docs.flatMap(({ file, doc }) => doc.communications.map((c) => ({ ...c, file })));
    expect(comms.length).toBeGreaterThan(0);
    const bad = comms.flatMap((c) =>
      [c.from, c.to]
        .map((n) => ({ n, hits: endpointMatches(n, elements) }))
        .filter((r) => r.hits.length !== 1)
        .map((r) => `${c.file}:${c.line} ${r.n} -> ${r.hits.length ? `ambiguous: ${r.hits.join(', ')}` : 'undefined'}`),
    );
    expect(bad).toEqual([]);
  });

  it('endpointMatches reports an undefined name, a unique name and an ambiguous one', () => {
    const els = [
      { elementId: 'adl:a.api', name: 'Api' },
      { elementId: 'adl:b.api', name: 'Api' },
      { elementId: 'adl:store', name: 'Store' },
    ];
    expect(endpointMatches('Nope', els)).toEqual([]);
    expect(endpointMatches('store', els)).toEqual(['adl:store']);
    expect(endpointMatches('Api', els).sort()).toEqual(['adl:a.api', 'adl:b.api']);
    // an explicit element id disambiguates
    expect(endpointMatches('adl:b.api', els)).toEqual(['adl:b.api']);
  });

  it('system.adl defines each landscape element once', () => {
    const sys = docs.find((d) => d.file === 'system.adl')!;
    const ids = sys.doc.elements.filter((e) => e.kind !== 'SYSTEM').map((e) => e.elementId);
    expect(ids.sort()).toEqual(['adl:embedder', 'adl:hooks', 'adl:host-harness', 'adl:mcp-server', 'adl:org-remote'].sort());
    expect(new Set(ids).size).toBe(ids.length);
  });

  // Every edge in the runtime landscape declares whether it is synchronous or
  // asynchronous at the workflow level (`# edge: sync` / `# edge: async` on the
  // line directly above the DEFINE COMMUNICATION). The label is a full-line
  // comment because the ADL parser reads the style token to end-of-line.
  it('every DEFINE COMMUNICATION in system.adl carries a sync/async edge label', () => {
    const lines = fs.readFileSync(path.join(ADL_DIR, 'system.adl'), 'utf8').split('\n');
    const bad: string[] = [];
    lines.forEach((l, i) => {
      if (!/^DEFINE COMMUNICATION/.test(l)) return;
      const label = (lines[i - 1] ?? '').trim();
      if (!/^# edge: (sync|async)\b/.test(label)) bad.push(`line ${i + 1}: ${l.trim()}`);
    });
    expect(bad).toEqual([]);
  });

  // [TR-A1] — quanta in system.adl are a machine-checked declaration, not prose.
  // Every actor, service, database and external (across all ADL files) must belong to
  // exactly one `# quantum <name> = { … }` in system.adl. The member lists use display
  // names; we match against the element name or id.
  it('[TR-A1] every actor, service, database and external belongs to exactly one declared quantum', () => {
    const sysLines = fs.readFileSync(path.join(ADL_DIR, 'system.adl'), 'utf8').split('\n');
    const quantumRe = /^#\s*quantum\s+(\S+)\s*=\s*\{\s*([^}]*)\s*\}/;
    const quanta = new Map<string, Set<string>>();
    for (const line of sysLines) {
      const m = line.match(quantumRe);
      if (!m) continue;
      quanta.set(m[1]!, new Set(m[2]!.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)));
    }
    expect(quanta.size).toBeGreaterThanOrEqual(3); // server / hooks / remote at least

    const kinds = new Set(['ACTOR', 'SERVICE', 'DATABASE', 'EXTERNAL']);
    const governed = elements.filter((e) => kinds.has(e.kind));
    expect(governed.length).toBeGreaterThan(0);

    const problems: string[] = [];
    for (const e of governed) {
      const owners = [...quanta.entries()]
        .filter(([, members]) => members.has(e.name.toLowerCase()) || members.has(e.id.toLowerCase()))
        .map(([n]) => n);
      if (owners.length !== 1) {
        problems.push(`${e.file}: ${e.kind} ${e.name} (${e.elementId}) -> ${owners.length === 0 ? 'no quantum' : owners.join(' + ')}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
