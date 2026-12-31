export interface PluginRecord {
  url: string;
  desc?: string;
  _updatedAt: number;
  /** sha256 of content last written by TPM install/update; used to detect local edits */
  _contentHash?: string;
}

export type Database = Record<string, PluginRecord>;
export type PluginDatabase = Record<string, PluginRecord>;

export type RemotePluginInfo = { url: string; desc?: string; name?: string };
export type RemotePluginsIndex = Record<string, RemotePluginInfo>;

export interface CustomSourceConfig {
  url: string;
}
