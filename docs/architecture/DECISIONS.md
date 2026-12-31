# Architecture Decision Records — Classic core

Append new decisions as `## ADR-XXXX: Title (date, status)`.

## ADR-0001: Architecture governance campaign baseline (2026-12-31, accepted)
- Context: codebase grew organically across two editions + 250 plugins; need high coherence for many parallel agents.
- Decision: govern by incremental, verified batches on `refactor/arch-governance` worktrees; each batch = independent commit(s) with tests/guards; maintain architecture map, ADRs, task pool, progress log; record product/major decisions as pending instead of guessing; never merge to `main`/deploy without explicit approval.
- Consequences: `main` untouched; all changes reviewable via branch/PR; docs become normative.

## ADR-0002: Edition boundary & shared surface (accepted)
- Decision: Classic is teleproto; Next is mtcute; platform code never mixes. Platform-neutral utilities stay converged (identical where possible; explicit documented deltas otherwise). Fixes to shared modules land in both editions as separate repo commits.

## ADR-0003: Plugin distribution contract (accepted)
- Context: TPM distributes one raw `.ts` per `plugins.json` entry to arbitrary older cores.
- Decision: plugins are single-file, rely only on frozen released `@utils/*` surface + platform APIs; runtime npm dependencies via `npm_install`; core `package.json` is not a plugin dependency registry; catalog plugins cannot reuse built-in system plugin names.

## ADR-0004: Logging pipeline ownership (accepted)
- Decision: `src/utils/logger.ts` console interception is the single logging pipeline (formatting, level filtering, DB config, channel-gap downgrade/suppression). `logger` may import `channelGapBreaker`; `channelGapBreaker` uses console only and never imports logger. No second logging framework.

## ADR-0005: Persistence policy (accepted)
- Decision: small mutable state → `openStore` (`lowdbStore`, JSONL patch log); whole-state heavy caches → atomic JSON file (fbi exception; never patch-log); relational/index data → better-sqlite3; one writer per file, one open per process. Do not move more plugins onto `lowdbStore` until old-core compatibility decision resolves.

## ADR-0006: External plugin API compatibility (accepted)
- Decision: `@utils/*` modules and exports imported by any released plugin catalog are frozen public API. Refactors must keep re-exports/shims (`pluginManager.getPrefixes`) even when canonical implementation moves.
