/**
 * db-values 與 schema.prisma 註解一致性（第 6 輪審查 VW / TYP-5）。
 * schema 註解格式固定為 `// GroupName: "a" | "b"`；比對集合相等，
 * 並斷言匹配到的欄位數，避免解析失敗卻默默通過。
 *
 * 第 6 輪審查 ZU：另外重放全部 migration 解析 CHECK 約束的最終
 * 定義（DROP 後同名 ADD 覆蓋、DROP 移除），與常數比對。只解析
 * 單一 migration 會在日後新增值時逼人改已套用的舊檔（checksum
 * 不符），所以比對的是全部 migration 套用後的最終狀態；實際生效
 * （pg_constraint、非法寫入 23514）由 db-check-constraints.pg.test.ts
 * 在真 PostgreSQL 驗證。
 */
import { readdirSync, readFileSync } from "fs";
import { join } from "path";
import {
  AccountType,
  ChannelSource,
  DailyStatSource,
  DataRetentionAction,
  DeletionRequestStatus,
  ExportJobStatus,
  HourlyStatRange,
  MessageType,
  PrivacyAuditAction,
  TokenStatus,
} from "../db-values";

const GROUPS = {
  ChannelSource,
  DailyStatSource,
  MessageType,
  AccountType,
  TokenStatus,
  DeletionRequestStatus,
  ExportJobStatus,
  DataRetentionAction,
  PrivacyAuditAction,
  HourlyStatRange,
} as const;

/**
 * 有 DB CHECK 的欄位（表、欄位、約束名、常數群組）。刻意無 CHECK
 * 的兩欄（privacy_audit_logs.action、data_retention_logs.action，
 * 理由見 db-values.ts 檔頭）不在此表；schema 註解標「刻意無 CHECK」。
 * 下方測試以 schema 註解推導欄位總數，新增有限集合欄位時必須在
 * 這裡或排除清單做決定，否則測試紅。
 */
const CHECKED_FIELDS = [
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

describe("db-values / schema.prisma 註解一致性", () => {
  const schema = readFileSync(join(__dirname, "../../../prisma/schema.prisma"), "utf8");

  it("每個常數群組在 schema 註解中列出相同值集合", () => {
    let matchedFields = 0;
    for (const [name, group] of Object.entries(GROUPS)) {
      const pattern = new RegExp(`// ${name}: ([^\\n(]+)`, "g");
      const matches = [...schema.matchAll(pattern)];
      expect(matches.length).toBeGreaterThan(0);
      for (const match of matches) {
        matchedFields += 1;
        const documented = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
        expect(new Set(documented)).toEqual(new Set(Object.values(group)));
      }
    }
    // AccountType 出現在 ownerType 與 userType 兩欄，其餘各一欄
    expect(matchedFields).toBe(Object.keys(GROUPS).length + 1);
  });

  it("ExportJobStatus 含 expired（TYP-5 原始漂移）", () => {
    expect(Object.values(ExportJobStatus)).toContain("expired");
  });

  it("schema 註解的 CHECK 標記與 CHECKED_FIELDS 一致，排除欄位恰兩欄", () => {
    const documentedChecks = [...schema.matchAll(/\(CHECK ([A-Za-z0-9_]+)\)/g)].map((m) => m[1]);
    expect(new Set(documentedChecks)).toEqual(new Set(CHECKED_FIELDS.map((f) => f.constraint)));
    expect(documentedChecks).toHaveLength(CHECKED_FIELDS.length);

    const excluded = [...schema.matchAll(/\/\/ (\w+): [^\n]*（刻意無 CHECK/g)].map((m) => m[1]);
    expect(new Set(excluded)).toEqual(new Set(["DataRetentionAction", "PrivacyAuditAction"]));

    // 有限集合欄位總數 = 有 CHECK + 刻意排除（AccountType 兩欄都算）
    const totalFields = Object.keys(GROUPS).length + 1;
    expect(CHECKED_FIELDS.length + excluded.length).toBe(totalFields);
  });
});

describe("db-values / migration CHECK 最終定義一致性（ZU）", () => {
  interface FinalConstraint {
    column: string;
    values: string[];
  }

  function replayMigrations(): Map<string, FinalConstraint> {
    const migrationsDir = join(__dirname, "../../../prisma/migrations");
    const names = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    const final = new Map<string, FinalConstraint>();
    // 只認本專案寫法；出現解析不到的 CHECK 形式由下方計數斷言抓漏，
    // 逼人擴充解析器而不是默默放行。
    const eventPattern =
      /ALTER TABLE "([^"]+)"\s+DROP CONSTRAINT(?: IF EXISTS)? "([^"]+)"|ALTER TABLE "([^"]+)"\s+ADD CONSTRAINT "([^"]+)"\s+CHECK \("([^"]+)" IN \(([^)]*)\)\)/g;

    for (const name of names) {
      const raw = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8");
      // 去掉整行註解，避免檔頭說明文字被誤認成約束定義
      const sql = raw
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n");

      const checkOccurrences = [...sql.matchAll(/\bCHECK\s*\(/g)].length;
      let parsedAdds = 0;
      for (const match of sql.matchAll(eventPattern)) {
        if (match[1] !== undefined) {
          final.delete(`${match[1]}.${match[2]}`);
        } else {
          parsedAdds += 1;
          const values = [...match[6].matchAll(/'([^']*)'/g)].map((m) => m[1]);
          final.set(`${match[3]}.${match[4]}`, { column: match[5], values });
        }
      }
      expect({ migration: name, parsedAdds }).toEqual({
        migration: name,
        parsedAdds: checkOccurrences,
      });
    }
    return final;
  }

  it("全部 migration 套用後的 CHECK 集合恰為 CHECKED_FIELDS，值集合等於常數", () => {
    const final = replayMigrations();
    expect(new Set(final.keys())).toEqual(
      new Set(CHECKED_FIELDS.map((f) => `${f.table}.${f.constraint}`))
    );
    for (const field of CHECKED_FIELDS) {
      const constraint = final.get(`${field.table}.${field.constraint}`);
      expect(constraint?.column).toBe(field.column);
      expect(new Set(constraint?.values)).toEqual(new Set(Object.values(field.group)));
    }
  });
});
