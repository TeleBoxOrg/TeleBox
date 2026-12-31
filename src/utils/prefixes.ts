export const DEFAULT_PREFIXES = [".", "。", "$"];
export const DEV_PREFIXES = ["!", "！"];

export function parsePrefixEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw.split(/\s+/g).filter((p) => p.length > 0);
}

export function resolveInitialPrefixes(
  envRaw: string | undefined,
  nodeEnv: string | undefined
): { prefixes: string[]; envOverridden: boolean } {
  const envPrefixes = parsePrefixEnv(envRaw);
  if (envPrefixes.length > 0) {
    return { prefixes: envPrefixes, envOverridden: true };
  }
  if (nodeEnv === "development") {
    return { prefixes: [...DEV_PREFIXES], envOverridden: false };
  }
  return { prefixes: [...DEFAULT_PREFIXES], envOverridden: false };
}

export function formatPrefixesBanner(
  prefixes: string[],
  envOverridden: boolean
): string {
  return `[PREFIXES] ${prefixes.join(" ")} (${envOverridden ? "" : "可"}使用环境变量 TB_PREFIX 覆盖, 多个前缀用空格分隔)`;
}

const initial = resolveInitialPrefixes(
  process.env.TB_PREFIX,
  process.env.NODE_ENV
);
let prefixes = initial.prefixes;
console.log(formatPrefixesBanner(prefixes, initial.envOverridden));

export function getPrefixes(): string[] {
  return prefixes;
}

export function setPrefixes(newList: string[]): void {
  prefixes = newList;
}
