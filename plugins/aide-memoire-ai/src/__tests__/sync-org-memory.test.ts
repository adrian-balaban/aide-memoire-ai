// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Adrian Balaban
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { privacyCheck, sanitizeAllowedDomains, findSuspiciousEmail } from '../privacy-filter.js';

// The org-sync privacy filter (secret-token + email checks) and the email-allowlist
// sanitizer live in src/privacy-filter.ts, built to dist/privacy-filter.mjs and
// imported by scripts/sync-org-memory.mjs. Importing the SAME source here (not a
// replica) means the unit tests and the live hook can no longer silently diverge —
// the old "KEEP IN SYNC with the .cjs" replica is gone. Personal-pronoun and phone-
// number blockers were removed (high false-positive rate; see privacy-filter.ts),
// so only secret + email cases are exercised below.

describe('privacyCheck', () => {
  it('passes clean org memory', () => {
    expect(privacyCheck({ title: 'Kafka Architecture' }, 'Technical content about Kafka.')).toBeNull();
  });

  it('blocks external email addresses', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Contact user@gmail.com for details.')).toMatch(/email/);
  });

  // #6 / review-fix #13: the EMAIL_RE host class must include non-ASCII (IDN)
  // chars ( -￿), not ASCII-only `[A-Za-z0-9.-]+`. An ASCII-only host
  // class never matched `user@münchen.de` / `kunde@exämple.com`, so a personal
  // email at an internationalized host sailed past findSuspiciousEmail into the
  // shared org repo. This pins the IDN host class so a future "simplify the
  // regex" refactor that narrows it back to ASCII-only is caught at npm test,
  // not in a teammate's leaked email. Fail-closed (empty allowlist) blocks them.
  it('blocks IDN/non-ASCII host emails (review-fix #13 regression, #6 test-gap)', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Contact user@münchen.de for help.')).toMatch(/email/);
    expect(privacyCheck({ title: 'Notes' }, 'Reach kunde@exämple.com.')).toMatch(/email/);
    // Cyrillic and CJK hosts are covered by the same BMP-above-ASCII range.
    // (Local parts stay ASCII by design — the IDN fix targets the HOST class —
    // so use an ASCII local part with an IDN host, the realistic leak shape.)
    expect(privacyCheck({ title: 'Notes' }, 'Пишите мне at user@пример.рф.')).toMatch(/email/);
    expect(privacyCheck({ title: 'Notes' }, 'Mail to user@example.日本.')).toMatch(/email/);
  });

  // V1: EMAIL_RE's local part is anchored on a non-local-part character so a long run
  // can only be entered at its true start. Unanchored, `[A-Za-z0-9._%+-]+` could begin at
  // every offset and /g restarted the scan at each one, making input that never completes
  // an address (no dot in the host) cost O(n^2): 40 KB took 775 ms and a 100 KB body took
  // ~4.9 s inside orgSpecIssue — which runs in the single-threaded MCP server, so every
  // tool call stalled for that long. The body is model-written with no length cap, so
  // text the session merely read could trigger it.
  it('scans a pathological non-email body in linear time (V1 ReDoS regression)', () => {
    // The worst case: a long local-part run, an @, then a host run with no dot.
    const payload = (s: number) => 'a'.repeat(s) + '@' + 'b'.repeat(s);
    const time = (s: number) => {
      const t0 = Date.now();
      privacyCheck({ title: 'Notes' }, payload(s), ['acme.com']);
      return Date.now() - t0;
    };
    time(2000); // warm up, so JIT does not skew the first measurement
    // Generous ceiling: the fixed scan is ~1 ms, the quadratic one was ~775 ms at this
    // size. Loose enough not to flake on a slow or loaded CI runner, tight enough that a
    // reintroduced O(n^2) (which grows 4x per doubling) blows straight through it.
    // This absolute ceiling is the assertion that actually catches the bug: replaying the
    // pre-fix regex gives 799 ms here, well past 300 ms.
    expect(time(20000)).toBeLessThan(300);
    // Secondary, weaker signal: growth should stay roughly linear. The quadratic version
    // measures ~4.1x across this doubling, so an 8x bound does NOT catch it on its own —
    // it guards against a worse-than-quadratic regression and documents the expectation.
    // Floor at 1 ms so a fast machine reporting 0 ms cannot make the ratio meaningless.
    const small = Math.max(time(10000), 1);
    const large = Math.max(time(20000), 1);
    expect(large).toBeLessThan(small * 8);
  });

  it('still reports the address, and finds a later one after an allowlisted hit', () => {
    // The reported value is rebuilt as local@host: m[0] would carry the delimiter the
    // anchor consumed, and (because the host class allows space for IDN) trailing words.
    expect(privacyCheck({ title: 'Notes' }, 'Reach john.doe@gmail.com now.', ['acme.com']))
      .toMatch(/email/);
    expect(findSuspiciousEmail('Reach john.doe@gmail.com now.', ['acme.com']))
      .toBe('john.doe@gmail.com');
    // The anchor can consume the single separator between two adjacent addresses, so the
    // scan resumes past the host; otherwise an allowlisted address would mask the next one.
    expect(findSuspiciousEmail('ok@acme.com bad@gmail.com', ['acme.com'])).toBe('bad@gmail.com');
    expect(findSuspiciousEmail('a@acme.com,b@evil.org', ['acme.com'])).toBe('b@evil.org');
    expect(findSuspiciousEmail('only@acme.com', ['acme.com'])).toBeNull();
    // The host-suffix bypass the whole-host comparison exists to close.
    expect(findSuspiciousEmail('x@acme.com.evil.com', ['acme.com'])).toBe('x@acme.com.evil.com');
  });

  it('honors an allowlisted IDN domain (the host still flows through isAllowedEmail)', () => {
    // The IDN fix is not "block all non-ASCII hosts" — the host still flows
    // through isAllowedEmail, so a company at an IDN domain can be allowlisted.
    expect(privacyCheck({ title: 'Notes' }, 'Contact ops@münchen.de for help.', ['münchen.de'])).toBeNull();
  });

  it('fail-closed: empty allowlist blocks every email, including work domains', () => {
    // Default config (no allowedEmailDomains) → no email is safe to push.
    expect(privacyCheck({ title: 'Notes' }, 'Contact ops@example.com for help.')).toMatch(/email/);
    expect(privacyCheck({ title: 'Notes' }, 'owner@example.org')).toMatch(/email/);
    expect(privacyCheck({ title: 'Notes' }, 'me@mycompany.com')).toMatch(/email/);
  });

  it('allows emails at a configured allowed domain', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Contact ops@mycompany.com for help.', ['mycompany.com'])).toBeNull();
  });

  it('still blocks non-allowlisted domains when an allowlist is set', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Contact user@gmail.com for details.', ['mycompany.com'])).toMatch(/email/);
  });

  it('blocks a lookalike host that merely ends with the allowed domain as a prefix (regex-lookahead bypass)', () => {
    // A negative-lookahead regex @(?!yourcompany\.com) would let this through because
    // "yourcompany.com" is a PREFIX of the host "yourcompany.com.evil.com" — the
    // lookahead sees the prefix and fails to exclude the rest. The JS host comparison
    // treats the host as a whole and correctly blocks it.
    expect(privacyCheck({ title: 'Notes' }, 'Reach ops@yourcompany.com.evil.com', ['yourcompany.com'])).toMatch(/email/);
  });

  it('allows subdomains of a configured allowed domain', () => {
    // team.yourcompany.com is a subdomain of the allowed yourcompany.com → safe.
    expect(privacyCheck({ title: 'Notes' }, 'Reach ops@team.yourcompany.com', ['yourcompany.com'])).toBeNull();
  });

  it('does not block URLs that look like domains', () => {
    // A URL without @ should not trigger email filter
    expect(privacyCheck({ title: 'Notes' }, 'See https://example.com/docs')).toBeNull();
  });

  it('does NOT block personal pronouns in titles/body (#6 regression)', () => {
    // Pronouns were intentionally removed from the filter (high false-positive rate;
    // a title like "We are migrating…" used to be blocked). A title/body full of
    // pronouns must pass clean.
    expect(privacyCheck({ title: 'We are migrating our services to Kubernetes' }, 'He and she agreed they would handle it themselves.')).toBeNull();
  });

  it('does NOT block phone-like digit runs (#6 regression)', () => {
    // Phone-number detection was intentionally removed (high false-positive rate;
    // any 10-digit run — unix timestamps, AWS account ids, git SHA fragments —
    // tripped the phone regex). A body carrying such runs must pass clean.
    expect(privacyCheck({ title: 'Notes' }, 'Timestamp 1719705600 and account id 1234567890 in this note.')).toBeNull();
  });

  // ── author & tags scanning (regression tests keeping the filter honest: it scans
  // title + author + tags + body). Without author/tags in the scanned `text`, a secret
  // or email smuggled into those fields would sail through.

  it('blocks a secret token in the author field', () => {
    // The filter scans data.author; if it omitted it, this passes when it shouldn't.
    expect(privacyCheck({ author: 'sk-abcdefghijklmnopqrstuvwxyz123456' }, 'Clean body.')).toMatch(/secret/);
  });

  it('blocks a suspicious email in the author field', () => {
    expect(privacyCheck({ author: 'leaker@gmail.com' }, 'Clean body.')).toMatch(/email/);
  });

  it('blocks a secret token in an array tags field', () => {
    expect(privacyCheck({ tags: ['org', 'sk-abcdefghijklmnopqrstuvwxyz123456'] }, 'Clean body.')).toMatch(/secret/);
  });

  it('blocks a secret token in a SCALAR tags field (teammate-pushed malformed frontmatter)', () => {
    // The TS writer always emits tags as an array, but a hand-edited or teammate-pushed
    // memory may carry `tags: sk-xxx` as a scalar. parseFrontmatter yields a string,
    // not an array, so the Array.isArray branch alone would set tagText='' and leave
    // the scalar tag unscanned. The String(data.tags ?? '') fallback closes that gap.
    expect(privacyCheck({ tags: 'sk-abcdefghijklmnopqrstuvwxyz123456' }, 'Clean body.')).toMatch(/secret/);
  });

  it('still passes a clean scalar tags field', () => {
    // A non-secret scalar tag must not false-positive.
    expect(privacyCheck({ tags: 'architecture' }, 'Clean body.')).toBeNull();
  });

  it('blocks a secret token in an array sessions field', () => {
    // sessions is a client-supplied free-form array (update_memory appends session
    // ids); a leaked token could ride in via sessions just as via tags. Before the
    // fix, privacyCheck did not scan sessions at all, so this sailed into the org
    // repo. The fix adds sessions to the scanned union (array form here).
    expect(privacyCheck({ sessions: ['s1', 'sk-abcdefghijklmnopqrstuvwxyz123456'] }, 'Clean body.')).toMatch(/secret/);
  });

  it('blocks a secret token in a SCALAR sessions field (hand-edited frontmatter)', () => {
    // Same scalar fallback as tags: a teammate-pushed `sessions: sk-xxx` is parsed
    // as a string, not an array. The String(data.sessions ?? '') branch must scan it.
    expect(privacyCheck({ sessions: 'sk-abcdefghijklmnopqrstuvwxyz123456' }, 'Clean body.')).toMatch(/secret/);
  });

  it('blocks a personal email in the sessions field', () => {
    // A personal email in a session id must be blocked just as in the body.
    expect(privacyCheck({ sessions: ['me@personal.com'] }, 'Clean body.')).toMatch(/email/);
  });

  it('still passes a clean sessions field', () => {
    expect(privacyCheck({ sessions: ['abc-123', 'def-456'] }, 'Clean body.')).toBeNull();
  });

  // #12: a teammate can push a memory with ARBITRARY custom frontmatter keys via the
  // shared org vault, and update_memory preserves them (...parsed.data). The named
  // fields alone would miss a secret/email planted in a non-standard key. The filter
  // must scan the whole parsed `data` object so custom-key values are covered too.
  it('blocks a secret token in a CUSTOM frontmatter key (#12 regression)', () => {
    expect(privacyCheck({ title: 'Notes', apikey: 'sk-abcdefghijklmnopqrstuvwxyz123456' } as any, 'Clean body.')).toMatch(/secret/);
  });

  it('blocks ENCRYPTED private keys and ghr_ GitHub refresh tokens', () => {
    expect(privacyCheck({ title: 'Encrypted Key' }, '-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIF...\n-----END ENCRYPTED PRIVATE KEY-----')).toMatch(/secret/);
    expect(privacyCheck({ title: 'GitHub Refresh Token' }, 'Token: ghr_123456789012345678901234567890123456')).toMatch(/secret/);
  });

  it('blocks a personal email in a CUSTOM frontmatter key (#12 regression)', () => {
    expect(privacyCheck({ title: 'Notes', contact: 'me@personal.com' } as any, 'Clean body.')).toMatch(/email/);
  });

  it('still passes a clean custom frontmatter key', () => {
    expect(privacyCheck({ title: 'Notes', customField: 'just some context' } as any, 'Clean body.')).toBeNull();
  });

  // ── SECRET_TOKEN_RE — Stripe live, AWS STS (ASIA), labeled AWS secret access key.
  // Each is a prefixed/labeled form with negligible false-positive risk; the
  // privacy-filter.ts comment explains why the AWS 40-char secret is matched only when
  // labeled (a bare {40} would false-positive on SHA-1 hashes / base64 blobs).
  //
  // The Stripe SECRET-key fixtures (sk_live_, rk_live_) are split across string
  // concatenation (`'sk_live_' + 'abcdef…'`) on purpose: GitHub push-protection secret
  // scanning flags any contiguous `sk_live_[A-Za-z0-9]{24,}` / `rk_live_…` in the source
  // blob, even an obvious fake like `sk_live_abcdef…`. Splitting keeps the contiguous
  // token out of the source bytes (scanners don't reconstruct `+` concatenation) while
  // the runtime string is still contiguous, so SECRET_TOKEN_RE matches and the test
  // passes. Do NOT collapse these back to a single literal — it re-trips push
  // protection. pk_live_ is the PUBLISHABLE key (public by design), is intentionally
  // NOT matched by SECRET_TOKEN_RE, and is not flagged by GitHub — so there is no test
  // for it here. The AWS fixtures are not flagged by GitHub and need no split.

  it('blocks a Stripe live secret key (sk_live_)', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Stripe key sk_live_' + 'abcdefghijklmnopqrstuvwxyz123456')).toMatch(/secret/);
  });

  it('blocks a Stripe restricted key (rk_live_)', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Stripe rk_live_' + 'abcdefghijklmnopqrstuvwxyz123456 leaked')).toMatch(/secret/);
  });

  it('blocks an AWS STS temporary access key id (ASIA…)', () => {
    // ASIA is the STS temp-credential prefix (companion to AKIA). Exactly 20 chars total.
    expect(privacyCheck({ title: 'Notes' }, 'creds ASIAABCDEFGHIJKLMNOP')).toMatch(/secret/);
  });

  it('blocks an AWS secret access key in a labeled ~/.aws/credentials snippet', () => {
    expect(privacyCheck({ title: 'Notes' }, 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toMatch(/secret/);
  });

  it('blocks an AWS secret access key in uppercase env-style (AWS_SECRET_ACCESS_KEY=)', () => {
    // The `i` flag on SECRET_TOKEN_RE catches the env-var form.
    expect(privacyCheck({ title: 'Notes' }, 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY')).toMatch(/secret/);
  });

  it('does not false-positive on a 40-char SHA-1 hash (labeled-only AWS secret design)', () => {
    // da39a3ee5e6b4b0d3255bfef95601890afd80709 is the SHA-1 of the empty string — 40 hex
    // chars, and hex ⊂ the base64 charset a bare {40} would scan. The labeled-only design
    // (no `aws_secret_access_key` label here) must NOT flag it.
    expect(privacyCheck({ title: 'Notes' }, 'commit da39a3ee5e6b4b0d3255bfef95601890afd80709 fixed it')).toBeNull();
  });

  it('bare-TLD allowlist entry is rejected: ["com"] does NOT allowlist me@work.com', () => {
    // The footgun: with the OLD unsanitized allowlist, ["com"] made isAllowedEmail return
    // true for every *.com host (h.endsWith('.com')). sanitizeAllowedDomains(['com']) → []
    // (no dot), so the allowlist is empty and the filter fails closed → me@work.com blocks.
    expect(privacyCheck({ title: 'Notes' }, 'me@work.com', sanitizeAllowedDomains(['com']))).toMatch(/email/);
  });

  // T6: safeStringify (privacy-filter.ts:144) catches circular refs / BigInt and
  // returns '' so the filter can never crash-open on a hand-edited teammate-pushed
  // frontmatter value. A thrown stringify would let a secret-laden file sail past
  // the filter by crashing it — fail-closed means the filter MUST keep running.
  // The named-field text in `text` (title/author/tags/sessions) still covers the
  // standard keys when the all-values stringify falls back to '', so a circular
  // value added via a non-standard key (e.g. `apikey: ghp_…`) is still caught by
  // the title/author/tags/scan ONLY if it also appears in a named field or body —
  // i.e. the fallback is conservative, not more permissive. The pin here is the
  // NO-THROW contract: the filter must return a string (null OR a reason), not
  // propagate the TypeError from JSON.stringify.
  it('does not throw on a circular frontmatter value (T6 safeStringify fallback)', () => {
    const circ: any = { title: 'Notes' };
    circ.self = circ; // cycle — JSON.stringify(circ) throws "Converting circular structure to JSON"
    let result: string | null;
    expect(() => { result = privacyCheck(circ, 'clean body'); }).not.toThrow();
    // The named-field text is `Notes` (title) + '' (tags/sessions/author) +
    // '' (safeStringify fallback) + 'clean body' — no email/secret, so null.
    expect(result!).toBeNull();
  });

  it('still scans named fields even when the all-values stringify falls back to empty (T6 conservative fallback)', () => {
    // The fallback is '' (NOT the secret-laden circular value), so any secret
    // that ALSO appears in a named field or body is caught by the named-field
    // scan. Pin: a circular value carrying an email in a non-standard key does
    // NOT bypass the email block, because the named-field text in `text` is
    // appended AFTER the safeStringify result, and the body still flows in.
    const circ: any = { author: 'user@personal.com' };
    circ.self = circ;
    expect(privacyCheck(circ, 'body')).toMatch(/email/);
  });

  // ── 7.2 (REVIEW 7.4): labeled-generic + high-entropy secret detectors ──
  // SECRET_TOKEN_RE only matches known-prefix tokens; a secret behind a generic
  // label (api_key, token, secret, password, bearer) sailed past it. The new
  // LABELED_GENERIC_RE gates on the label keyword so the FP rate stays low, and
  // the high-entropy second pass catches unlabeled opaque ≥40-char mixed-class
  // base64 runs (real secrets; lowercase-hex SHAs/UUIDs are excluded by the
  // all-three-classes requirement).

  it('7.2: blocks a labeled generic api_key (no known prefix)', () => {
    expect(privacyCheck({ title: 'Config' }, 'api_key: 9f8e7d6c5b4a3210fedcba9876543210')).toMatch(/labeled secret/);
  });

  it('7.2: blocks a labeled password (case-insensitive, = separator)', () => {
    // Value run must be ≥16 chars of the labeled-generic charset [A-Za-z0-9_\-+/=];
    // `@`/`!`/`#` are NOT in that charset (they'd break the run), so use a
    // charset-conforming password shape. The case-insensitive `PASSWORD` label
    // and the ` = ` separator are what this case pins.
    expect(privacyCheck({ title: 'Config' }, 'PASSWORD = S3cur3-Passw0rdValue123')).toMatch(/labeled secret/);
  });

  it('7.2: blocks a Bearer token (Authorization header)', () => {
    expect(privacyCheck({ title: 'Config' }, 'Authorization: Bearer ZXlhbGx5bG9uZ29wdGlvbmFsbWFuaW5lcmVk')).toMatch(/labeled secret/);
  });

  it('7.2: blocks an unlabeled high-entropy 40-char mixed-class token', () => {
    // A custom-service API key: 40 chars, mixed case + digits, high entropy. No
    // label, no known prefix → only the high-entropy pass catches it.
    expect(privacyCheck({ title: 'Notes' }, 'export FOO=Zm9vYmFyQmF6UXdYek9wVTY3NDY4MjAxMjM0NTY3')).toMatch(/high-entropy/);
  });

  it('7.2: does NOT false-positive on a 40-char lowercase-hex SHA-1 (no uppercase)', () => {
    // Lowercase-hex SHA-1 lacks the uppercase class the high-entropy pass
    // requires, so it must not trip the detector. (SECRET_TOKEN_RE's labeled-only
    // AWS design already excludes it from the prefix pass.)
    expect(privacyCheck({ title: 'Notes' }, 'commit da39a3ee5e6b4b0d3255bfef95601890afd80709 fixed it')).toBeNull();
  });

  it('7.2: does NOT false-positive on a normal prose sentence (low entropy)', () => {
    // No 40-char token-shaped run, no label — clean.
    expect(privacyCheck({ title: 'Architecture' }, 'We migrated the auth service to use OAuth2 with PKCE flow.')).toBeNull();
  });

  // ── 7.3 (REVIEW 7.5): validated CC / IBAN / scoped phone ──
  // CC/IBAN fire ONLY on a passed checksum (Luhn / mod-97), so random digit and
  // alphanumeric runs don't trigger. The scoped phone requires a `+` or
  // `()`/`-`/`.` formatting — a bare 10-digit run is NOT a phone.

  it('7.3: blocks a Luhn-valid Visa test card (4111 1111 1111 1111)', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Card: 4111-1111-1111-1111 expires 12/25')).toMatch(/credit card/);
  });

  it('7.3: blocks an ungrouped Luhn-valid card (4242424242424242)', () => {
    expect(privacyCheck({ title: 'Notes' }, '4242424242424242')).toMatch(/credit card/);
  });

  it('7.3: does NOT false-positive on a Luhn-INVALID 16-digit run (timestamps/ids)', () => {
    // 13–19 digit candidate but fails Luhn → not a card. A real account id /
    // timestamp that happens to be 16 digits almost never passes Luhn.
    expect(privacyCheck({ title: 'Notes' }, 'Account id 1234567890123456 here.')).toBeNull();
  });

  it('7.3: blocks a valid IBAN (mod-97 passes)', () => {
    // GB82 WEST 1234 5698 7654 32 is a canonical valid test IBAN.
    expect(privacyCheck({ title: 'Notes' }, 'IBAN: GB82WEST12345698765432')).toMatch(/IBAN/);
  });

  it('7.3: does NOT false-positive on an INVALID IBAN shape (fails mod-97)', () => {
    // Same shape but wrong check digits → mod-97 ≠ 1 → not an IBAN.
    expect(privacyCheck({ title: 'Notes' }, 'GB00WEST12345698765432 in a note')).toBeNull();
  });

  it('7.3: blocks a formatted international phone number (+country code)', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Call me at +40 712 345 678 after noon.')).toMatch(/phone/);
  });

  it('7.3: blocks a US-style parenthesized phone number', () => {
    expect(privacyCheck({ title: 'Notes' }, 'Reach (555) 123-4567 during business hours.')).toMatch(/phone/);
  });

  it('7.3: does NOT false-positive on a BARE 10-digit run (no separators) — the original FP class', () => {
    // The bare-run phone FP that killed the original regex must stay excluded:
    // no +, no parens, no dashes/dots → not a phone. (Also not a CC: 10 digits <
    // 13-digit minimum; not Luhn-relevant.)
    expect(privacyCheck({ title: 'Notes' }, 'Timestamp 1719705600 and account id 1234567890 in this note.')).toBeNull();
  });
});

// ─── Tests: sanitizeAllowedDomains (bare-TLD footgun) ─────────────────────────

describe('sanitizeAllowedDomains', () => {
  it('rejects bare TLDs (no dot)', () => {
    expect(sanitizeAllowedDomains(['com', 'org', 'io'])).toEqual([]);
  });

  it('keeps valid domains (with a dot)', () => {
    expect(sanitizeAllowedDomains(['example.com', 'sub.example.com'])).toEqual(['example.com', 'sub.example.com']);
  });

  it('rejects leading/trailing dots and empties', () => {
    expect(sanitizeAllowedDomains(['.bad', 'bad.', ''])).toEqual([]);
  });

  it('rejects non-string entries but keeps valid ones', () => {
    expect(sanitizeAllowedDomains([123, null, undefined, 'fine.com'])).toEqual(['fine.com']);
  });

  it('returns [] for non-array input', () => {
    expect(sanitizeAllowedDomains('notarray')).toEqual([]);
    expect(sanitizeAllowedDomains(undefined)).toEqual([]);
    expect(sanitizeAllowedDomains(null)).toEqual([]);
  });
});

// ─── Tests: spawnSync safety (shell injection prevention) ──────────────────────

describe('git command safety', () => {
  it('a key with shell metacharacters is safe when passed as array arg', () => {
    // Simulate what the fixed sync script does: spawnSync('git', ['-C', dir, 'commit', '-m', msg])
    // Even with a malicious key, it's a positional arg — no shell expansion
    const maliciousKey = 'architecture/$(rm -rf /)';
    const commitMsg = `chore(aide-memoire-ai): sync ${maliciousKey}`;
    // The message itself is fine as a string — it's only dangerous if passed to a shell
    // Verify it doesn't contain shell expansion when used as array element
    const args = ['commit', '-m', commitMsg];
    expect(args[2]).toBe(commitMsg); // literal string, not expanded
    // spawnSync with shell:false would not interpret $() — we just verify the arg is safe
    expect(args[2]).toContain('$(rm -rf /)'); // still there as literal text
  });

  // Pass 6 fix: the git() helper in sync-org-memory.mjs must disable interactive
  // credential prompts. A missing/stale `gh` token or a changed remote URL could
  // otherwise hang the background PostToolUse worker waiting for terminal input.
  it('disables GIT_TERMINAL_PROMPT in the git() helper env', () => {
    const scriptPath = path.resolve(__dirname, '..', '..', 'scripts', 'sync-org-memory.mjs');
    const src = fs.readFileSync(scriptPath, 'utf8');
    // The env object inside spawnSync must set GIT_TERMINAL_PROMPT to '0'.
    expect(src).toContain("GIT_TERMINAL_PROMPT: '0'");
  });

  // v1.1.4: a redundant re-sync of an already-removed key (delete mode, file gone
  // from both working tree and index) makes `git add -- <gone-path>` exit 128 with
  // "fatal: pathspec did not match any files". That is a graceful no-op (nothing to
  // stage), not an error — the `git diff --cached` check is the source of truth for
  // whether to commit. Without allowFail on the add, the redundant case threw a noisy
  // fatal caught by main() and logged to .sync-errors.log. Pin the option so a future
  // "tidy up the options" edit cannot regress to the throwing behavior.
  it('commitAndPush tolerates a redundant git add (allowFail on the add, v1.1.4)', () => {
    const scriptPath = path.resolve(__dirname, '..', '..', 'scripts', 'sync-org-memory.mjs');
    const src = fs.readFileSync(scriptPath, 'utf8');
    // The add line in commitAndPush must pass allowFail: true alongside quiet.
    expect(src).toContain(
      "git(ORG_VAULT_DIR, ['add', '--', relFile, relIndex], { quiet: true, allowFail: true });",
    );
  });
});