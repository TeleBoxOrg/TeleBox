/**
 * Compatibility layer for plugins written against lowdb 7's `lowdb/node`
 * entry point (`JSONFilePreset`, `JSONFile`, `Low`).
 *
 * lowdb 8 removed the `./node` export and replaced the Low/JSONFile adapter
 * API with `open()`. Core owns the supported store engine in lowdbStore.ts;
 * this module maps the old surface onto it so stale or locally modified
 * plugins keep loading after a core upgrade instead of dying with
 * ERR_PACKAGE_PATH_NOT_EXPORTED on first require.
 *
 * tsconfig paths maps `lowdb/node` here for both CJS require (tsconfig-paths)
 * and dynamic import() (esbuild-esm-loader).
 */
import { openStore, type Store } from "./lowdbStore";

/** lowdb 7 `JSONFilePreset(file, defaultData)` → mutable data + write(). */
export async function JSONFilePreset<T extends object>(
  file: string,
  defaultData: T,
): Promise<Store<T>> {
  return openStore<T>(file, defaultData);
}

/** lowdb 7 JSONFile adapter: only carries the filename for Low. */
export class JSONFile<T extends object = Record<string, unknown>> {
  public readonly filename: string;

  constructor(filename: string) {
    this.filename = filename;
  }
}

/**
 * Minimal lowdb 7 `Low` compatible wrapper. Constructed synchronously, opens
 * the backing store lazily on read()/write()/update().
 */
export class Low<T extends object = Record<string, unknown>> {
  public data: T;
  private store: Store<T> | null = null;
  private storePromise: Promise<Store<T>> | null = null;

  constructor(
    private readonly adapter: JSONFile<T> | string,
    defaultData?: T,
  ) {
    this.data = (defaultData ?? {}) as T;
  }

  private get file(): string {
    return typeof this.adapter === "string" ? this.adapter : this.adapter.filename;
  }

  private async open(): Promise<Store<T>> {
    if (this.store) return this.store;
    if (!this.storePromise) {
      this.storePromise = openStore<T>(this.file, this.data);
    }
    this.store = await this.storePromise;
    return this.store;
  }

  async read(): Promise<void> {
    const store = await this.open();
    this.data = store.data;
  }

  async write(): Promise<void> {
    const store = await this.open();
    if (this.data !== store.data) {
      store.data = this.data;
    }
    await store.write();
  }

  async update(fn: (data: T) => void): Promise<T> {
    const store = await this.open();
    fn(store.data);
    this.data = store.data;
    await store.write();
    return store.data;
  }
}
