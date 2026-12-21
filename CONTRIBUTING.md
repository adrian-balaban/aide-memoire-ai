# Contributing to aide-memoire-ai

Thanks for your interest. aide-memoire-ai is licensed under **AGPL-3.0-or-later** from version 2.0.0; earlier versions are MIT.

## Contributor License Agreement (required)

Pull requests will be merged only after the author has signed the Contributor License Agreement (CLA). The CLA and its [CLA Assistant](https://github.com/cla-assistant/cla-assistant) check are being set up and will be in place before the first external pull request is accepted; you will sign once per GitHub account.

By signing, you agree that your contribution is distributed under AGPL-3.0-or-later, and you grant the maintainer (Adrian Balaban) the right to **relicense your contribution under any license**, including proprietary and commercial licenses. A right to use the contribution is not enough: the grant must allow relicensing. This is what allows a commercial license to be offered later without asking every contributor.

The CLA text itself: _to be linked here before the first external pull request is accepted._

Dependabot pull requests are exempt from the CLA check, because they only bump versions and carry no authored code.

## Before you open a pull request

- Run this sequence in `plugins/aide-memoire-ai`, in the order CI uses (install with `npm ci`, not `npm install`; build before testing, because some tests import `dist/`):

  ```bash
  npm ci
  npm run typecheck
  npm run build
  npm run test:coverage
  npm run test:integration
  npm run test:architecture-checks
  ```

  The root-level `npm test` runs only the npx launcher's tests, not the plugin's.
- Node: install with Node 22 or newer (the `engines` field). Develop and test on Node 26, which CI uses (pinned in `.nvmrc` and `mise.toml`). Tests built against another Node version can fail with unrelated errors in the vector store.
- Do not add a dependency whose license is outside the allow-list in the `licenses` job of `.github/workflows/quality-gate.yml` (MIT, ISC, BSD-2/3-Clause, Apache-2.0, 0BSD, LGPL-3.0-or-later). The CI job fails otherwise.
- Version: bump `plugins/aide-memoire-ai/package.json` only. The build's version sync (`npm run sync:version`) updates the manifests. A fix shipped under the same version is invisible to `claude plugin update`.
- For a large change, open an issue first so the approach can be agreed.
- New `.ts` files start with the SPDX header used by the rest of the code:

  ```ts
  // SPDX-License-Identifier: AGPL-3.0-or-later
  // Copyright (C) 2026 Adrian Balaban
  ```

## Branches and releases

- Open pull requests against `main`.
- The `release` branch is built by CI and force-pushed. Do not open a pull request against it, and do not commit `dist/`.
- Releases are cut from `main` after its checks pass; see the workflows in `.github/workflows/`.

## Checks that run on a pull request

- **`quality-gate.yml`** (push and pull requests to `main`): `npm audit` (high for runtime dependencies, critical for all), Biome lint, markdownlint, typecheck, the unit suite with coverage thresholds, the integration tests, the Stryker mutation gate (score of at least 65%), and the licence allow-list. Run `npm run lint` in `plugins/aide-memoire-ai` and `npx markdownlint-cli2` at the root before pushing.
- **`architecture-checks.yml`**: the architecture checks. The release is gated on them too.
- **`commit-trailer-check.yml`** (pull requests to `main`): advisory. A commit that says it was generated with Claude Code should carry a `Co-Authored-By: Claude` trailer. The check does not block the merge.

## Commits

Use the Conventional Commits style used in the history: a type and scope, for example `fix(deps): …` or `docs(plans): …`.

## Security reports

Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). Do not open a public issue for them.
