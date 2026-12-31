import fs from "fs";
import path from "path";
import { atomicWriteFile } from "@utils/atomicWrite";
import { createDirectoryInTemp } from "@utils/pathHelpers";

export interface WritePluginFileOptions {
  pluginName: string;
  pluginsDir: string;
  content: string;
  backupSuffix?: string;
  cleanupLegacyBackup?: boolean;
  backupDir?: string;
}

export interface WritePluginFileResult {
  filePath: string;
  backupPath?: string;
  removedLegacyBackupPath?: string;
}

export function writePluginFile(
  options: WritePluginFileOptions,
): WritePluginFileResult {
  const { pluginName, pluginsDir, content } = options;
  const backupSuffix = options.backupSuffix ?? ".ts.bak";
  const filePath = path.join(pluginsDir, `${pluginName}.ts`);

  let backupPath: string | undefined;
  if (fs.existsSync(filePath)) {
    const backupDir =
      options.backupDir ?? createDirectoryInTemp("plugin_backups");
    fs.mkdirSync(backupDir, { recursive: true });
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, -5);
    backupPath = path.join(backupDir, `${pluginName}_${timestamp}${backupSuffix}`);
    fs.copyFileSync(filePath, backupPath);
  }

  let removedLegacyBackupPath: string | undefined;
  if (options.cleanupLegacyBackup ?? false) {
    const legacyBackupPath = path.join(pluginsDir, `${pluginName}.ts.backup`);
    if (fs.existsSync(legacyBackupPath)) {
      fs.unlinkSync(legacyBackupPath);
      removedLegacyBackupPath = legacyBackupPath;
    }
  }

  atomicWriteFile(filePath, content);

  return { filePath, backupPath, removedLegacyBackupPath };
}
