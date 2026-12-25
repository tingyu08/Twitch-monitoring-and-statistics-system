/**
 * db-values 與 schema.prisma 註解一致性（第 6 輪審查 VW / TYP-5）。
 * schema 註解格式固定為 `// GroupName: "a" | "b"`；比對集合相等，
 * 並斷言匹配到的欄位數，避免解析失敗卻默默通過。
 */
import { readFileSync } from "fs";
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
});
