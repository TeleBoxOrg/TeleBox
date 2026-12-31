import axios from "axios";
import {
  CLI_PLUGINS_INDEX_URL,
  PLUGINS_INDEX_URL,
  getCustomSourceConfig,
} from "./sourceConfig";
import { convertGithubToRawPluginUrl, normalizeGithubUrl } from "./urls";
import type { CustomSourceConfig, RemotePluginsIndex } from "./types";

export const REQUEST_TIMEOUT_MS = 20000;
export const MAX_RETRIES = 4;
export const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
export const DEFAULT_USER_AGENT = "TeleBox-TPM/1.0";
export const PANEL_USER_AGENT = "TeleBox-Panel-TPM/1.0";
export const DEFAULT_HEADERS = {
  "User-Agent": DEFAULT_USER_AGENT,
  Accept: "application/json, text/plain, */*",
};

function getErrorResponse(
  error: unknown,
): { status?: number; headers?: Record<string, any> } | undefined {
  if (axios.isAxiosError(error)) return error.response;
  const response = (error as { response?: unknown } | null)?.response;
  return response && typeof response === "object"
    ? (response as { status?: number; headers?: Record<string, any> })
    : undefined;
}

function getErrorStatus(error: unknown): number | undefined {
  const status = getErrorResponse(error)?.status;
  return typeof status === "number" ? status : undefined;
}

function getRetryDelayMs(error: unknown, attempt: number): number {
  const response = getErrorResponse(error);
  if (response?.status === 429) {
    const retryAfter = response.headers?.["retry-after"];
    if (typeof retryAfter === "string") {
      const seconds = Number.parseInt(retryAfter, 10);
      if (!Number.isNaN(seconds)) {
        return Math.max(0, seconds * 1000);
      }
      const date = Date.parse(retryAfter);
      if (!Number.isNaN(date)) {
        return Math.max(0, date - Date.now());
      }
    }
  }
  const base = 600 * Math.pow(2, attempt);
  const jitter = Math.floor(Math.random() * 250);
  return base + jitter;
}

async function lifecycleDelay(ms: number, label: string): Promise<void> {
  // Lazy require: tests of the shared TPM core must not eagerly load the
  // runtime/teleproto stack, and non-CLI callers have no generation context.
  const { tryGetCurrentGenerationContext } = require("../runtimeManager") as typeof import("../runtimeManager");
  const lifecycle = tryGetCurrentGenerationContext();
  if (lifecycle) {
    await lifecycle.delay(ms, { label });
    return;
  }
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export type FetchWithRetryRequest = (
  url: string,
  config: Record<string, any>,
) => Promise<{ status: number; data: any }>;

export type FetchWithRetry = typeof fetchWithRetry;

export interface FetchWithRetryOpts {
  userAgent?: string;
  /** Normalize github URLs (and strip query strings on raw.githubusercontent.com). Default true. */
  validateUrl?: boolean;
  /** Explicit alias/override for validateUrl. */
  normalizeUrl?: boolean;
  /**
   * "panel" (default): never throw on HTTP status (validateStatus always true),
   * return the response status/data for non-retryable statuses, retry
   * RETRYABLE_STATUS responses and network errors with fixed 400*(attempt+1)
   * backoff.
   * "cli": axios default validateStatus (non-2xx rejects), retry only
   * RETRYABLE_STATUS errors with Retry-After / exponential backoff and the
   * runtime generation delay, throw non-retryable errors immediately.
   */
  mode?: "panel" | "cli";
  /** Optional sleep override (alias for deps.sleep). */
  sleepFn?: (ms: number) => Promise<void>;
}

export interface FetchWithRetryDeps {
  /** Override the underlying HTTP GET (defaults to axios.get). */
  request?: FetchWithRetryRequest;
  /** Override the retry sleep (defaults to real delay). */
  sleep?: (ms: number) => Promise<void>;
}

export async function fetchWithRetry<T>(
  url: string,
  options?: Parameters<typeof axios.get>[1],
  opts?: FetchWithRetryOpts,
  deps?: FetchWithRetryDeps,
): Promise<{ status: number; data: T }> {
  const mode = opts?.mode ?? "panel";
  const shouldNormalize = opts?.normalizeUrl ?? opts?.validateUrl ?? true;
  const requestUrl = shouldNormalize ? normalizeGithubUrl(url) : url;
  const userAgent = opts?.userAgent ?? DEFAULT_HEADERS["User-Agent"];
  const headers = {
    ...DEFAULT_HEADERS,
    "User-Agent": userAgent,
    ...(options?.headers || {}),
  };
  const request: FetchWithRetryRequest =
    deps?.request ?? ((u, config) => axios.get(u, config));
  const sleepOverride = deps?.sleep ?? opts?.sleepFn;

  if (mode === "cli") {
    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const res = await request(requestUrl, {
          timeout: REQUEST_TIMEOUT_MS,
          ...options,
          headers,
        });
        return { status: res.status, data: res.data as T };
      } catch (error) {
        lastError = error;
        const status = getErrorStatus(error);
        if (!status || !RETRYABLE_STATUS.has(status) || attempt === MAX_RETRIES) {
          throw error;
        }
        const delay = getRetryDelayMs(error, attempt);
        if (sleepOverride) {
          await sleepOverride(delay);
        } else {
          await lifecycleDelay(delay, "tpm:fetch-retry");
        }
      }
    }
    throw lastError;
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await request(requestUrl, {
        timeout: REQUEST_TIMEOUT_MS,
        ...options,
        headers,
        responseType: options?.responseType === "text" ? "text" : "json",
        validateStatus: () => true,
      });
      if (RETRYABLE_STATUS.has(res.status) && attempt < MAX_RETRIES) {
        if (sleepOverride) {
          await sleepOverride(400 * (attempt + 1));
        } else {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
        continue;
      }
      return { status: res.status, data: res.data as T };
    } catch (e: unknown) {
      lastErr = e;
      if (attempt < MAX_RETRIES) {
        if (sleepOverride) {
          await sleepOverride(400 * (attempt + 1));
        } else {
          await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
        }
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function defaultPanelLog(msg: string): void {
  // Lazy require: importing the TPM core should not eagerly load the logger
  // console override in unit tests / CLI contexts.
  const { logger } = require("@utils/logger") as typeof import("@utils/logger");
  logger.info(msg);
}

export interface MergedRemotePluginsIndexOpts {
  /** Defaults to the tpm.ts User-Agent ("TeleBox-TPM/1.0"). */
  userAgent?: string;
  /** Log sink override (defaults to console.log for cli, logger.info for panel). */
  log?: (msg: string) => void;
  /** "cli" (default) keeps tpm.ts URLs/log strings/fetch behaviour; "panel" keeps tpmService behaviour. */
  label?: "cli" | "panel";
  /** Official index URL override (defaults per label). */
  officialUrl?: string;
  getCustomSourceConfig?: () => Promise<CustomSourceConfig | null>;
  fetchIndex?: FetchWithRetry;
  fetchOpts?: FetchWithRetryOpts;
}

/** Fetch official + custom source index (custom overrides official). */
export async function getMergedRemotePluginsIndex(
  opts?: MergedRemotePluginsIndexOpts,
): Promise<RemotePluginsIndex> {
  const label = opts?.label ?? "cli";
  const isPanel = label === "panel";
  const userAgent = opts?.userAgent ?? DEFAULT_HEADERS["User-Agent"];
  const officialUrl =
    opts?.officialUrl ?? (isPanel ? PLUGINS_INDEX_URL : CLI_PLUGINS_INDEX_URL);
  const log: (msg: string) => void =
    opts?.log ?? (isPanel ? defaultPanelLog : (msg: string) => console.log(msg));
  const readCustomSourceConfig =
    opts?.getCustomSourceConfig ?? getCustomSourceConfig;
  const fetcher = opts?.fetchIndex ?? fetchWithRetry;
  const fetchOpts: FetchWithRetryOpts = {
    mode: isPanel ? "panel" : "cli",
    userAgent,
    normalizeUrl: !isPanel,
    ...opts?.fetchOpts,
  };

  const merged: RemotePluginsIndex = {};

  // Fetch official index first
  try {
    const officialRes = await fetcher<RemotePluginsIndex>(
      officialUrl,
      undefined,
      fetchOpts,
    );
    if (
      officialRes.status === 200 &&
      officialRes.data &&
      typeof officialRes.data === "object"
    ) {
      Object.assign(merged, officialRes.data);
    }
  } catch (error: unknown) {
    const errMsg = error instanceof Error ? error.message : String(error);
    log(
      isPanel
        ? `[panel-tpm] 官方源失败: ${errMsg}`
        : `[TPM] 获取官方插件源失败: ${errMsg}`,
    );
  }

  // Merge custom source entries (override official)
  const customSource = await readCustomSourceConfig();
  if (customSource) {
    const rawUrl = convertGithubToRawPluginUrl(customSource.url);
    try {
      const customRes = await fetcher<RemotePluginsIndex>(
        rawUrl,
        undefined,
        fetchOpts,
      );
      if (
        customRes.status === 200 &&
        customRes.data &&
        typeof customRes.data === "object"
      ) {
        Object.assign(merged, customRes.data);
      }
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : String(error);
      log(
        isPanel
          ? `[panel-tpm] 自定义源失败: ${errMsg}`
          : `[TPM] 自定义插件源获取失败: ${errMsg}`,
      );
    }
  }

  return merged;
}
