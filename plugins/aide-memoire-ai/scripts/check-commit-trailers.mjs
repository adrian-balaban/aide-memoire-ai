// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
// Agent-authored commits must carry a Co-Authored-By: Claude trailer; human-only commits pass untouched.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const AGENT_MARK = /Claude Code|Generated with/;
const TRAILER = /^Co-Authored-By: Claude/im;

export function missingTrailer(commits) {
  return commits.filter((c) => AGENT_MARK.test(c.body) && !TRAILER.test(c.body)).map((c) => c.sha);
}

function readCommits(range) {
  const out = execFileSync('git', ['log', '--format=%H%x1f%B%x1e', range], { encoding: 'utf8' });
  return out.split('\x1e').map((r) => r.replace(/^\n+/, '')).filter(Boolean).map((r) => {
    const [sha, body = ''] = r.split('\x1f');
    return { sha: sha.trim(), body };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bad = missingTrailer(readCommits(process.argv[2] ?? 'origin/main..HEAD'));
  for (const sha of bad) console.error(`missing Co-Authored-By: Claude trailer: ${sha}`);
  if (bad.length) process.exitCode = 1;
}
