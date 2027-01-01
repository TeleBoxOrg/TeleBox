import fs from "fs";
import os from "os";
import path from "path";
import type { TeleBoxVersion } from "./versionSwitchCore";
import { atomicWriteFile } from "@utils/atomicWrite";
export type { TeleBoxVersion };

export interface NativeSessionSelection {
  kind: "native";
}

export interface ExternalSessionSelection {
  kind: "external";
  path: string;
  userId: string;
}

export type SessionSelection = NativeSessionSelection | ExternalSessionSelection;

export interface PendingLogin {
  target: TeleBoxVersion;
  expectedUserId: string;
  phone: string;
  expiresAt: number;
}

export interface SwitchNotification {
  chatId: number;
  msgId: number;
  target: TeleBoxVersion;
  /** Optional human-readable migration summary shown after switch completes. */
  summary?: string;
  /** Populated on rollback so the source version can report the failure reason. */
  failureReason?: string;
}

export interface VersionSwitchState {
  schemaVersion: 1;
  activeVersion: TeleBoxVersion | null;
  sessions: Record<TeleBoxVersion, SessionSelection>;
  pendingTransaction: string | null;
  pendingLogin: PendingLogin | null;
  pendingNotification: SwitchNotification | null;
  stagedSecrets: Partial<Record<"password" | "code", string>>;
}

export const DEFAULT_SWITCH_HOME = path.join(os.homedir(), ".telebox-switch");

function stateFile(home: string): string {
  return path.join(home, "state.json");
}

function atomicWrite(file: string, content: string, mode = 0o600): void {
  atomicWriteFile(file, content, { mode, dirMode: 0o700 });
}

export function createDefaultSwitchState(): VersionSwitchState {
  return {
    schemaVersion: 1,
    activeVersion: null,
    sessions: {
      teleproto: { kind: "native" },
      mtcute: { kind: "native" },
    },
    pendingTransaction: null,
    pendingLogin: null,
    pendingNotification: null,
    stagedSecrets: {},
  };
}

function isSelection(value: unknown): value is SessionSelection {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (candidate.kind === "native") return true;
  return candidate.kind === "external"
    && typeof candidate.path === "string"
    && typeof candidate.userId === "string";
}

function isPendingLogin(value: unknown): value is PendingLogin | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.target === "teleproto" || candidate.target === "mtcute")
    && typeof candidate.expectedUserId === "string"
    && typeof candidate.phone === "string"
    && typeof candidate.expiresAt === "number";
}

function isStagedSecrets(
  value: unknown,
): value is Partial<Record<"password" | "code", string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return Object.entries(candidate).every(([key, secretPath]) =>
    (key === "password" || key === "code") && typeof secretPath === "string"
  );
}

function isSwitchNotification(value: unknown): value is SwitchNotification | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.chatId === "number"
    && typeof candidate.msgId === "number"
    && (candidate.target === "teleproto" || candidate.target === "mtcute")
    && (candidate.summary === undefined || typeof candidate.summary === "string")
    && (candidate.failureReason === undefined || typeof candidate.failureReason === "string");
}

function isState(value: unknown): value is VersionSwitchState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<VersionSwitchState>;
  return candidate.schemaVersion === 1
    && (candidate.activeVersion === null
      || candidate.activeVersion === "teleproto"
      || candidate.activeVersion === "mtcute")
    && Boolean(candidate.sessions)
    && isSelection(candidate.sessions?.teleproto)
    && isSelection(candidate.sessions?.mtcute)
    && (candidate.pendingTransaction === null
      || typeof candidate.pendingTransaction === "string")
    && isPendingLogin(candidate.pendingLogin)
    && isSwitchNotification(candidate.pendingNotification)
    && isStagedSecrets(candidate.stagedSecrets);
}

export function loadSwitchState(home = DEFAULT_SWITCH_HOME): VersionSwitchState {
  const file = stateFile(home);
  if (!fs.existsSync(file)) return createDefaultSwitchState();
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  if (!isState(parsed)) throw new Error(`Invalid switch state: ${file}`);
  return parsed;
}

export function saveSwitchState(
  state: VersionSwitchState,
  home = DEFAULT_SWITCH_HOME,
): void {
  if (!isState(state)) throw new Error("Refusing to write invalid switch state");
  atomicWrite(stateFile(home), `${JSON.stringify(state, null, 2)}\n`);
}

export function resolveExternalSessionPath(
  version: TeleBoxVersion,
  home = DEFAULT_SWITCH_HOME,
): string | null {
  const selection = loadSwitchState(home).sessions[version];
  return selection.kind === "external" ? selection.path : null;
}
