/**
 * TeleBox Panel — runtime controller compatibility shim.
 * Implementation lives in ./panelRuntime; httpServer lazily requires
 * ./panelRuntime so httpServer can finish module evaluation before the
 * panel runtime module (which imports httpServer at top level) is loaded.
 */

export {
  ensurePanelProviders,
  teardownPanelProviders,
  applyPanelRuntimeFromConfig,
  shutdownPanelRuntime,
} from "./panelRuntime";
