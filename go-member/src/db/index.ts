import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { config } from "dotenv";
import * as schema from "./schema";

// 先載 .env 再建 Pool:獨立 script(seed/migrate 等)直接 import db 時
// 不依賴外部先設好 DATABASE_URL(dotenv 不會覆寫已存在的 env)
config();

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

export const db = drizzle(pool, { schema });
export { schema };
