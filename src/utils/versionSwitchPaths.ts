/**
 * Path + process helpers for version switch.
 *
 * Default layout (flat / sibling dirs):
 *   /root/telebox          TeleBox (teleproto)
 *   /root/telebox-next     TeleBox-Next (mtcute)
 *
 * Legacy nested layout (still supported):
 *   <runtimeHome>/         e.g. ~/telebox
 *     telebox-classic/     TeleBox (teleproto)
 *     telebox-next/        TeleBox-Next (mtcute)
 *
 * Flat installs are the default — no restructuring needed. If a user has an
 * old nested layout, it is detected and used as-is. PM2 --cwd always points
 * at the edition root, whether flat or nested.
 *
 * Never spawn bare "npx"/"tsx" from PATH — use process.execPath + run-tsx.cjs.
 */

export type { EditionLayout, NestedLayout } from "./versionSwitch/paths";
export {
  PEER_DIR_NAME,
  detectEdition,
  hasUsableNodeModules,
  isRunnableRepo,
  findCurrentInstallRoot,
  resolveRuntimeHome,
} from "./versionSwitch/paths";

export {
  completePendingNest,
  convertNestedToFlat,
  ensureNestedLayout,
} from "./versionSwitch/layout";

export {
  resolveRepoRoot,
  prepareEdition,
  resolveRepoRoots,
  resolvePluginIndexPath,
} from "./versionSwitch/repo";

export type { SpawnTsxOptions } from "./versionSwitch/process";
export {
  spawnTsxSync,
  spawnTsxDetached,
  PM2_PROCESS_NAMES,
  pm2StartEdition,
} from "./versionSwitch/process";
