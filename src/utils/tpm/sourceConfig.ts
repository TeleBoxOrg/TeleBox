import fs from "fs";
import path from "path";
import { createDirectoryInAssets } from "@utils/pathHelpers";
import type { CustomSourceConfig } from "./types";

/**
 * Official plugin index URL used by the Panel TPM service.
 * Note: src/plugin/tpm.ts historically uses the hyphenated repo URL
 * (CLI_PLUGINS_INDEX_URL); both values are kept verbatim to avoid changing
 * either caller's network behaviour.
 */
export const PLUGINS_INDEX_URL =
  "https://raw.githubusercontent.com/TeleBoxOrg/TeleBox_Plugins/main/plugins.json";

/** Legacy CLI plugin index URL used by src/plugin/tpm.ts. */
export const CLI_PLUGINS_INDEX_URL =
  "https://raw.githubusercontent.com/TeleBoxOrg/TeleBox-Plugins/main/plugins.json";

const CUSTOM_SOURCE_CONFIG_PATH = path.join(
  createDirectoryInAssets("tpm"),
  "source.json",
);

export function getCustomSourceConfigPath(): string {
  try {
    return path.join(createDirectoryInAssets("tpm"), "source.json");
  } catch {
    return CUSTOM_SOURCE_CONFIG_PATH;
  }
}

export async function getCustomSourceConfig(): Promise<CustomSourceConfig | null> {
  try {
    const cfgPath = getCustomSourceConfigPath();
    if (!fs.existsSync(cfgPath)) return null;
    const raw = fs.readFileSync(cfgPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export async function setCustomSourceConfig(url: string): Promise<void> {
  const cfgPath = getCustomSourceConfigPath();
  fs.writeFileSync(cfgPath, JSON.stringify({ url }, null, 2));
}

export async function clearCustomSourceConfig(): Promise<void> {
  const cfgPath = getCustomSourceConfigPath();
  if (fs.existsSync(cfgPath)) {
    fs.unlinkSync(cfgPath);
  }
}
