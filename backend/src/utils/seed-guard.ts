/**
 * Seed 防護（第 4 輪審查 U）：seed.ts 會 deleteMany 清空多張表。
 * 正式環境 DATABASE_URL 指向 VM 本機 PostgreSQL，host 通常是 localhost，
 * 所以不能用 host 白名單判斷——localhost 一樣可能是正式 DB。
 *
 * 規則：
 * - NODE_ENV=production 一律拒絕，任何旗標都不能覆蓋。
 * - 資料庫名稱含 test/dev/local 區段（(^|_)(test|dev|local)(_|$)）才預設放行。
 * - 其他資料庫必須設 SEED_CONFIRM_DATABASE 且值等於解析出的資料庫名稱。
 *   不用通用 =1 旗標：那種旗標容易長期留在 .env 裡，之後形同沒有防護。
 * - DATABASE_URL 解析失敗或資料庫名稱為空，一律拒絕。
 */

export interface SeedTarget {
  host: string;
  database: string;
}

const SAFE_DATABASE_PATTERN = /(^|_)(test|dev|local)(_|$)/i;

export function assertSeedTargetAllowed(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): SeedTarget {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("DATABASE_URL 無法解析，拒絕執行 seed");
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ""));
  const host = parsed.hostname || "(unknown)";

  if (!database) {
    throw new Error("DATABASE_URL 未指定資料庫名稱，拒絕執行 seed");
  }

  if (env.NODE_ENV === "production") {
    throw new Error(
      `NODE_ENV=production，拒絕執行 seed（目標 ${host}/${database} 會被清空）`
    );
  }

  if (SAFE_DATABASE_PATTERN.test(database)) {
    return { host, database };
  }

  if (env.SEED_CONFIRM_DATABASE === database) {
    return { host, database };
  }

  throw new Error(
    `拒絕執行 seed：目標 ${host}/${database} 的資料庫名稱不含 test/dev/local，` +
      `seed 會清空該資料庫。確認無誤請設 SEED_CONFIRM_DATABASE=${database} 再跑。`
  );
}
