const CMD_PATTERN = /^[a-z0-9_]+$/i;

// aliasDB returns a fresh Map instance whenever the alias cache refreshes, so
// keying by Map reference never serves stale maxAliasWords.
const maxAliasWordsCache = new WeakMap<Map<string, string>, number>();

export function computeMaxAliasWords(aliasMap: Map<string, string>): number {
  let max = 0;
  for (const key of aliasMap.keys()) {
    const count = key.trim().split(/\s+/).filter(Boolean).length;
    if (count > max) max = count;
  }
  return max;
}

function getMaxAliasWords(aliasMap: Map<string, string>): number {
  let cached = maxAliasWordsCache.get(aliasMap);
  if (cached === undefined) {
    cached = computeMaxAliasWords(aliasMap);
    maxAliasWordsCache.set(aliasMap, cached);
  }
  return cached;
}

export function parseCommandText(
  text: string,
  prefixes: string[],
  aliasMap: Map<string, string>,
  maxAliasWords?: number
): string | null {
  const matched = prefixes.find((p) => text.startsWith(p));
  if (!matched) return null;

  const rest = text.slice(matched.length).trim();
  if (!rest) return null;

  const parts = rest.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;

  const cap =
    maxAliasWords !== undefined ? maxAliasWords : getMaxAliasWords(aliasMap);
  const limit = Math.min(parts.length, cap);
  for (let i = limit; i >= 1; i--) {
    const candidate = parts.slice(0, i).join(" ");
    if (aliasMap.get(candidate)) {
      return candidate;
    }
  }

  const cmd = parts[0];
  return CMD_PATTERN.test(cmd) ? cmd : null;
}
