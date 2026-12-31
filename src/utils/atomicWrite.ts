import fs from "fs";
import path from "path";

export interface AtomicWriteOptions {
  mode?: number;
  dirMode?: number;
}

export function atomicWriteFile(
  file: string,
  content: string | Buffer,
  options?: AtomicWriteOptions
): void {
  fs.mkdirSync(
    path.dirname(file),
    options?.dirMode === undefined
      ? { recursive: true }
      : { recursive: true, mode: options.dirMode }
  );
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(
    tmp,
    content,
    options?.mode === undefined ? undefined : { mode: options.mode }
  );
  fs.renameSync(tmp, file);
  if (options?.mode !== undefined) {
    fs.chmodSync(file, options.mode);
  }
}
