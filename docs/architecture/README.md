# TeleBox Classic — Architecture Map

Last updated: 2026-12-31 · Branch: `refactor/arch-governance` (governance campaign)
This file is the canonical architecture reference for this repository. Keep it accurate when structure or contracts change.

## System shape

- Product: TeleBox Classic — Telegram userbot framework (teleproto edition).
- Entry points: `src/index.ts` (runtime: client → runtimeManager → pluginManager), `src/plugin/tpm.ts` (CLI, `npm run tpm`), `scripts/run-tsx.cjs` (TS loader used by scripts/PM2), `scripts/precompile-plugins.cjs` (plugins → `.plugin-cache`).
- User plugins: flat `<cwd>/plugins/*.ts` (runtime copies, TPM-managed); built-in system plugins: `src/plugin/*.ts` (21 files).
- Panel web app: `src/utils/panel/` + static SPA `src/utils/panel/webapp/{index.html,app.js,styles.css}`.

## Module map & dependency direction

```
src/index.ts
  └─ runtimeManager.ts ──┬─ loginManager.ts / conversation.ts / channelGapBreaker.ts
                         ├─ pluginManager.ts ── pluginBase.ts / aliasDB.ts / cronManager.ts
                         ├─ runtimeAccess.ts (late-bound accessors, breaks manager cycles)
                         └─ generationContext.ts (generation-based hot-reload lifecycle)

Foundation (platform-neutral): errors, asyncHelpers, htmlEscape, atomicWrite, startupHooks,
  lowdbStore (+lowdbNodeCompat), pathHelpers, prefixes (canonical, planned), generationContext,
  runtimeAccess, cronManager, teleboxInfoHelper, authGuards

Feature domains under src/utils/:
  panel/*        panel subsystem (httpServer, settingsRegistry, builtinProviders, aiPanelProviders,
                 tpmService, helpService, botService, auth, configStore, cloudflareTunnel, menuButton,
                 controller.ts shim → panelRuntime.ts orchestrator; index.ts barrel)
  tpm/*          TPM domain core shared by plugin/tpm.ts + panel/tpmService.ts
  versionSwitch* edition switch core (versionSwitch/{paths,layout,install,repo,process} behind
                 versionSwitchPaths.ts barrel; versionSwitchCore/State/Fs/Login/Progress/Controller)
  agent*         6-module agent subsystem (types/provider/tools/store/loop/plugin + agentCore barrel)
  leech/*        leech service (leechDB, leechService, messageSerializer, targetResolver, dateRange, ...)
  accessListDb.ts + accessListCommands.ts   shared sudo/sure storage + handlers
  logger.ts      canonical logging pipeline (installs global console interception; persists config)
  channelGapBreaker.ts  per-channel PTS failure circuit breaker (uses console only; no logger import)

src/plugin/*   built-in system plugins (21): agent alias bf debug exec help kitt leech loglevel memory
               panel ping prefix re reload sendLog sudo sure switch tpm update
src/hook/      teleproto patch layer
```

Dependency rules:

- `src/utils/**` → `src/plugin/**`: forbidden (0 edges at baseline in Classic).
- No top-level static import cycles in `src/**`.
- `logger.ts` → `channelGapBreaker.ts` is allowed; `channelGapBreaker.ts` → `logger.ts` is forbidden.
- `pluginManager.ts` re-exports `getPrefixes` for external plugin compatibility; the canonical implementation belongs in `@utils/prefixes` (core callers import from there).
- Do not split the built-in system plugins `tpm` / `status`-related (`reload`, `update`) — extract shared utils instead (recorded product constraint).

## Classic edition notes

- Platform: teleproto 1.236.0. Messages are `Api.Message`; text via `msg.message` (or the `CustomMessage.text` getter); HTML edits use `parseMode: "html"`.
- `logger.ts` globally intercepts `console.*` — every `console.log/warn/error` in core or plugins flows through one pipeline (formatting, level filter, DB config, channel-gap downgrade/suppression). Direct `logger.info/warn/error` methods delegate back into the overridden console; do not add a second logging backend.
- `channelGapBreaker.ts` is wired from `logger.ts`'s console interception (`recordChannelGapFailure` / `isChannelCircuitBroken`). It logs via `console.log` only and must stay logger-import-free.
- Entry default plugin paths: `USER_PLUGIN_PATH = <cwd>/plugins`, `DEFAUTL_PLUGIN_PATH = <cwd>/src/plugin` (typo in identifier is internal legacy; rename in cleanup batch without changing behavior).
- Auto-update: `src/plugin/update.ts` reacts to GitHubBot notices and pulls Plugin/Core repos; disabled when `~/.telebox/auto_update.json` is absent.


## Cross-edition shared surface policy

Classic (`TeleBox`) and Next (`TeleBox-Next`) are separate products; mtcute code must never enter Classic and teleproto code must never enter Next. Platform-neutral utilities stay converged and are the intended sync surface. At the governance baseline:

- 91 `src` files are common by path; 20 byte-identical; 71 differ (mostly platform APIs). 16 common files expose different export sets.
- Planned convergence (tracked in TASK_POOL): `asyncHelpers`, `htmlEscape`, `errors`/`errorHelpers`, `startupHooks`, `accessList*`, `aliasDB` cache, `tpm/*`, `versionSwitch/*`, `panelRuntime` cycle breaker, `no-cycles` tests, CI/test harness.

Rule: when fixing/refactoring a shared platform-neutral module, diff both editions and land the change in both (as separate commits per repo). Keep platform deltas explicit and documented instead of accidental drift.


## State ownership map

| State | Location | Owner (single writer) | Notes |
|---|---|---|---|
| Runtime config | `<cwd>/config.json` | `src/utils/apiConfig.ts` / runtime | gitignored; edition-specific keys |
| Auto-update + autofix state | `~/.telebox/auto_update.json`, `~/.telebox/autofix.json` | `src/plugin/update.ts` | auto-update disabled when file absent |
| Per-plugin data / caches | `<cwd>/assets/<plugin>/...` | owning plugin via `createDirectoryInAssets()` (`@utils/pathHelpers`) | small mutable state via `openStore` (`*.jsonl`), whole-state caches as atomic JSON when documented (e.g. fbi) |
| Logger config | `assets/logger/config.json` | `src/utils/logger.ts` | log level; DB opened through `openStore` |
| Panel config | `assets/panel/config.json` | `src/utils/panel/configStore.ts` | via `openStore` |
| User plugins (runtime copies) | `<cwd>/plugins/*.ts` | TPM (`src/plugin/tpm.ts`) | flat single-file layout, gitignored; runtime loader only reads top-level `*.ts` |
| Precompiled plugin cache | `<cwd>/.plugin-cache/plugins/*.js` | `scripts/precompile-plugins.cjs` | gitignored build cache |
| Temp / backups | `<cwd>/temp/` | TPM backup helpers / leech | gitignored |
| Edition switch state | `~/.telebox-switch/{paths,state}.json`, `sessions/`, `plugin-repos/`, backups | `src/utils/versionSwitch*` | shared across editions; paths.json maps editions to repo roots |
| Logs | PM2 stdout/stderr + console interception | `src/utils/logger.ts` + PM2 | journald volatile — pull logs promptly |


## Enforced invariants & verification

| Gate | Command | Scope |
|---|---|---|
| Typecheck | `npm run typecheck` (`tsc --noEmit`, TypeScript 7 native, ~1–2 s) | `src/**/*` + `plugins/**/*` |
| Unit / architecture tests | `npm test` (`node scripts/run-tsx.cjs --test scripts/*.test.cjs tests/*.test.cjs`) | node:test harness, no network |
| CI | `.github/workflows/ci.yml` | `npm ci`, `tsc --noEmit`, `npm test` (TMPDIR set) on `main` push + PRs |
| Static cycle guard | `tests/no-cycles.test.cjs` | zero static SCCs + panel/versionSwitch dependency direction (see module map) |
| Smoke import | `node scripts/run-tsx.cjs ./scripts/smoke-import-all.cjs` | opt-in manual sweep |

Rules that must stay machine-checked (expand the guard tests as batches land):

1. `src/utils/**` never imports `src/plugin/**` (neither statically nor via lazy `require`).
2. `src/**` has zero top-level static import cycles; any intentional lazy boundary is explicit and covered by a test.
3. Foundation modules (`errors`, `asyncHelpers`, `htmlEscape`, `atomicWrite`, `startupHooks`, `lowdbStore`, `pathHelpers`, `prefixes`) must not import runtime/manager/plugin modules.
4. `logger.ts` may depend on `channelGapBreaker.ts`; the reverse import is forbidden (logging stays the outer edge).
5. Core code imports `getPrefixes` from `@utils/prefixes`; `pluginManager` keeps a re-export for external plugins (frozen public API).
6. Plugins resolved from `plugins/*.ts` are single-file, platform-edition code (see plugin repos).


## Plugin runtime contract (hard external contract)

Plugins live in a separate repository (`TeleBoxOrg/TeleBox-Plugins` / `TeleBox-Next-Plugins`) and are installed by TPM from `plugins.json` entries: one raw `.ts` URL per plugin, written to `<cwd>/plugins/<name>.ts`. The runtime loader (`pluginManager.setPlugins`) reads only top-level `*.ts` files and expects a default export that is a `Plugin` instance (`isValidPlugin`).

Consequences that constrain every core change:

- A plugin is a **single self-contained `.ts` file**; no sibling-module imports.
- Plugin code shipped via `plugins.json` must load on older core releases (TPM auto-updates plugins on startup). Only `@utils/*` modules that have existed in released cores are part of the frozen plugin-utils contract; adding a new `@utils/*` module import in many plugins is a breaking change for old cores.
- `pluginManager` loads `<cwd>/plugins/*.ts` first and `src/plugin/*.ts` second, so built-in plugins win command collisions. A catalog plugin must never reuse a built-in plugin name.
- External npm dependencies used by plugins are installed at runtime through `@utils/npm_install` (never added to core `package.json` for a plugin's sake); core `package.json` only guarantees its own direct runtime dependencies.
- Classic platform API: `teleproto` (`Api.Message`, `msg.message`, `parseMode: "html"`); Next platform API: `@mtcute/*` (`MessageContext`, `msg.text`, `thtml`/`html`). Cross-edition code is strictly forbidden.


## Duplicate implementations & tech inventory (audit baseline)

### Duplicate / divergent implementations in this repo

- `src/plugin/tpm.ts` (1451 lines): the download+backup+write block for plugin files is repeated in 4 places (`plugin/tpm.ts` ~238, ~324, ~444, ~1179) — candidate for one canonical helper with backup semantics + tests.
- `src/utils/panel/tpmService.ts` still duplicates parts of `plugin/tpm.ts`; shared TPM core already extracted to `src/utils/tpm/{types,urls,sourceConfig,remoteIndex,localDb}.ts` (2026-12-31 refactor).
- `logger.isChannelGapFailure()` contains redundant sub-clauses (the `fetchChannelDifference` branch repeats checks already done unconditionally) — simplify while adding tests.
- `asyncHelpers.ts` lacks `withRetry`/`RetryOptions` which exist in Next; `errors.ts` vs Next `errorHelpers.ts` split semantics (unify; see ADR-0005).
- `htmlEscape.ts` already has `codeTag` (Next lacks it) — union in Next batch, not a Classic change.
- All 110+ external plugins import `getPrefixes` from `@utils/pluginManager` (610-line loader module) — canonical module split planned (`@utils/prefixes` re-exported by pluginManager).
- `src/utils/panel/*` 5 files differ from Next's copies despite docs claiming "COMPLETELY SHARED" (`controller.ts` split here; `builtinProviders.ts`, `tpmService.ts`, `cloudflareTunnel.ts`, `menuButton.ts` diffs) — document and converge shared parts.
- `accessListDb.ts` + `accessListCommands.ts` are the canonical sudo/sure implementation (Next still has parallel copies) — keep as reference for porting.
- `src/utils/agentFormat.ts` exists only here (Next `agentLoop/agentPlugin` inline formatting) — port to Next.


## Spec deviations / debt ledger

### Open deviations / debt

1. `pluginManager` owns `getPrefixes` (prefix env/config resolution) → extract `src/utils/prefixes.ts`, re-export for compat, migrate core callers.
2. No global cycle/layer guard yet: `no-cycles.test.cjs` checks panel + versionSwitch only. `src/` happens to have 0 static SCCs and 0 utils→plugin edges at baseline — pin globally.
3. `DEFAUTL_PLUGIN_PATH` typo (internal).
4. `logger.ts` ↔ `channelGapBreaker.ts` direction is one-way here but undocumented in code/tests; pin with guard.
5. `TELEBOX_DEVELOPMENT.md` (87 KB) is the legacy dev narrative; this directory is the normative architecture source. Do not delete TELEBOX_DEVELOPMENT.md during cleanup (recorded rule).
6. `node_modules/.gitkeep` tracked intentionally by `.gitignore` negation.
7. Cross-repo: Classic plugin catalog has duplicate builtin `exec` entry with legacy underscore URL (`TeleBox_Plugins`) — plugin repo task.

### Verification baseline (this branch start)

- `tsc --noEmit`: exit 0, ~2.0 s (TypeScript 7).
- `npm test`: 148 tests pass, 0 fail (~12 s), TMPDIR set.
- Static graph: 109 `src` nodes / 296 static edges; static SCCs = 0; lazy-only SCC = panel runtime cycle breaker (`httpServer` lazily requires `panelRuntime`); `src/utils → src/plugin` = 0.
- Top fan-in: `pluginManager` 28, `pluginBase` 23, `runtimeManager` 19, `pathHelpers` 19, `logger` 13, `htmlEscape` 13, `lowdbStore` 10.


## Tooling & tech stack

- Runtime: Node 24.x, TypeScript 7.0.2 (`tsc --noEmit`), `scripts/run-tsx.cjs` with esbuild-register (Classic) / custom esbuild hooks (Next), esbuild 0.28.
- Persistence: lowdb 8 wrapper `@utils/lowdbStore` (`openStore`), better-sqlite3 13, plain JSON for documented whole-state caches.
- Messaging: teleproto 1.236.0 (Api.Message, parseMode HTML); telegraf 4.x for panel companion bot.
- Utilities: axios, dayjs, cron, cheerio, sharp, canvas, archiver, p-limit, js-yaml, opencc-js, modern-gif, ssh2, lodash, big-integer, @modelcontextprotocol/sdk, dotenv, tsconfig-paths.
- Tests: `node:test` via `scripts/run-tsx.cjs --test` (see invariant table). CI: `.github/workflows/ci.yml`.
