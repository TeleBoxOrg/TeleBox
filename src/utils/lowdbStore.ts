import { open, type Db } from "lowdb";
import fs from "fs";
import path from "path";

/**
 * lowdb 8 store layer.
 *
 * lowdb 8 replaced the Low/JSONFile adapter API with `open()` + a JSONL
 * patch log: synchronous open, draft-based `update()`, a live read-only
 * `data` proxy, crash-safe line appends and compaction on close. This
 * module owns that engine and exposes the mutable `data` + `write()`
 * surface the rest of the codebase (core + 60 plugins) already speaks,
 * so the storage upgrade stays in one place.
 *
 * `data` is a recording proxy. Reads resolve through the engine's live
 * read-only view; a mutation shallow-copies only the ancestor spine of
 * its path into an overlay (path-level copy-on-write) and records the
 * change. write() replays exactly those paths through db.update(), so
 * the patch log carries minimal ops and multi-megabyte stores (the fbi
 * cache) never get deep-cloned or whole-state-replaced per write — both
 * of which OOM the 512 MB heap under live traffic.
 *
 * Legacy lowdb 7 `.json` files are migrated on first open: the parsed
 * snapshot becomes the first JSONL line, then the legacy file is removed
 * so a store has exactly one source of truth.
 *
 * One open per file per process (lowdb 8 enforces it). The registry lives
 * on globalThis so plugin hot-reload (require.cache invalidation) reuses
 * the live store instead of reopening a held file.
 */
export interface Store<T> {
  /** Mutable working state, lowdb 7 semantics. Persist with write(). */
  data: T;
  /** Appends the recorded changes to the patch log. Resolves once written. */
  write(): Promise<void>;
  /** Refreshes data from the engine, dropping uncommitted changes. */
  read(): Promise<void>;
  /** Native lowdb 8 draft mutation, for call sites written against 8. */
  update(fn: (draft: T) => void): void;
  /** Releases the file, compacting the log to a single snapshot line. */
  close(): void;
}

const REGISTRY = Symbol.for("telebox.lowdbStore.registry");

function registry(): Map<string, Store<any>> {
  const g = globalThis as any;
  if (!g[REGISTRY]) g[REGISTRY] = new Map<string, Store<any>>();
  return g[REGISTRY];
}

function jsonlPath(file: string): string {
  if (file === ":memory:") return file;
  if (file.endsWith(".jsonl")) return file;
  if (file.endsWith(".json")) return file.slice(0, -".json".length) + ".jsonl";
  return file + ".jsonl";
}

function migrateLegacy(jsonl: string): void {
  if (fs.existsSync(jsonl)) return;
  const legacy = jsonl.slice(0, -".jsonl".length) + ".json";
  if (!fs.existsSync(legacy)) return;
  const data = JSON.parse(fs.readFileSync(legacy, "utf8"));
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`lowdbStore: legacy store ${legacy} is not an object`);
  }
  const tmp = jsonl + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(data) + "\n");
  fs.renameSync(tmp, jsonl);
  fs.unlinkSync(legacy);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

type Op = { path: string[]; key: string; del?: boolean; value?: any };
type RootOp = { root: any };

const keyOf = (p: string[]) => JSON.stringify(p);

/**
 * Mutable recording view. `resolve` reads the live state (overlay first,
 * engine otherwise); `ensureSpine` shallow-copies the ancestors of a path
 * into the overlay so mutations never touch the engine before write().
 */
function recording(
  resolve: (p: string[]) => any,
  ensureSpine: (p: string[]) => void,
  ops: (Op | RootOp)[],
  dropSubtree?: (p: string[]) => void,
): any {
  // Deep plain snapshot of a path that honors every pending overlay node
  // below it. A shallow resolve(path) sees stale child references (the
  // overlay only replaces the cloned nodes), so JSON.stringify on a view
  // would silently drop mutations made below that path.
  function materialize(p: string[]): any {
    const node = resolve(p);
    if (Array.isArray(node)) return node.map((_, i) => materialize([...p, String(i)]));
    if (node && typeof node === "object") {
      const out: Record<string, any> = {};
      for (const key of Object.keys(node)) out[key] = materialize([...p, key]);
      return out;
    }
    return node;
  }
  const proxies = new Map<string, any>();
  const proxyPaths = new WeakMap<object, string>();
  function view(path: string[]): any {
    const key = keyOf(path);
    let proxy = proxies.get(key);
    if (proxy === undefined) {
      const current = resolve(path);
      const target = Array.isArray(current) ? [] : {};
      proxy = new Proxy(target, {
        get(_t, prop) {
          if (prop === "toJSON") return () => materialize(path);
          const node = resolve(path);
          if (node == null) return undefined;
          if (typeof prop === "symbol") return Reflect.get(node, prop);
          const value = resolve([...path, prop]);
          if (typeof value !== "object" || value === null) return value;
          return view([...path, prop]);
        },
        set(_t, prop, value) {
          if (typeof prop === "symbol") {
            const node = resolve(path);
            return node == null ? false : Reflect.set(node, prop, value);
          }
          // Self-reassignment of the live recording proxy for this exact path
          // (e.g. `const list = db.data.arr; list.push(x); db.data.arr = list;`):
          // pending mutations through the proxy are already recorded in overlay & ops.
          if (
            typeof value === "object" &&
            value !== null &&
            proxyPaths.get(value) === keyOf([...path, prop])
          ) {
            return true;
          }
          // Store a plain copy BEFORE dropSubtree() wipes overlay nodes that
          // `value` may reference (directly or nested inside an object/array);
          // keeping proxies in the overlay would make path resolution recurse.
          const stored = typeof value === "object" && value !== null ? clone(value) : value;
          ensureSpine(path);
          // A replaced property invalidates any overlay copies of its
          // previous value or descendants; otherwise reads keep resolving
          // the stale shadowed copy until write().
          dropSubtree?.([...path, prop]);
          proxies.clear();
          const parent = resolve(path);
          const ok = Reflect.set(parent, prop, stored);
          if (ok) ops.push({ path, key: prop, value: Reflect.get(parent, prop) });
          return ok;
        },
        deleteProperty(_t, prop) {
          if (typeof prop === "symbol") {
            const node = resolve(path);
            return node == null ? false : Reflect.deleteProperty(node, prop);
          }
          ensureSpine(path);
          dropSubtree?.([...path, prop]);
          proxies.clear();
          const ok = Reflect.deleteProperty(resolve(path), prop);
          if (ok) ops.push({ path, key: prop, del: true });
          return ok;
        },
        ownKeys() {
          const node = resolve(path);
          return node == null ? [] : Reflect.ownKeys(node);
        },
        getOwnPropertyDescriptor(_t, prop) {
          const node = resolve(path);
          if (node == null) return undefined;
          const desc = Reflect.getOwnPropertyDescriptor(node, prop);
          if (desc && "value" in desc && typeof desc.value === "object" && desc.value !== null) {
            desc.value = view([...path, prop as string]);
          }
          return desc;
        },
        has(_t, prop) {
          const node = resolve(path);
          return node != null && prop in node;
        },
      });
      proxies.set(key, proxy);
      proxyPaths.set(proxy, key);
    }
    return proxy;
  }
  return { view: view([]), invalidate: () => proxies.clear() };
}

function applyOps(draft: any, ops: (Op | RootOp)[]): void {
  for (const op of ops) {
    if ("root" in op) {
      for (const key of Object.keys(draft)) delete draft[key];
      for (const key of Object.keys(op.root)) draft[key] = op.root[key];
      continue;
    }
    let node = draft;
    for (const segment of op.path) node = node[segment];
    if (op.del) delete node[op.key];
    else node[op.key] = op.value;
  }
}

export async function openStore<T extends object>(file: string, init: T): Promise<Store<T>> {
  const target = jsonlPath(file);
  if (target !== ":memory:") {
    const cached = registry().get(target);
    if (cached) return cached as Store<T>;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    migrateLegacy(target);
  }
  const db = open(target, init as any) as Db<T>;
  const overlay = new Map<string, any>();
  const ops: (Op | RootOp)[] = [];
  function resolve(p: string[]): any {
    let node: any = overlay.get(keyOf([])) ?? db.data;
    for (let i = 0; i < p.length; i++) {
      if (node == null) return undefined;
      const ov = overlay.get(keyOf(p.slice(0, i + 1)));
      node = ov !== undefined ? ov : node[p[i]];
    }
    return node;
  }
  function ensureSpine(p: string[]): void {
    for (let i = 0; i <= p.length; i++) {
      const key = keyOf(p.slice(0, i));
      if (!overlay.has(key)) {
        // Clone the node AT this path (not its parent): p.slice(0, i) is the
        // container being copied. Cloning the parent copies the wrong level
        // (e.g. for ["users", id] it put a copy of the root under `users`),
        // so reads through a view returned root keys instead of the object's.
        const node =
          i === 0
            ? (overlay.get(keyOf([])) ?? db.data)
            : resolve(p.slice(0, i));
        if (Array.isArray(node)) overlay.set(key, node.slice());
        else if (node && typeof node === "object") overlay.set(key, { ...node });
        else overlay.set(key, {});
      }
    }
  }
  function dropSubtree(path: string[]): void {
    const prefix = keyOf(path);
    const childPrefix = prefix.slice(0, -1) + ",";
    for (const key of Array.from(overlay.keys())) {
      if (key === prefix || key.startsWith(childPrefix)) overlay.delete(key);
    }
  }
  const rec = recording(resolve, ensureSpine, ops, dropSubtree);
  const data = rec.view;
  const store: Store<T> = {
    get data() {
      return data;
    },
    set data(next: T) {
      const nextCopy = clone(next);
      overlay.clear();
      overlay.set(keyOf([]), nextCopy);
      ops.length = 0;
      ops.push({ root: nextCopy });
      rec.invalidate();
    },
    async write() {
      if (ops.length === 0) return;
      const pending = ops.slice();
      ops.length = 0;
      try {
        db.update((draft) => applyOps(draft, pending));
        overlay.clear();
        rec.invalidate();
      } catch (e) {
        ops.push(...pending);
        throw e;
      }
    },
    async read() {
      overlay.clear();
      ops.length = 0;
      rec.invalidate();
    },
    update(fn) {
      db.update(fn);
      overlay.clear();
      ops.length = 0;
      rec.invalidate();
    },
    close() {
      db.close();
      if (target !== ":memory:") registry().delete(target);
    },
  };
  if (target !== ":memory:") registry().set(target, store);
  return store;
}