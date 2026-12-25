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
 *
 * 第 6 輪審查 AAD：數值範圍 CHECK 同樣重放比對
 * NUMERIC_RANGE_CHECKS，並解析 schema 全部 Int/Float 欄位做
 * 完整性檢查（每欄恰在清單或附理由的排除清單）；migrations
 * README 的盤點查詢由常數產生後逐行比對，避免漏欄無提示。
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
  MAX_HEARTBEAT_DURATION_SECONDS,
  MessageType,
  NUMERIC_RANGE_CHECKS,
  NUMERIC_RANGE_EXCLUSIONS,
  numericRangeConstraintName,
  PrivacyAuditAction,
  TokenStatus,
  type NumericRangeCheck,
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

describe("db-values / migration CHECK 最終定義一致性（ZU + AAD）", () => {
  type FinalConstraint =
    | { kind: "values"; column: string; values: string[] }
    | { kind: "range"; column: string; min: number; max: number | null; finite: boolean };

  function replayMigrations(): Map<string, FinalConstraint> {
    const migrationsDir = join(__dirname, "../../../prisma/migrations");
    const names = readdirSync(migrationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();

    const final = new Map<string, FinalConstraint>();
    // 只認本專案寫法；出現解析不到的 CHECK / DROP 形式由下方計數
    // 斷言抓漏，逼人擴充解析器而不是默默放行。一條 ALTER TABLE 可
    // 帶多個 DROP/ADD（AAD 同表多欄一次掃描），先切出 ALTER 語句
    // 再逐項解析（舊解析器只認每條 ALTER 的第一個 DROP）。
    const alterPattern = /ALTER TABLE "([^"]+)"([\s\S]*?);/g;
    const dropPattern = /DROP CONSTRAINT(?: IF EXISTS)? "([^"]+)"/g;
    const addValuesPattern = /ADD CONSTRAINT "([^"]+)"\s+CHECK \("([^"]+)" IN \(([^)]*)\)\)/g;
    // 反向參照 \2 確認上下界是同一欄；三種形式：>= min、
    // >= min AND <= max、>= min AND < 'Infinity'::float8（finite）
    const addRangePattern =
      /ADD CONSTRAINT "([^"]+)"\s+CHECK \("([^"]+)" >= (-?\d+(?:\.\d+)?)(?: AND "\2" <= (-?\d+(?:\.\d+)?)| AND "\2" < 'Infinity'::float8)?\)/g;

    for (const name of names) {
      const raw = readFileSync(join(migrationsDir, name, "migration.sql"), "utf8");
      // 去掉整行註解，避免檔頭說明文字被誤認成約束定義
      const sql = raw
        .split("\n")
        .filter((line) => !line.trimStart().startsWith("--"))
        .join("\n");

      const checkOccurrences = [...sql.matchAll(/\bCHECK\s*\(/g)].length;
      const dropOccurrences = [...sql.matchAll(/\bDROP CONSTRAINT\b/g)].length;
      let parsedAdds = 0;
      let parsedDrops = 0;
      for (const alter of sql.matchAll(alterPattern)) {
        const table = alter[1];
        const body = alter[2];
        for (const drop of body.matchAll(dropPattern)) {
          parsedDrops += 1;
          final.delete(`${table}.${drop[1]}`);
        }
        for (const add of body.matchAll(addValuesPattern)) {
          parsedAdds += 1;
          const values = [...add[3].matchAll(/'([^']*)'/g)].map((m) => m[1]);
          final.set(`${table}.${add[1]}`, { kind: "values", column: add[2], values });
        }
        for (const add of body.matchAll(addRangePattern)) {
          parsedAdds += 1;
          final.set(`${table}.${add[1]}`, {
            kind: "range",
            column: add[2],
            min: Number(add[3]),
            max: add[4] === undefined ? null : Number(add[4]),
            finite: add[0].includes("'Infinity'::float8"),
          });
        }
      }
      expect({ migration: name, parsedAdds, parsedDrops }).toEqual({
        migration: name,
        parsedAdds: checkOccurrences,
        parsedDrops: dropOccurrences,
      });
    }
    return final;
  }

  it("全部 migration 套用後的 CHECK 集合恰為值集合 9 個 + 數值範圍清單", () => {
    const final = replayMigrations();
    const expectedKeys = [
      ...CHECKED_FIELDS.map((f) => `${f.table}.${f.constraint}`),
      ...NUMERIC_RANGE_CHECKS.map(
        (c) => `${c.table}.${numericRangeConstraintName(c.table, c.column)}`
      ),
    ];
    expect(new Set(final.keys())).toEqual(new Set(expectedKeys));
    expect(final.size).toBe(expectedKeys.length);

    for (const field of CHECKED_FIELDS) {
      const constraint = final.get(`${field.table}.${field.constraint}`);
      expect(constraint?.kind).toBe("values");
      if (constraint?.kind === "values") {
        expect(constraint.column).toBe(field.column);
        expect(new Set(constraint.values)).toEqual(new Set(Object.values(field.group)));
      }
    }
    for (const check of NUMERIC_RANGE_CHECKS) {
      const constraint = final.get(
        `${check.table}.${numericRangeConstraintName(check.table, check.column)}`
      );
      expect(constraint).toEqual({
        kind: "range",
        column: check.column,
        min: check.min,
        max: check.max,
        finite: check.finite,
      });
    }
  });
});

describe("db-values / 數值欄位完整性（AAD）", () => {
  const schema = readFileSync(join(__dirname, "../../../prisma/schema.prisma"), "utf8");

  function schemaNumericFields(): { table: string; column: string; kind: "int" | "float" }[] {
    const fields: { table: string; column: string; kind: "int" | "float" }[] = [];
    for (const model of schema.matchAll(/model (\w+) \{([\s\S]*?)\n\}/g)) {
      const table = model[2].match(/@@map\("([^"]+)"\)/)?.[1] ?? model[1];
      for (const field of model[2].matchAll(/^\s+(\w+)\s+(Int|Float)\??(?:\s|$)/gm)) {
        fields.push({
          table,
          column: field[1],
          kind: field[2] === "Int" ? "int" : "float",
        });
      }
    }
    return fields;
  }

  it("schema 每個 Int/Float 欄位恰在範圍清單或排除清單，型別一致", () => {
    const fields = schemaNumericFields();
    // 盤點總數鎖定：欄位增減時先確認清單與排除理由都更新
    expect(fields).toHaveLength(65);

    const decided = new Map<string, string>();
    for (const check of NUMERIC_RANGE_CHECKS) {
      const key = `${check.table}.${check.column}`;
      expect(decided.has(key)).toBe(false);
      decided.set(key, check.kind);
      // Float 無上限必須 finite，否則 >= min 會放行 NaN；Int 不得 finite
      if (check.kind === "float") {
        expect(check.max !== null || check.finite).toBe(true);
      } else {
        expect(check.finite).toBe(false);
      }
      expect(numericRangeConstraintName(check.table, check.column).length).toBeLessThanOrEqual(63);
    }
    for (const exclusion of NUMERIC_RANGE_EXCLUSIONS) {
      const key = `${exclusion.table}.${exclusion.column}`;
      expect(decided.has(key)).toBe(false);
      expect(exclusion.reason.length).toBeGreaterThan(0);
      decided.set(key, "excluded");
    }

    for (const field of fields) {
      const decision = decided.get(`${field.table}.${field.column}`);
      expect({ field: `${field.table}.${field.column}`, decided: decision !== undefined }).toEqual({
        field: `${field.table}.${field.column}`,
        decided: true,
      });
      if (decision !== "excluded") {
        expect(decision).toBe(field.kind);
      }
    }
    expect(decided.size).toBe(fields.length);
  });

  it("心跳上限常數與 openapi.yaml 的 maximum 一致（YAML 無法引用常數）", () => {
    const openapi = readFileSync(
      join(__dirname, "../../../../docs/technical/api/openapi.yaml"),
      "utf8"
    );
    const match = openapi.match(/duration: \{ type: integer, minimum: 1, maximum: (\d+) \}/);
    expect(match).not.toBeNull();
    expect(Number(match?.[1])).toBe(MAX_HEARTBEAT_DURATION_SECONDS);
  });

  it("migrations README 盤點查詢逐行等於由常數產生的版本", () => {
    const readme = readFileSync(join(__dirname, "../../../prisma/migrations/README.md"), "utf8");
    const exprOf = (check: NumericRangeCheck): string => {
      const col = `"${check.column}"`;
      if (check.max !== null) return `${col} >= ${check.min} AND ${col} <= ${check.max}`;
      if (check.finite) return `${col} >= ${check.min} AND ${col} < 'Infinity'::float8`;
      return `${col} >= ${check.min}`;
    };
    const byTable = new Map<string, NumericRangeCheck[]>();
    for (const check of NUMERIC_RANGE_CHECKS) {
      const list = byTable.get(check.table) ?? [];
      list.push(check);
      byTable.set(check.table, list);
    }
    for (const [table, checks] of byTable) {
      const filters = checks
        .map((c) => `count(*) FILTER (WHERE NOT (${exprOf(c)})) AS "${c.column}"`)
        .join(", ");
      expect(readme).toContain(`SELECT count(*) AS total, ${filters} FROM "${table}";`);
    }
  });
});
