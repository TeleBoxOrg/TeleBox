# Optimization Task Pool (Classic core)

Status legend: `todo` / `in-progress` / `done` / `pending-decision` (recorded, do not do without product decision) / `blocked`.

| ID | Priority | Status | Task | Notes / acceptance |
|---|---|---|---|---|
| C-01 | P0 | todo | Expand architecture guards: global zero static SCCs across `src/**`, `src/utils → src/plugin` forbidden (incl. lazy requires), foundation layer direction, logger↛channelGapBreaker reverse edge | `tests/no-cycles.test.cjs` + `tests/architecture.test.cjs`; tests must fail if rules violated (RED proof) |
| C-02 | P0 | todo | Extract canonical `@utils/prefixes` (`getPrefixes` + parsing) | `pluginManager` re-exports it unchanged (external plugin contract); migrate core callers; env `TB_PREFIX` behavior preserved; `tests/prefixes.test.cjs` |
| C-03 | P1 | todo | Consolidate `plugin/tpm.ts` 4× download/backup/write into one canonical helper | same backup naming/locations; tests in `tests/tpm-core.test.cjs`; keep `tpmService` API intact |
| C-04 | P1 | todo | Canonical union of `asyncHelpers` (`withRetry`), `errors` (getErrorCode/toError/getExecErrorOutput + unified `getErrorMessage` contract), match Next shared surface | pure functions; tests updated with edge-case cases; landed in both editions (separate commits) |
| C-05 | P2 | todo | Clean `logger.isChannelGapFailure` redundancy + add pure-function tests (extract helper if needed) | behavior must stay permissive (false positives documented); no change to console interception semantics |
| C-06 | P2 | todo | Rename internal `DEFAUTL_PLUGIN_PATH` → `DEFAULT_PLUGIN_PATH` | no behavioral change; grep no leftover refs |
| C-07 | P2 | todo | Update `TELEBOX_DEVELOPMENT.md` pointers to `docs/architecture/` (short note only, do not rewrite narrative) | doc-only |
| C-08 | P2 | todo | Re-audit dead exports across `src/utils` against both plugin repos (external references!) | only remove proven-unreferenced local-only exports; never remove documented/plugin-imported exports |
| C-09 | P2 | pending-decision | `docs` for panel shared surface — converge panel files with Next as Next ports arrive | see Next N-07/N-06 |
| C-10 | P3 | todo | Panel webapp audit (dead code, duplicate helpers in `webapp/app.js`) | only low-risk internal cleanup if clearly duplicated |

## Explicitly out of scope (recorded constraints)

- Do not split built-in system plugins `tpm` / `reload` / `update` (product constraint; shared utils only).
- Do not migrate fbi whole-state cache (`assets/fbi/cache.json`) to `openStore` (OOM rule).
- Do not change lowdb policy (unpinned, follows npm latest).
- Do not alter icon/assets contracts or `versionSwitchPaths.ts` compat exports.
