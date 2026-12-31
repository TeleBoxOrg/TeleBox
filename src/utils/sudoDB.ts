import { AccessListDB } from "./accessListDb";
import { createDirectoryInAssets } from "./pathHelpers";
import path from "path";

class SudoDB extends AccessListDB {
  constructor(
    dbPath: string = path.join(createDirectoryInAssets("sudo"), "sudo.db")
  ) {
    super(dbPath);
  }

  /**
   * 检查用户是否存在
   */
  public has(uid: number): boolean {
    const row = this.db.prepare("SELECT 1 FROM users WHERE uid = ?").get(uid);
    return !!row;
  }
}

export { SudoDB };
export type { UserRecord, ChatRecord } from "./accessListDb";
