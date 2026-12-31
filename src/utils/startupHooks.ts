export type StartupHook = () => Promise<void> | void;

const REGISTRY = Symbol.for("telebox.startupHooks");

function registry(): Map<string, StartupHook> {
  const g = globalThis as any;
  if (!g[REGISTRY]) g[REGISTRY] = new Map<string, StartupHook>();
  return g[REGISTRY];
}

export function registerStartupHook(name: string, hook: StartupHook): void {
  registry().set(name, hook);
}

export async function runStartupHooks(): Promise<void> {
  for (const [name, hook] of registry()) {
    void Promise.resolve()
      .then(hook)
      .catch((err) => console.warn(`[RUNTIME] ${name}:`, err));
  }
}
