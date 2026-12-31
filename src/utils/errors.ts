export function getErrorMessage(error: unknown, fallback = "未知错误"): string {
  if (!error) return fallback;
  if (typeof error !== "object" && typeof error !== "function") {
    return String(error);
  }
  const errObj = error as Record<string, unknown>;
  return (errObj.stderr as string) || (errObj.message as string) || String(error);
}

export function isMessageNotModifiedError(error: unknown): boolean {
  if (!error) return false;
  const err = error as {
    errorMessage?: unknown;
    message?: unknown;
    name?: unknown;
  };
  if (err.errorMessage === "MESSAGE_NOT_MODIFIED") return true;
  if (err.name === "MessageNotModifiedError") return true;
  const text = `${typeof err.message === "string" ? err.message : ""} ${
    typeof err.errorMessage === "string" ? err.errorMessage : ""
  }`;
  return /MESSAGE_NOT_MODIFIED|message (?:is )?not modified|message data is identical/i.test(text);
}

/**
 * Extract the code from an unknown caught error (e.g., Node.js errno codes).
 */
export function getErrorCode(error: unknown): string | undefined {
  if (
    error !== null &&
    error !== undefined &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code: unknown }).code === "string"
  ) {
    return (error as { code: string }).code;
  }
  return undefined;
}

/**
 * Narrow an unknown caught value to an Error instance.
 * Returns the Error if it is one, otherwise wraps it in a new Error.
 */
export function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(getErrorMessage(error));
}

/**
 * Extract stdout/stderr/message from a child_process.exec error (or any object
 * that carries those fields). Missing fields return empty strings.
 */
export function getExecErrorOutput(error: unknown): {
  stdout: string;
  stderr: string;
  message: string;
} {
  if (error !== null && error !== undefined && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    return {
      stdout: typeof obj.stdout === "string" ? obj.stdout : String(obj.stdout ?? "").trim(),
      stderr: typeof obj.stderr === "string" ? obj.stderr : String(obj.stderr ?? "").trim(),
      message: getErrorMessage(error),
    };
  }
  return { stdout: "", stderr: "", message: getErrorMessage(error) };
}
