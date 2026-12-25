/**
 * Tests for the viewer Zod schemas (Round 3 review, H1).
 * The schemas must match the controllers and the frontend field names exactly;
 * Zod strips unlisted fields by default, so a mismatch silently empties req.body.
 */
import {
  acceptAllConsentSchema,
  clearAllMessagesSchema,
  consentSchema,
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
