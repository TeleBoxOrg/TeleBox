import { AccessListMessagesDB } from "./accessListDb";
import { createDirectoryInAssets } from "./pathHelpers";
import path from "path";

class SureDB extends AccessListMessagesDB {
  constructor(
    dbPath: string = path.join(createDirectoryInAssets("sure"), "sure.db")
  ) {
    super(dbPath);
  }
}

export { SureDB };
export type { UserRecord, ChatRecord, MsgRecord } from "./accessListDb";
