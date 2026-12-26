/**
 * Tests for db/prisma 啟動時的連線目標描述
 * 2026-10 從 Supabase 搬到 VPS 本機 PostgreSQL 後，log 仍寫死「Supabase」而誤導判讀；
 * 改成印出實際的主機，且絕不能帶出帳號或密碼。
 */

const mockPrismaClient = {
  $queryRaw: jest.fn(),
};

jest.mock("@prisma/client", () => ({
  PrismaClient: jest.fn().mockImplementation(() => mockPrismaClient),
}));

jest.mock("@prisma/adapter-pg", () => ({
  PrismaPg: jest.fn(),
}));

jest.mock("../slow-query-logger", () => ({
  setupSlowQueryLogger: (client: unknown) => client,
}));

jest.mock("../../utils/logger", () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

type PrismaModule = typeof import("../prisma");

// prisma.ts 在載入時就讀 DATABASE_URL 並寫 log，每次都要在獨立 registry 重新載入。
// npm test 開了 --experimental-vm-modules，await import() 會走 ESM 路徑而失敗，
// 所以照 config/__tests__/env.test.ts 的做法用 require
function loadPrismaModule(databaseUrl: string): {
  mod: PrismaModule;
  infoLogs: string[];
  error: jest.Mock;
} {
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = databaseUrl;
  try {
    let mod!: PrismaModule;
    let info!: jest.Mock;
    let error!: jest.Mock;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      mod = require("../prisma");
      // The isolated registry has its own logger mock; read it here, not from the main registry.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { logger } = require("../../utils/logger");
      info = logger.info;
      error = logger.error;
    });
    return {
      mod,
      infoLogs: info.mock.calls.map((args: unknown[]) => args.map(String).join(" ")),
      error,
    };
  } finally {
    if (previous === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previous;
    }
  }
}

describe("describeDatabaseTarget", () => {
  let describeDatabaseTarget: PrismaModule["describeDatabaseTarget"];

  beforeAll(() => {
    ({ describeDatabaseTarget } = loadPrismaModule("postgresql://u:p@localhost:5432/db").mod);
  });

  it("顯示主機、埠與資料庫名稱", () => {
    expect(describeDatabaseTarget("postgresql://twitch:s3cret@twitch-db:5432/twitch")).toBe(
      "PostgreSQL @ twitch-db:5432/twitch"
    );
  });

  it("不帶出帳號、密碼與查詢參數", () => {
    const description = describeDatabaseTarget(
      "postgresql://postgres.abcdef:topsecret@pooler.db.example.com:6543/postgres?pgbouncer=true"
    );

    expect(description).toBe("PostgreSQL @ pooler.db.example.com:6543/postgres");
    expect(description).not.toContain("topsecret");
    expect(description).not.toContain("abcdef");
    expect(description).not.toContain("pgbouncer");
  });

  it("沒寫埠時使用 PostgreSQL 預設埠 5432", () => {
    expect(describeDatabaseTarget("postgres://u:p@db.example.com/app")).toBe(
      "PostgreSQL @ db.example.com:5432/app"
    );
  });

  it("無法解析時不回傳原字串（可能含密碼）", () => {
    const description = describeDatabaseTarget("not a url with password hunter2");

    expect(description).toBe("PostgreSQL @ (無法解析的連線字串)");
    expect(description).not.toContain("hunter2");
  });
});

describe("db/prisma 啟動 log", () => {
  it("印出實際連線的主機，不再寫死 Supabase，也不洩漏密碼", () => {
    const { infoLogs } = loadPrismaModule("postgresql://twitch:s3cret@twitch-db:5432/twitch");

    const dbLog = infoLogs.find((line) => line.includes("資料庫"));
    expect(dbLog).toContain("PostgreSQL @ twitch-db:5432/twitch");
    expect(infoLogs.join("\n")).not.toContain("Supabase");
    expect(infoLogs.join("\n")).not.toContain("s3cret");
  });
});

describe("db/prisma warmup 與 keep-alive（M8）", () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it("預熱失敗時 keep-alive 照樣啟動，之後 ping 成功就恢復連線就緒", async () => {
    // 先失敗：預熱 1 次就回 false。
    mockPrismaClient.$queryRaw.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    const { mod } = loadPrismaModule("postgresql://u:p@localhost:5432/db");

    jest.useFakeTimers();
    const warmed = await mod.warmupConnection(1, 1000);
    expect(warmed).toBe(false);
    expect(mod.isConnectionReady()).toBe(false);
    // 預熱失敗也不該擋 keep-alive，否則永遠沒人再試。

    // DB 恢復：下一次 keep-alive ping（預設 5 分鐘）成功。
    mockPrismaClient.$queryRaw.mockResolvedValue([{ ping: 1 }]);
    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(mod.isConnectionReady()).toBe(true);
  });

  it("預熱成功時 keep-alive 也啟動", async () => {
    mockPrismaClient.$queryRaw.mockResolvedValue([{ ping: 1 }]);
    const { mod } = loadPrismaModule("postgresql://u:p@localhost:5432/db");

    jest.useFakeTimers();
    const warmed = await mod.warmupConnection(1, 1000);
    expect(warmed).toBe(true);
    expect(mod.isConnectionReady()).toBe(true);
  });

  it("warmupConnection logs error when session TimeZone is not UTC", async () => {
    // 第 3 輪審查 L7：啟動時的哨兵——raw SQL 的 ::timestamptz / CURRENT_TIMESTAMP
    // 依賴 session TimeZone，不是 UTC 時寫 error log，但預熱本身仍算成功。
    mockPrismaClient.$queryRaw
      .mockResolvedValueOnce([{ ping: 1 }])
      .mockResolvedValueOnce([{ timezone: "America/New_York" }]);
    const { mod, error } = loadPrismaModule("postgresql://u:p@localhost:5432/db");

    jest.useFakeTimers();
    const warmed = await mod.warmupConnection(1, 1000);

    expect(warmed).toBe(true);
    expect(mod.isConnectionReady()).toBe(true);
    expect(error).toHaveBeenCalledWith("Prisma", expect.stringContaining("America/New_York"));
  });

  it("時區查詢永不返回時 warmup 5 秒逾時跳過、不重試，晚到非 UTC 仍記 error（YZ）", async () => {
    // YZ：checkSessionTimeZone 原本無逾時，卡住時 warmupPromise
    // 永不清除，keep-alive ping 失敗翻回未就緒後每輪 warmup 都接
    // 同一個卡死的 promise。逾時須就地 catch：漏接會被當 ping
    // 失敗重試（maxRetries=2 時 queryRaw 會超過 2 次）甚至回 false。
    let resolveTimeZone!: (rows: Array<{ timezone: string }>) => void;
    mockPrismaClient.$queryRaw.mockResolvedValueOnce([{ ping: 1 }]).mockImplementationOnce(
      () =>
        new Promise<Array<{ timezone: string }>>((resolve) => {
          resolveTimeZone = resolve;
        })
    );
    const { mod, error } = loadPrismaModule("postgresql://u:p@localhost:5432/db");

    jest.useFakeTimers();
    const warmedPromise = mod.warmupConnection(2, 1000);
    await jest.advanceTimersByTimeAsync(5000);
    await expect(warmedPromise).resolves.toBe(true);
    expect(mod.isConnectionReady()).toBe(true);
    // ADP：ping + 時區檢查 + job 池預熱 ping 共 3 次（無重試）
    expect(mockPrismaClient.$queryRaw).toHaveBeenCalledTimes(3);

    // 被放棄的檢查晚到完成：非 UTC 仍要記 error log（包整個函式
    // 而非內層查詢的理由），且不影響已回傳的預熱結果。
    resolveTimeZone([{ timezone: "America/New_York" }]);
    await jest.advanceTimersByTimeAsync(0);
    expect(error).toHaveBeenCalledWith("Prisma", expect.stringContaining("America/New_York"));

    // keep-alive ping 失敗把就緒翻回 false 後，下一次 warmup 必須
    // 發出新的 ping，而不是接到先前卡死的 promise。
    mockPrismaClient.$queryRaw.mockRejectedValueOnce(new Error("connect ECONNREFUSED"));
    await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(mod.isConnectionReady()).toBe(false);

    mockPrismaClient.$queryRaw
      .mockResolvedValueOnce([{ ping: 1 }])
      .mockResolvedValueOnce([{ timezone: "UTC" }]);
    await expect(mod.warmupConnection(1, 1000)).resolves.toBe(true);
    expect(mod.isConnectionReady()).toBe(true);
  });

  it("warmupConnection does not log a TimeZone error when the session is UTC", async () => {
    mockPrismaClient.$queryRaw
      .mockResolvedValueOnce([{ ping: 1 }])
      .mockResolvedValueOnce([{ timezone: "UTC" }]);
    const { mod, error } = loadPrismaModule("postgresql://u:p@localhost:5432/db");

    jest.useFakeTimers();
    const warmed = await mod.warmupConnection(1, 1000);

    expect(warmed).toBe(true);
    expect(error).not.toHaveBeenCalledWith("Prisma", expect.stringContaining("時區"));
  });
});
