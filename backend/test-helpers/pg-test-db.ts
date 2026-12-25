/**
 * 真 PostgreSQL 整合測試共用 helper（第 6 輪審查 UI）。
 *
 * 用法（每個 .pg.test.ts）：
 *   jest.mock("../../db/prisma", () =>
 *     require("../../../test-helpers/pg-test-db").mockPrismaModule("flush_pg")
 *   );
 *   const pg = createPgTestDb("flush_pg");
 *   describePg("...", () => {
 *     beforeAll(() => pg.init());
 *     afterAll(() => pg.teardown(prisma));
 *   });
 *
 * 設計：
 * - TEST_POSTGRES_URL 未設時 describePg = describe.skip（同
 *   stream-metric-retention.pg.test.ts），CI 已設 postgres:17 service。
 * - 每支測試在獨立 schema（prefix + pid）重放 prisma/migrations 全部
 *   migration 建表，ON CONFLICT 依賴的唯一鍵與正式環境完全一致，不手抄 DDL。
 * - 被測程式走真 PrismaClient（不是 pg.Client 直查）：bigint/numeric/
 *   Decimal 的轉換行為與正式環境相同。PrismaPg 的 schema 選項只影響
 *   generated query 的表名限定、不設定 search_path，raw SQL 的未限定
 *   表名會找不到表；所以兩邊都設：adapter 給 schema，外部 pg Pool 在
 *   每條連線建立時 SET search_path 與 TimeZone=UTC（正式環境靠角色
 *   預設值固定 UTC，見 db/prisma.ts 註解）。
 * - 本機無 PostgreSQL 時可用 PGlite socket server 驗證（需
 *   maxConnections > 1），但其 multiplexer 是單一底層連線、多支 pg
 *   測試平行跑時 transaction 會交錯，必須 --runInBand；FOR SHARE /
 *   advisory lock 的互斥行為也驗不到，最終以 CI postgres:17 為準。
 * - 本 helper 放在 src/ 之外：jest testMatch 會把 __tests__ 下每個 .ts
 *   當測試檔，放在那裡會被當成沒有測試的 suite；放在 src/ 內又會被
 *   production build 收進去。
 */

import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import { Client, Pool } from "pg";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

export const TEST_POSTGRES_URL = process.env.TEST_POSTGRES_URL;
export const describePg = TEST_POSTGRES_URL ? describe : describe.skip;

export function pgTestSchema(prefix: string): string {
  return `${prefix}_${process.pid}`;
}

/**
 * 給 jest.mock("../../db/prisma", ...) 的 factory 用：回傳指向測試 schema
 * 的真 PrismaClient。未設 TEST_POSTGRES_URL 時給不可達的假位址，建構不連線、
 * 測試本身被 skip，不會真的打出去。
 */
export function mockPrismaModule(prefix: string): { prisma: PrismaClient } {
  const schema = pgTestSchema(prefix);
  const pool = new Pool({
    connectionString: TEST_POSTGRES_URL ?? "postgresql://invalid:invalid@127.0.0.1:1/none",
    // 被測路徑都是循序查詢 + 單一 transaction，2 條足夠；也讓多支 pg
    // 測試平行跑時總連線數低（本機 PGlite socket 的 multiplexer 對
    // 大量並行連線不穩定，CI 真 PostgreSQL 無此限制）
    max: 2,
  });
  pool.on("connect", (client) => {
    // SET 排在該連線佇列最前面，後續查詢拿到的一定是已設定好的 session
    void client.query(`SET search_path TO "${schema}"; SET TimeZone TO 'UTC'`);
  });
  const adapter = new PrismaPg(pool, { schema, disposeExternalPool: true });
  return { prisma: new PrismaClient({ adapter }) };
}

export interface PgTestDb {
  schema: string;
  /** init 後收集的 NOTICE/WARNING 訊息（AAD：斷言 guarded add 的 WARNING 帶約束名） */
  notices: string[];
  init: () => Promise<void>;
  teardown: (prisma: PrismaClient) => Promise<void>;
  query: <T>(sql: string, params?: unknown[]) => Promise<T[]>;
  exec: (sql: string, params?: unknown[]) => Promise<void>;
}

export function createPgTestDb(prefix: string): PgTestDb {
  const schema = pgTestSchema(prefix);
  const notices: string[] = [];
  let client: Client | null = null;

  async function init(): Promise<void> {
    client = new Client({ connectionString: TEST_POSTGRES_URL });
    client.on("notice", (notice) => {
      if (notice.message) notices.push(notice.message);
    });
    await client.connect();
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query(`CREATE SCHEMA "${schema}"`);
    await client.query(`SET search_path TO "${schema}"; SET TimeZone TO 'UTC'`);

    const migrationsDir = join(__dirname, "..", "prisma", "migrations");
    const migrationNames = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    try {
      for (const name of migrationNames) {
        const sql = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8");
        await client.query(sql);
      }
    } catch (error) {
      // 第 6 輪審查 ZU：含 BEGIN/COMMIT 的 migration 中途失敗會把
      // 連線留在已中止的交易，teardown 的 DROP SCHEMA 會撞 25P02
      // 且 client.end() 不執行。先 ROLLBACK 再拋原錯誤。
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  async function teardown(prisma: PrismaClient): Promise<void> {
    await prisma.$disconnect();
    if (client) {
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.end();
      client = null;
    }
  }

  async function query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (!client) throw new Error("pg test db 尚未 init");
    const result = await client.query(sql, params);
    return result.rows as T[];
  }

  async function exec(sql: string, params: unknown[] = []): Promise<void> {
    await query(sql, params);
  }

  return { schema, notices, init, teardown, query, exec };
}
