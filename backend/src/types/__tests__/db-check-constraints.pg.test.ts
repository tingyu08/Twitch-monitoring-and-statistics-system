/**
 * DB CHECK 約束真 PostgreSQL 整合測試。
 *
 * 靜態一致性由 db-values.test.ts 重放 migration 解析鎖定；這支在
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres service），
 * 用 test-helpers/pg-test-db 在獨立 schema 重放全部 migration 後：
 * - 查 pg_constraint 斷言 66 個約束存在、convalidated：值集合
 *   9 個等於 db-values 常數（稽核兩表 action 與 videos.type
 *   刻意無約束，由完整集合相等一併涵蓋），數值範圍 57 個
 *   （數值範圍 migration 建 61 個、phase 2 刪死欄/死表 6 個、
 *   拆欄 migration 加 2 個）
 *   以 pg_get_expr 取出運算式代入邊界值、邊界外一格、
 *   NULL、NaN、±Infinity 求值，不比對定義字串；
 * - 非法寫入回 23514 且 constraint 名稱正確，合法對照可寫入；
 * - 非法既有值情境：整支重跑 20261226020000 migration，該欄約束
 *   不建立、其餘不受影響、非法列仍可 UPDATE（guarded add，
 *   不留 NOT VALID）；修正非法列後再重跑，全部恢復——這就是
 *   migrations/README.md 寫的正式環境復原流程。同理重跑
 *   20261226030000 的 stream_sessions 區塊（整支含已刪欄位
 *   的區塊、不可重跑）：durationSeconds 歷史負值只跳過該約束
 *   （獨立交易）、WARNING 帶約束名、同表 avg/peak 不受影響。
 * 重跑情境只斷言存在與 convalidated，不比對值集合：日後放寬值
 * 集合的新 migration 之後，重跑舊檔會還原舊值，比對會誤紅。
 */

jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("db_check_pg")
);

import { readFileSync } from "fs";
import { join } from "path";

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import {
  AccountType,
  ChannelSource,
  DailyStatSource,
  DeletionRequestStatus,
  ExportJobStatus,
  HourlyStatRange,
  MessageType,
  NUMERIC_RANGE_CHECKS,
  numericRangeConstraintName,
  TokenStatus,
} from "../db-values";

const pg = createPgTestDb("db_check_pg");

const EXPECTED = [
  {
    table: "channels",
    column: "source",
    constraint: "channels_source_check",
    group: ChannelSource,
  },
  {
    table: "viewer_channel_daily_stats",
    column: "source",
    constraint: "viewer_channel_daily_stats_source_check",
    group: DailyStatSource,
  },
  {
    table: "viewer_channel_messages",
    column: "messageType",
    constraint: "viewer_channel_messages_messageType_check",
    group: MessageType,
  },
  {
    table: "twitch_tokens",
    column: "ownerType",
    constraint: "twitch_tokens_ownerType_check",
    group: AccountType,
  },
  {
    table: "twitch_tokens",
    column: "status",
    constraint: "twitch_tokens_status_check",
    group: TokenStatus,
  },
  {
    table: "user_follows",
    column: "userType",
    constraint: "user_follows_userType_check",
    group: AccountType,
  },
  {
    table: "deletion_requests",
    column: "status",
    constraint: "deletion_requests_status_check",
    group: DeletionRequestStatus,
  },
  {
    table: "export_jobs",
    column: "status",
    constraint: "export_jobs_status_check",
    group: ExportJobStatus,
  },
  {
    table: "channel_hourly_stats",
    column: "range",
    constraint: "channel_hourly_stats_range_check",
    group: HourlyStatRange,
  },
] as const;

interface ConstraintRow {
  table: string;
  constraint: string;
  column: string;
  validated: boolean;
  definition: string;
  expr: string;
}

const NUMERIC_EXPECTED = NUMERIC_RANGE_CHECKS.map((check) => ({
  ...check,
  constraint: numericRangeConstraintName(check.table, check.column),
}));
const TOTAL_CONSTRAINTS = EXPECTED.length + NUMERIC_EXPECTED.length;

async function listCheckConstraints(): Promise<ConstraintRow[]> {
  return pg.query<ConstraintRow>(
    `SELECT rel.relname AS table, con.conname AS constraint,
            att.attname AS column, con.convalidated AS validated,
            pg_get_constraintdef(con.oid) AS definition,
            pg_get_expr(con.conbin, con.conrelid) AS expr
       FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
       JOIN pg_attribute att
         ON att.attrelid = rel.oid AND att.attnum = ANY (con.conkey)
      WHERE nsp.nspname = $1 AND con.contype = 'c'
      ORDER BY rel.relname, con.conname`,
    [pg.schema]
  );
}

function valuesOf(definition: string): string[] {
  // pg_get_constraintdef 形如 CHECK ((source = ANY (ARRAY['a'::text, ...])))
  return [...definition.matchAll(/'([^']*)'::text/g)].map((m) => m[1]!);
}

describePg("DB CHECK 約束（PostgreSQL）", () => {
  beforeAll(() => pg.init());
  afterAll(() => pg.teardown(prisma));

  it("66 個約束存在、已驗證、值集合欄位與值集合等於常數", async () => {
    const rows = await listCheckConstraints();
    expect(new Set(rows.map((r) => `${r.table}.${r.constraint}`))).toEqual(
      new Set([
        ...EXPECTED.map((f) => `${f.table}.${f.constraint}`),
        ...NUMERIC_EXPECTED.map((f) => `${f.table}.${f.constraint}`),
      ])
    );
    expect(rows).toHaveLength(TOTAL_CONSTRAINTS);
    for (const field of EXPECTED) {
      const row = rows.find((r) => r.table === field.table && r.constraint === field.constraint);
      expect(row?.column).toBe(field.column);
      expect(row?.validated).toBe(true);
      expect(new Set(valuesOf(row?.definition ?? ""))).toEqual(new Set(Object.values(field.group)));
    }
  });

  it("非法 channels.source 寫入回 23514，合法值可寫入", async () => {
    await expect(
      pg.exec(
        `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "updatedAt")
         VALUES ('ch-bad', 'tc-bad', 'bad', 'bogus', NOW())`
      )
    ).rejects.toMatchObject({ code: "23514", constraint: "channels_source_check" });

    await pg.exec(
      `INSERT INTO channels (id, "twitchChannelId", "channelName", source, "updatedAt")
       VALUES ('ch-ok', 'tc-ok', 'ok', $1, NOW())`,
      [ChannelSource.EXTERNAL]
    );
  });

  it("非法 deletion_requests.status 寫入回 23514", async () => {
    await pg.exec(
      `INSERT INTO viewers (id, "twitchUserId", "updatedAt") VALUES ('viewer-1', 'tu-1', NOW())`
    );
    await expect(
      pg.exec(
        `INSERT INTO deletion_requests (id, "viewerId", "executionScheduledAt", status)
         VALUES ('dr-bad', 'viewer-1', NOW(), 'bogus')`
      )
    ).rejects.toMatchObject({ code: "23514", constraint: "deletion_requests_status_check" });
  });

  it("非法既有值時重跑 migration 只跳過該欄，修正後重跑全部恢復", async () => {
    const migrationSql = readFileSync(
      join(
        __dirname,
        "../../../prisma/migrations/20261226020000_add_db_value_check_constraints/migration.sql"
      ),
      "utf8"
    );

    // 製造非法既有列（先拿掉約束，模擬正式環境的歷史資料）
    await pg.exec(`ALTER TABLE twitch_tokens DROP CONSTRAINT "twitch_tokens_status_check"`);
    await pg.exec(
      `INSERT INTO twitch_tokens (id, "ownerType", "accessToken", status, "updatedAt")
       VALUES ('tok-bad', $1, 'secret', 'bogus', NOW())`,
      [AccountType.STREAMER]
    );

    await pg.exec(migrationSql);
    let rows = await listCheckConstraints();
    expect(rows.map((r) => r.constraint)).not.toContain("twitch_tokens_status_check");
    // 同表的 ownerType 與其餘約束不受影響
    expect(rows).toHaveLength(TOTAL_CONSTRAINTS - 1);
    expect(rows.map((r) => r.constraint)).toContain("twitch_tokens_ownerType_check");
    expect(rows.every((r) => r.validated)).toBe(true);

    // 不留 NOT VALID：非法列仍可 UPDATE（不改 status 也行）
    await pg.exec(`UPDATE twitch_tokens SET "failureCount" = 1 WHERE id = 'tok-bad'`);

    // 清理非法值後重跑（README 復原流程），全部恢復
    await pg.exec(`UPDATE twitch_tokens SET status = $1 WHERE id = 'tok-bad'`, [
      TokenStatus.ACTIVE,
    ]);
    await pg.exec(migrationSql);
    rows = await listCheckConstraints();
    expect(rows).toHaveLength(TOTAL_CONSTRAINTS);
    expect(rows.every((r) => r.validated)).toBe(true);
  });

  it("數值範圍約束邊界語意：邊界內 true、邊界外 false、NULL 通過、Float 擋 NaN/Infinity", async () => {
    const rows = await listCheckConstraints();
    for (const check of NUMERIC_EXPECTED) {
      const row = rows.find((r) => r.table === check.table && r.constraint === check.constraint);
      expect(row?.column).toBe(check.column);
      expect(row?.validated).toBe(true);
      const expr = row?.expr ?? "";
      const type = check.kind === "int" ? "integer" : "double precision";
      const step = check.kind === "int" ? 1 : 0.0001;
      const cases: { value: string; expected: boolean | null }[] = [
        { value: String(check.min), expected: true },
        { value: String(check.min - step), expected: false },
        { value: "NULL", expected: null },
      ];
      if (check.max !== null) {
        cases.push(
          { value: String(check.max), expected: true },
          { value: String(check.max + step), expected: false }
        );
      }
      if (check.kind === "float") {
        cases.push(
          { value: "'NaN'", expected: false },
          { value: "'Infinity'", expected: false },
          { value: "'-Infinity'", expected: false }
        );
      }
      for (const { value, expected } of cases) {
        const result = await pg.query<{ ok: boolean | null }>(
          `SELECT (${expr}) AS ok FROM (SELECT ${value}::${type} AS "${check.column}") s`
        );
        expect({ constraint: check.constraint, value, ok: result[0]?.ok }).toEqual({
          constraint: check.constraint,
          value,
          ok: expected,
        });
      }
    }
  });

  it("非法 channels.currentViewerCount 寫入回 23514", async () => {
    await expect(
      pg.exec(`UPDATE channels SET "currentViewerCount" = -1 WHERE id = 'ch-ok'`)
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "channels_currentViewerCount_check",
    });
    await pg.exec(`UPDATE channels SET "currentViewerCount" = 0 WHERE id = 'ch-ok'`);
  });

  it("durationSeconds 歷史負值重跑 AAD migration 只跳過該約束，WARNING 帶約束名，修正後恢復", async () => {
    // 整支舊 migration 含已移除欄位/表的區塊，重跑會撞不存在的
    // 物件；只取 stream_sessions 的 BEGIN..COMMIT 區塊重跑，
    // 驗證的 guarded-add 語意相同。
    const fullSql = readFileSync(
      join(
        __dirname,
        "../../../prisma/migrations/20261226030000_add_numeric_range_check_constraints/migration.sql"
      ),
      "utf8"
    );
    const migrationSql = [...fullSql.matchAll(/BEGIN;[\s\S]*?COMMIT;/g)]
      .map((m) => m[0])
      .filter((block) => block.includes('"stream_sessions"'))
      .join("\n");
    expect(migrationSql).toContain("stream_sessions_durationSeconds_check");

    // 製造歷史負時長（先拿掉約束，模擬舊 EventSub 未夾值的資料）
    await pg.exec(
      `ALTER TABLE stream_sessions DROP CONSTRAINT "stream_sessions_durationSeconds_check"`
    );
    await pg.exec(
      `INSERT INTO stream_sessions (id, "channelId", "startedAt", "endedAt", "durationSeconds", "updatedAt")
       VALUES ('sess-neg', 'ch-ok', NOW(), NOW(), -5, NOW())`
    );

    const noticesBefore = pg.notices.length;
    await pg.exec(migrationSql);
    let rows = await listCheckConstraints();
    expect(rows.map((r) => r.constraint)).not.toContain("stream_sessions_durationSeconds_check");
    // durationSeconds 獨立交易：同表 avg/peak 與其餘約束不受影響
    expect(rows).toHaveLength(TOTAL_CONSTRAINTS - 1);
    expect(rows.map((r) => r.constraint)).toContain("stream_sessions_avgViewers_check");
    expect(rows.map((r) => r.constraint)).toContain("stream_sessions_peakViewers_check");
    expect(rows.every((r) => r.validated)).toBe(true);
    expect(
      pg.notices
        .slice(noticesBefore)
        .some((n) => n.includes("stream_sessions_durationSeconds_check"))
    ).toBe(true);

    // 不留 NOT VALID：負時長列仍可 UPDATE
    await pg.exec(`UPDATE stream_sessions SET title = 'x' WHERE id = 'sess-neg'`);

    // 清理後重跑（README 復原流程），66 個全部恢復
    await pg.exec(`UPDATE stream_sessions SET "durationSeconds" = 0 WHERE id = 'sess-neg'`);
    await pg.exec(migrationSql);
    rows = await listCheckConstraints();
    expect(rows).toHaveLength(TOTAL_CONSTRAINTS);
    expect(rows.every((r) => r.validated)).toBe(true);
  });
});
