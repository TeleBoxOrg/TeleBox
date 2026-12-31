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
