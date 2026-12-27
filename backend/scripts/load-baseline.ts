/**
 * 本機負載實測基準：一鍵起 disposable PostgreSQL + 真 Express app，
 * 種子資料後對業務 endpoint 施壓，輸出冷/熱 p50/p95/p99 與錯誤率。
 *
 *   npm run perf:baseline -- [--channels 500] [--users 40]
 *                            [--requests 100] [--concurrency 10] [--rounds 3]
 *                            [--require-postgres]
 *
 * DB 來源：PERF_BASELINE_DATABASE_URL 或 TEST_POSTGRES_URL 指向的
 * PostgreSQL（在其上建 perf_baseline_test_<pid> 資料庫、跑完 drop）；
 * 都未設時嘗試 spawn node_modules/.bin/pglite-server（傳遞相依，
 * 僅作本機 fallback）。PGlite 是單一底層連線序列化，併發數字
 * 只代表單請求延遲下限，併發基準請用真 PostgreSQL。
 * --require-postgres 時未設上述任一變數直接失敗、不退回
 * PGlite：CI 用它擋「連線變數打錯、靜默量到 PGlite 併發 1
 * 還 exit 0」的假基準。
 *
 * 施壓端與 server 分屬不同程序，避免共用 event loop 污染延遲。
 * server 以 NODE_ENV=production 起（logger/限流與正式一致），
 * 種子由父程序在非 production 環境寫入並過 seed guard。
 * 多位使用者輪替 cookie 分散 per-viewer 限流桶。/channels 與
 * ?live=true 共用同一個每人 20 次/分鐘 limiter，預設規模下
 * 每人每輪每支至多 3 次（100 請求輪替 40 人）、兩支合計
 * 6 次，3 輪共 18 次，即使 60 秒內跑完也在額度內。
 * 冷 = 每位使用者對該 endpoint 的第一次請求（快取未熱），
 * 熱 = 其餘請求；rounds 輪取 p95 中位數與範圍。
 * 結果寫入 perf-metrics/baseline-<ts>.json（已 gitignore）。
 * 操作手冊與既有基準見 docs/guides/load-testing.md。
 * 不要對正式環境跑：只會連上面指定的 disposable 資料庫。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import path from "node:path";

import jwt from "jsonwebtoken";
import { Client } from "pg";

import { assertSeedTargetAllowed } from "../src/utils/seed-guard";

const JWT_SECRET = "perf-baseline-dummy-secret-at-least-32-chars-long";
const ENDPOINTS = [
  "/api/viewer/channels",
  "/api/viewer/channels?live=true",
  "/api/streamer/me/summary?range=30d",
  "/api/streamer/me/time-series?range=30d&granularity=day",
  "/api/streamer/me/heatmap?range=30d",
];

interface BaselineOptions {
  channels: number;
  users: number;
  requests: number;
  concurrency: number;
  rounds: number;
  requirePostgres: boolean;
}

function parseOptions(): BaselineOptions {
  const args = process.argv.slice(2);
  const get = (name: string, fallback: number): number => {
    const index = args.indexOf(`--${name}`);
    const value = index === -1 ? fallback : Number(args[index + 1]);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`--${name} 須為正整數`);
    }
    return value;
  };
  return {
    channels: get("channels", 500),
    users: get("users", 40),
    requests: get("requests", 100),
    concurrency: get("concurrency", 10),
    rounds: get("rounds", 3),
    requirePostgres: args.includes("--require-postgres"),
  };
}

function percentile(sorted: number[], ratio: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(ratio * sorted.length));
  return sorted[index] ?? 0;
}

interface EndpointStats {
  path: string;
  cold: { count: number; p50Ms: number; p95Ms: number };
  warm: { count: number; p50Ms: number; p95Ms: number; p99Ms: number; rps: number };
  errorRate: number;
  p95MedianMs: number;
  p95RangeMs: [number, number];
}

async function runServerRole(): Promise<void> {
  const appModule = (await import("../src/app")) as { default: import("express").Express };
  const server = appModule.default.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    console.log(`PERF_BASELINE_READY ${port}`);
  });
}

function findPgliteServer(): string | null {
  const candidates = [
    path.join(__dirname, "..", "node_modules", ".bin", "pglite-server"),
    path.join(__dirname, "..", "..", "node_modules", ".bin", "pglite-server"),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

async function waitForPg(url: string, timeoutMs = 120000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const client = new Client({ connectionString: url });
    try {
      await client.connect();
      await client.end();
      return;
    } catch (error) {
      await client.end().catch(() => undefined);
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function seed(client: Client, options: BaselineOptions): Promise<void> {
  const { channels, users } = options;
  // 使用者（viewer + streamer + 自己頻道）
  await client.query(
    `INSERT INTO viewers (id, "twitchUserId", "displayName", "consentedAt", "consentVersion", "updatedAt")
     SELECT 'perf-viewer-' || g, 'perf-twitch-' || g, 'Perf User ' || g,
            CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP
       FROM generate_series(1, $1) AS g`,
    [users]
  );
  await client.query(
    `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
     SELECT 'perf-streamer-' || g, 'perf-twitch-' || g, 'Perf User ' || g, CURRENT_TIMESTAMP
       FROM generate_series(1, $1) AS g`,
    [users]
  );
  await client.query(
    `INSERT INTO channels (id, "streamerId", "twitchChannelId", "channelName", "channelUrl",
                           "isLive", "currentViewerCount", "currentStreamStartedAt", source, "updatedAt")
     SELECT 'perf-own-channel-' || g, 'perf-streamer-' || g, 'perf-own-twitch-' || g,
            'perfown' || g, 'https://www.twitch.tv/perfown' || g,
            g % 5 = 0, 100 + g, CURRENT_TIMESTAMP - INTERVAL '2 hours', 'platform', CURRENT_TIMESTAMP
       FROM generate_series(1, $1) AS g`,
    [users]
  );
  // 共用追蹤頻道池，約 10% 直播中
  await client.query(
    `INSERT INTO channels (id, "twitchChannelId", "channelName", "channelUrl",
                           "isLive", "currentViewerCount", "currentStreamStartedAt",
                           "currentGameName", "currentTitle", source, "updatedAt")
     SELECT 'perf-channel-' || g, 'perf-twitch-channel-' || g, 'perfchannel' || g,
            'https://www.twitch.tv/perfchannel' || g,
            g % 10 = 0, CASE WHEN g % 10 = 0 THEN 50 + g ELSE 0 END,
            CASE WHEN g % 10 = 0 THEN CURRENT_TIMESTAMP - INTERVAL '1 hour' END,
            'Just Chatting', 'Perf stream ' || g, 'external', CURRENT_TIMESTAMP
       FROM generate_series(1, $1) AS g`,
    [channels]
  );
  // 每位觀眾追蹤整個頻道池的 summary 列（清單查詢主成本）
  await client.query(
    `INSERT INTO viewer_channel_summary
       ("viewerId", "channelId", "channelName", "displayName", "avatarUrl", category,
        "isLive", "totalWatchMin", "messageCount", "isExternal", "followedAt", "lastWatched", "updatedAt")
     SELECT v.id, c.id, c."channelName", c."channelName", '', 'Just Chatting',
            false, (hashtext(v.id || c.id) & 1023), (hashtext(c.id || v.id) & 511), true,
            CURRENT_TIMESTAMP - INTERVAL '180 days',
            CURRENT_TIMESTAMP - (hashtext(v.id || c.id) & 30) * INTERVAL '1 day',
            CURRENT_TIMESTAMP
       FROM viewers v CROSS JOIN channels c
      WHERE v.id LIKE 'perf-viewer-%' AND c.id LIKE 'perf-channel-%'`
  );
  // 自己頻道近 90 天直播場次與 metrics（summary/time-series/heatmap 主成本）
  await client.query(
    `INSERT INTO stream_sessions
       (id, "channelId", "twitchStreamId", "startedAt", "endedAt", "durationSeconds",
        title, category, "avgViewers", "peakViewers", "updatedAt")
     SELECT 'perf-session-' || u || '-' || d, 'perf-own-channel-' || u,
            'perf-stream-' || u || '-' || d,
            CURRENT_TIMESTAMP - d * INTERVAL '1 day' - INTERVAL '3 hours',
            CURRENT_TIMESTAMP - d * INTERVAL '1 day',
            10800, 'Perf session', 'Just Chatting', 100 + u, 200 + u,
            -- updatedAt 往回推 1 小時：heatmap 聚合以場次 updatedAt
            -- 判新鮮度，種子當下寫入會讓聚合在量測初期被判過期、
            -- 熱請求反覆重算寫入，數字隨啟動快慢翻轉
            CURRENT_TIMESTAMP - INTERVAL '1 hour'
       FROM generate_series(1, $1) AS u, generate_series(0, 89) AS d`,
    [users]
  );
  await client.query(
    `INSERT INTO stream_metrics (id, "streamSessionId", timestamp, "viewerCount")
     SELECT 'perf-metric-' || u || '-' || d || '-' || h,
            'perf-session-' || u || '-' || d,
            CURRENT_TIMESTAMP - d * INTERVAL '1 day' - h * INTERVAL '15 minutes',
            80 + ((u + d + h) % 120)
       FROM generate_series(1, $1) AS u, generate_series(0, 89) AS d,
            generate_series(0, 11) AS h`,
    [users]
  );
  // 觀眾近 90 天 daily 統計（前 20 個頻道，背景資料量）
  await client.query(
    `INSERT INTO viewer_channel_daily_stats
       (id, "viewerId", "channelId", date, "watchSeconds", "estimatedWatchSeconds",
        "messageCount", source, "updatedAt")
     SELECT 'perf-daily-' || u || '-' || c || '-' || d,
            'perf-viewer-' || u, 'perf-channel-' || c,
            (CURRENT_DATE - d) ::timestamp, 1800 + ((u + c + d) % 3600),
            1800 + ((u + c + d) % 3600), (u + c + d) % 50,
            'message', CURRENT_TIMESTAMP
       FROM generate_series(1, $1) AS u, generate_series(1, 20) AS c,
            generate_series(0, 89) AS d`,
    [users]
  );
}

function cookieFor(userIndex: number): string {
  const token = jwt.sign(
    {
      viewerId: `perf-viewer-${userIndex}`,
      streamerId: `perf-streamer-${userIndex}`,
      twitchUserId: `perf-twitch-${userIndex}`,
      displayName: `Perf User ${userIndex}`,
      role: "streamer",
      tokenType: "access",
      tokenVersion: 0,
      consentedAt: new Date().toISOString(),
      consentVersion: 2,
    },
    JWT_SECRET,
    { expiresIn: "1h" }
  );
  return `auth_token=${token}`;
}

async function measureEndpoint(
  baseUrl: string,
  endpoint: string,
  options: BaselineOptions,
  seenUsers: Set<number>
): Promise<{ coldMs: number[]; warmMs: number[]; errors: number; elapsedSeconds: number }> {
  const coldMs: number[] = [];
  const warmMs: number[] = [];
  let errors = 0;
  let next = 0;
  const startedAtAll = performance.now();
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= options.requests) return;
      const userIndex = (index % options.users) + 1;
      const startedAt = performance.now();
      try {
        const response = await fetch(`${baseUrl}${endpoint}`, {
          headers: { cookie: cookieFor(userIndex) },
        });
        await response.arrayBuffer();
        const elapsed = performance.now() - startedAt;
        if (response.status < 200 || response.status >= 400) {
          errors += 1;
        } else if (!seenUsers.has(userIndex)) {
          seenUsers.add(userIndex);
          coldMs.push(elapsed);
        } else {
          warmMs.push(elapsed);
        }
      } catch {
        errors += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: options.concurrency }, () => worker()));
  return { coldMs, warmMs, errors, elapsedSeconds: (performance.now() - startedAtAll) / 1000 };
}

interface PreparedDatabase {
  adminUrl: string;
  dbName: string;
  targetUrl: string;
  dbKind: string;
  pglite: ChildProcess | null;
}

async function prepareDatabase(options: BaselineOptions): Promise<PreparedDatabase> {
  let pglite: ChildProcess | null = null;
  let adminUrl = process.env.PERF_BASELINE_DATABASE_URL ?? process.env.TEST_POSTGRES_URL;
  let dbKind = "postgresql";
  if (!adminUrl && options.requirePostgres) {
    throw new Error(
      "--require-postgres 已指定但未設 PERF_BASELINE_DATABASE_URL/TEST_POSTGRES_URL，" +
        "拒絕退回 PGlite 產生假併發基準"
    );
  }
  if (!adminUrl) {
    const binary = findPgliteServer();
    if (!binary) {
      throw new Error(
        "未設 PERF_BASELINE_DATABASE_URL/TEST_POSTGRES_URL，且找不到 pglite-server；" +
          "請提供 disposable PostgreSQL 連線字串"
      );
    }
    const port = 20000 + (process.pid % 20000);
    pglite = spawn(binary, ["-p", String(port), "-m", "10"], {
      stdio: ["ignore", "ignore", "inherit"],
    });
    adminUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
    dbKind = "pglite (single-connection, concurrency numbers are a latency floor only)";
    try {
      await waitForPg(adminUrl);
    } catch (error) {
      pglite.kill("SIGTERM");
      throw error;
    }
    // PGlite socket 逐訊息排隊、交易外交錯，未命名 prepared
    // statement 會互相覆蓋（26000）；只能單連線池 + 併發 1
    // 量單請求延遲，併發基準必須用真 PostgreSQL。
    if (options.concurrency > 1) {
      console.warn("PGlite fallback：併發強制降為 1（單連線序列化，僅供延遲參考）");
      options.concurrency = 1;
    }
  }

  const dbName = `perf_baseline_test_${process.pid}`;
  const targetUrl = new URL(adminUrl);
  targetUrl.pathname = `/${dbName}`;
  // 種子防護：父程序非 production、資料庫名含 test 區段才放行
  assertSeedTargetAllowed(targetUrl.toString(), { NODE_ENV: process.env.NODE_ENV });

  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await admin.query(`CREATE DATABASE "${dbName}"`);
  await admin.end();
  return { adminUrl, dbName, targetUrl: targetUrl.toString(), dbKind, pglite };
}

async function migrateAndSeed(targetUrl: string, options: BaselineOptions): Promise<string> {
  const client = new Client({ connectionString: targetUrl });
  await client.connect();
  await client.query(`SET TimeZone TO 'UTC'`);
  const migrationsDir = path.join(__dirname, "..", "prisma", "migrations");
  const migrationNames = readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of migrationNames) {
    await client.query(readFileSync(path.join(migrationsDir, name, "migration.sql"), "utf8"));
  }
  console.log(
    `種子資料：${options.users} 使用者 × ${options.channels} 追蹤頻道 + 90 天場次/daily…`
  );
  await seed(client, options);
  // 灌完種子立刻 ANALYZE，查詢計畫不取決於 autovacuum 何時跑
  await client.query("ANALYZE");
  const versionRows = (await client.query<{ server_version: string }>("SHOW server_version")).rows;
  const pgVersion = versionRows[0]?.server_version ?? "unknown";
  await client.end();
  return pgVersion;
}

async function runRoundsAndReport(
  baseUrl: string,
  options: BaselineOptions,
  dbKind: string,
  pgVersion: string
): Promise<void> {
  const perEndpoint = new Map<
    string,
    {
      coldMs: number[];
      warmMs: number[];
      errors: number;
      total: number;
      roundP95: number[];
      elapsedSeconds: number;
    }
  >();
  for (let round = 0; round < options.rounds; round += 1) {
    for (const endpoint of ENDPOINTS) {
      const seenUsers = new Set<number>();
      // 第一輪的每位使用者首次請求算冷，其後輪次全熱
      if (round > 0) {
        for (let u = 1; u <= options.users; u += 1) seenUsers.add(u);
      }
      const result = await measureEndpoint(baseUrl, endpoint, options, seenUsers);
      const entry = perEndpoint.get(endpoint) ?? {
        coldMs: [],
        warmMs: [],
        errors: 0,
        total: 0,
        roundP95: [],
        elapsedSeconds: 0,
      };
      entry.coldMs.push(...result.coldMs);
      entry.warmMs.push(...result.warmMs);
      entry.errors += result.errors;
      entry.total += options.requests;
      const warmSorted = [...result.warmMs].sort((a, b) => a - b);
      entry.roundP95.push(percentile(warmSorted, 0.95));
      entry.elapsedSeconds += result.elapsedSeconds;
      perEndpoint.set(endpoint, entry);
    }
    console.log(`第 ${round + 1}/${options.rounds} 輪完成`);
  }

  const endpoints: EndpointStats[] = ENDPOINTS.map((endpoint) => {
    const entry = perEndpoint.get(endpoint) ?? {
      coldMs: [],
      warmMs: [],
      errors: 0,
      total: 0,
      roundP95: [],
      elapsedSeconds: 0,
    };
    const cold = [...entry.coldMs].sort((a, b) => a - b);
    const warm = [...entry.warmMs].sort((a, b) => a - b);
    const roundP95 = [...entry.roundP95].sort((a, b) => a - b);
    return {
      path: endpoint,
      cold: { count: cold.length, p50Ms: percentile(cold, 0.5), p95Ms: percentile(cold, 0.95) },
      warm: {
        count: warm.length,
        p50Ms: percentile(warm, 0.5),
        p95Ms: percentile(warm, 0.95),
        p99Ms: percentile(warm, 0.99),
        // 吞吐 = 全部輪次總請求（含冷）/ 總施壓秒數
        rps: entry.total / Math.max(entry.elapsedSeconds, 0.001),
      },
      errorRate: entry.total === 0 ? 0 : entry.errors / entry.total,
      p95MedianMs: percentile(roundP95, 0.5),
      p95RangeMs: [roundP95[0] ?? 0, roundP95[roundP95.length - 1] ?? 0],
    };
  });

  const report = {
    capturedAt: new Date().toISOString(),
    commit: process.env.PERF_BASELINE_COMMIT ?? null,
    node: process.version,
    cpu: cpus()[0]?.model ?? "unknown",
    cpuCount: cpus().length,
    database: dbKind,
    postgresVersion: pgVersion,
    options,
    endpoints,
  };
  const outDir = path.join(__dirname, "..", "perf-metrics");
  mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `baseline-${report.capturedAt.replace(/[:.]/g, "-")}.json`);
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);

  console.log(
    "\nendpoint | cold p50/p95 (n) | warm p50/p95/p99 (n) | p95 中位數 [範圍] | 吞吐 rps | 錯誤率"
  );
  for (const stats of endpoints) {
    console.log(
      `${stats.path} | ${stats.cold.p50Ms.toFixed(1)}/${stats.cold.p95Ms.toFixed(1)}ms (${stats.cold.count}) | ` +
        `${stats.warm.p50Ms.toFixed(1)}/${stats.warm.p95Ms.toFixed(1)}/${stats.warm.p99Ms.toFixed(1)}ms (${stats.warm.count}) | ` +
        `${stats.p95MedianMs.toFixed(1)}ms [${stats.p95RangeMs[0].toFixed(1)}, ${stats.p95RangeMs[1].toFixed(1)}] | ` +
        `${stats.warm.rps.toFixed(1)} | ` +
        `${(stats.errorRate * 100).toFixed(2)}%`
    );
  }
  console.log(`\n基準已寫入 ${outFile}`);
  if (endpoints.some((stats) => stats.errorRate > 0)) {
    console.error("有請求失敗，基準不可信，請先排除錯誤再記錄");
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (process.env.PERF_BASELINE_ROLE === "server") {
    await runServerRole();
    return;
  }
  const options = parseOptions();
  const { adminUrl, dbName, targetUrl, dbKind, pglite } = await prepareDatabase(options);

  let server: ChildProcess | null = null;
  try {
    const pgVersion = await migrateAndSeed(targetUrl, options);

    server = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", __filename], {
      cwd: path.join(__dirname, ".."),
      env: {
        ...process.env,
        PERF_BASELINE_ROLE: "server",
        NODE_ENV: "production",
        DATABASE_URL: targetUrl,
        REDIS_URL: "",
        APP_JWT_SECRET: JWT_SECRET,
        VIEWER_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
        TWITCH_CLIENT_ID: "perf-baseline-dummy",
        TWITCH_CLIENT_SECRET: "perf-baseline-dummy",
        FRONTEND_URL: "http://localhost:3000",
        LOG_LEVEL: "error",
        TZ: "UTC",
        ...(dbKind.startsWith("pglite") ? { DB_POOL_MAX: "1", DB_JOB_POOL_MAX: "1" } : {}),
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    const serverProcess = server;
    const port = await new Promise<number>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("server 啟動逾時")), 60000);
      serverProcess.stdout?.on("data", (chunk: Buffer) => {
        const match = /PERF_BASELINE_READY (\d+)/.exec(chunk.toString());
        if (match) {
          clearTimeout(timeout);
          resolve(Number(match[1]));
        }
      });
      serverProcess.on("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`server 程序提前結束（exit ${code}）`));
      });
    });
    const baseUrl = `http://127.0.0.1:${port}`;
    console.log(`server 就緒：${baseUrl}（db=${dbKind}）`);

    await runRoundsAndReport(baseUrl, options, dbKind, pgVersion);
  } finally {
    server?.kill("SIGTERM");
    const cleanup = new Client({ connectionString: adminUrl });
    await cleanup.connect().catch(() => undefined);
    await cleanup.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await cleanup.end().catch(() => undefined);
    pglite?.kill("SIGTERM");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
