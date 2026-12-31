# Governance Progress Log — Classic core

Baseline commit: `5858a54` (main, 2026-12-31).

## Round 0 — Baseline & architecture docs (2026-12-31)
- Captured metrics: 112 src files / 32,861 lines; 21 builtin plugins; 109 graph nodes / 296 static edges; static SCC 0; lazy SCC 1 (panel cycle breaker); utils→plugin 0; tsc 0 errors (2.0s); 148 tests pass (12.2s).
- Audited against Next (`b6a994e`) and both plugin repos.
- Added `docs/architecture/{README,DECISIONS,TASK_POOL,PROGRESS}.md`.
- Verification: docs-only; branch `refactor/arch-governance` based on `origin/main`.

## Round 1 — Architecture entropy reduction (governance campaign)
- Branch `refactor/arch-governance` pushed to origin; PR: https://github.com/TeleBoxOrg/TeleBox/pull/141
- Commits: docs architecture map/ADRs/task pool; `refactor(prefixes)` canonical `@utils/prefixes`; `test(architecture)` expanded guards (no-cycles expanded globally, utils→plugin forbidden, foundation layer, prefix ownership, logger direction); `refactor(tpm)` consolidated plugin backup/write into `@utils/tpm/pluginFiles`; `refactor(utils)` converged `asyncHelpers`/`htmlEscape`/`errors`/`errorHelpers` with Classic→Next shared surface; `fix(panel)` botService HTML escaping; `refactor(agent)` normalized compiled artifacts in agent modules.
- Metrics: tsc 0, 172 unit tests pass (incl. new guard/escape tests), `tsc` ~2s, `npm test` ~13s. Plugin contract verified with all 128 catalog plugins staged.
