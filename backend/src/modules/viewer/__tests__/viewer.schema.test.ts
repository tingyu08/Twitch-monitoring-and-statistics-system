/**
 * Tests for the viewer Zod schemas (Round 3 review, H1).
 * The schemas must match the controllers and the frontend field names exactly;
 * Zod strips unlisted fields by default, so a mismatch silently empties req.body.
 */
import {
  acceptAllConsentSchema,
  cancelDeletionSchema,
  channelStatsQuerySchema,
  deleteDashboardLayoutSchema,
  listenChannelsSchema,
  messageStatsQuerySchema,
  saveDashboardLayoutSchema,
  clearAllMessagesSchema,
  clearChannelMessagesSchema,
  consentSchema,
  deleteAccountSchema,
  requestExportSchema,
  updateConsentSettingsSchema,
  updatePrivacySettingsSchema,
} from "../viewer.schema";

describe("consentSchema (H1)", () => {
  it("accepts { consented, consentVersion }", () => {
    const result = consentSchema.body.safeParse({ consented: true, consentVersion: 3 });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ consented: true, consentVersion: 3 });
    }
  });

  it("accepts { consented } without consentVersion", () => {
    expect(consentSchema.body.safeParse({ consented: false }).success).toBe(true);
  });

  it("rejects the old field name { consent }", () => {
    expect(consentSchema.body.safeParse({ consent: true }).success).toBe(false);
  });

  it("rejects an out-of-range consentVersion (Int4 overflow guard)", () => {
    expect(consentSchema.body.safeParse({ consented: true, consentVersion: 0 }).success).toBe(
      false
    );
    expect(consentSchema.body.safeParse({ consented: true, consentVersion: 1001 }).success).toBe(
      false
    );
    expect(consentSchema.body.safeParse({ consented: true, consentVersion: 1.5 }).success).toBe(
      false
    );
  });

  it("rejects unknown fields (strict)", () => {
    expect(consentSchema.body.safeParse({ consented: true, bogus: 1 }).success).toBe(false);
  });
});

describe("updateConsentSettingsSchema (H1)", () => {
  it("accepts collect* fields", () => {
    const result = updateConsentSettingsSchema.body.safeParse({
      collectChatMessages: false,
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ collectChatMessages: false });
    }
  });

  it("rejects the old track* field names", () => {
    expect(updateConsentSettingsSchema.body.safeParse({ trackWatchTime: true }).success).toBe(
      false
    );
  });

  it("rejects a misspelled field (strict)", () => {
    expect(updateConsentSettingsSchema.body.safeParse({ collectChatMessage: false }).success).toBe(
      false
    );
  });

  it("rejects an empty body (would otherwise write an empty audit log)", () => {
    expect(updateConsentSettingsSchema.body.safeParse({}).success).toBe(false);
  });
});

describe("updatePrivacySettingsSchema (H1)", () => {
  it("accepts { pauseCollection }", () => {
    const result = updatePrivacySettingsSchema.body.safeParse({ pauseCollection: true });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data).toEqual({ pauseCollection: true });
    }
  });

  it("rejects a missing pauseCollection", () => {
    expect(updatePrivacySettingsSchema.body.safeParse({}).success).toBe(false);
  });

  it("rejects the removed dead fields", () => {
    expect(
      updatePrivacySettingsSchema.body.safeParse({
        pauseCollection: true,
        dataRetentionDays: 30,
      }).success
    ).toBe(false);
    expect(
      updatePrivacySettingsSchema.body.safeParse({
        pauseCollection: true,
        allowPublicProfile: true,
      }).success
    ).toBe(false);
  });
});

describe("acceptAllConsentSchema (UV)", () => {
  it("accepts an empty body", () => {
    expect(acceptAllConsentSchema.body.safeParse({}).success).toBe(true);
  });

  // opt-all 僅全開、不讀 body；帶 { enabled: false } 想全關的呼叫必須被拒，
  // 不能被當成接受全部寫入同意。
  it("rejects any body field (no opt-out via opt-all)", () => {
    expect(acceptAllConsentSchema.body.safeParse({ enabled: false }).success).toBe(false);
  });
});

describe("clearAllMessagesSchema (VF)", () => {
  it("accepts empty query and body", () => {
    expect(clearAllMessagesSchema.query.safeParse({}).success).toBe(true);
    expect(clearAllMessagesSchema.body.safeParse({}).success).toBe(true);
  });

  // 想清單一頻道卻把 channelId 放 query/body 的誤用必須被拒，
  // 不能刪光全部頻道訊息。
  it("rejects channelId in query or body", () => {
    const channelId = "7f3c2a10-1b2c-4d5e-8f90-123456789abc";
    expect(clearAllMessagesSchema.query.safeParse({ channelId }).success).toBe(false);
    expect(clearAllMessagesSchema.body.safeParse({ channelId }).success).toBe(false);
  });
});

// 第 6 輪審查 ZG 守門：consent/pref/privacy 改狀態端點 body strict 的
// schema，query 也必須 strict——參數放錯到 query（?enabled=false、
// ?consentVersion=2、?before=...）以前靜默忽略、照樣執行反向操作。
// 名單恰 9 個，新增同類 schema 須同步加入，避免空集合假綠。
describe("strict query guard (ZG)", () => {
  const strictSchemas = [
    ["consentSchema", consentSchema, { consented: true }],
    ["updateConsentSettingsSchema", updateConsentSettingsSchema, { collectChatMessages: false }],
    ["acceptAllConsentSchema", acceptAllConsentSchema, {}],
    ["updatePrivacySettingsSchema", updatePrivacySettingsSchema, { pauseCollection: true }],
    ["clearAllMessagesSchema", clearAllMessagesSchema, {}],
    ["clearChannelMessagesSchema", clearChannelMessagesSchema, {}],
    ["requestExportSchema", requestExportSchema, {}],
    ["deleteAccountSchema", deleteAccountSchema, {}],
    ["cancelDeletionSchema", cancelDeletionSchema, {}],
  ] as const;

  it("covers exactly the 9 strict-body viewer schemas", () => {
    expect(strictSchemas).toHaveLength(9);
  });

  it.each(strictSchemas)("%s rejects unknown query and body fields", (_name, schema, validBody) => {
    expect(schema.query.safeParse({}).success).toBe(true);
    expect(schema.query.safeParse({ enabled: "false" }).success).toBe(false);
    expect(schema.body.safeParse(validBody).success).toBe(true);
    expect(schema.body.safeParse({ ...validBody, zgUnknown: true }).success).toBe(false);
  });
});

// 第 6 輪審查 ZK：dashboard-layout 頂層 strict、DELETE 拆 schema、
// 讀取端點 strict query；listen-channels 刻意豁免（自動同步、前端吞錯重送）
describe("dashboard-layout / read query strict (ZK)", () => {
  const channelId = "7f3c2a10-1b2c-4d5e-8f90-123456789abc";
  const item = { i: "a", x: 0, y: 0, w: 2, h: 2 };

  it("saveDashboardLayout accepts { channelId, layout } and rejects unknown top-level/query", () => {
    expect(saveDashboardLayoutSchema.body.safeParse({ channelId, layout: [item] }).success).toBe(
      true
    );
    expect(
      saveDashboardLayoutSchema.body.safeParse({ channelId, layout: [item], channelld: channelId })
        .success
    ).toBe(false);
    expect(saveDashboardLayoutSchema.query.safeParse({}).success).toBe(true);
    expect(saveDashboardLayoutSchema.query.safeParse({ channelId }).success).toBe(false);
  });

  it("layout items stay non-strict (extra RGL fields stripped, not rejected)", () => {
    const result = saveDashboardLayoutSchema.body.safeParse({
      channelId,
      layout: [{ ...item, moved: false }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.layout).toStrictEqual([item]);
    }
  });

  // ABY：static/isDraggable/isResizable 不再宣告，前端從不送、service
  // 剝除不落庫；錯型別也不再 400，與 moved 等 RGL 欄位一致剝除。
  it("static/isDraggable/isResizable stripped even with wrong types (ABY)", () => {
    const result = saveDashboardLayoutSchema.body.safeParse({
      channelId,
      layout: [{ ...item, static: "yes", isDraggable: "yes", isResizable: null }],
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.layout).toStrictEqual([item]);
    }
  });

  it("deleteDashboardLayout rejects query/body misuse, keeps uuid params", () => {
    expect(deleteDashboardLayoutSchema.query.safeParse({ confirm: "false" }).success).toBe(false);
    expect(deleteDashboardLayoutSchema.body.safeParse({ confirm: false }).success).toBe(false);
    expect(deleteDashboardLayoutSchema.params.safeParse({ channelId }).success).toBe(true);
    expect(deleteDashboardLayoutSchema.params.safeParse({ channelId: "nope" }).success).toBe(false);
  });

  it("channelStats/messageStats query reject misspelled keys", () => {
    expect(channelStatsQuerySchema.query.safeParse({ days: "7" }).success).toBe(true);
    expect(channelStatsQuerySchema.query.safeParse({ day: "7" }).success).toBe(false);
    expect(
      channelStatsQuerySchema.query.safeParse({ startDate: "2026-01-01", endDate: "2026-01-31" })
        .success
    ).toBe(true);
    expect(messageStatsQuerySchema.query.safeParse({ startdate: "2026-01-01" }).success).toBe(
      false
    );
  });

  it("listenChannels stays exempt: extra fields stripped, channels still required", () => {
    expect(
      listenChannelsSchema.body.safeParse({
        channels: [{ channelName: "foo", isLive: true, priority: 10 }],
        futureField: 1,
      }).success
    ).toBe(true);
    expect(listenChannelsSchema.body.safeParse({ channel: [] }).success).toBe(false);
  });
});
