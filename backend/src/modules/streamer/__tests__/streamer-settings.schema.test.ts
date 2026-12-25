import {
  createTemplateSchema,
  deleteTemplateSchema,
  updateSettingsSchema,
  updateTemplateSchema,
} from "../streamer-settings.schema";

describe("streamer-settings.schema", () => {
  it("accepts valid update settings payload", () => {
    const parsed = updateSettingsSchema.body.parse({
      title: "  New title  ",
      gameId: " 123 ",
      tags: ["Tag1", "Tag2"],
      language: "zh-TW",
    });

    expect(parsed).toEqual({
      title: "New title",
      gameId: "123",
      tags: ["Tag1", "Tag2"],
      language: "zh-TW",
    });
  });

  it("rejects empty update settings payload", () => {
    const result = updateSettingsSchema.body.safeParse({});

    expect(result.success).toBe(false);
  });

  it("accepts valid create template payload", () => {
    const parsed = createTemplateSchema.body.parse({
      templateName: "  My Template ",
      title: "  Stream Title ",
      gameName: "  Game Name ",
      language: "en",
    });

    expect(parsed).toEqual({
      templateName: "My Template",
      title: "Stream Title",
      gameName: "Game Name",
      language: "en",
    });
  });

  it("accepts valid update template payload and rejects empty payload", () => {
    const valid = updateTemplateSchema.body.safeParse({
      templateName: "  Updated ",
      language: "ja",
    });
    const invalid = updateTemplateSchema.body.safeParse({});

    expect(valid.success).toBe(true);
    expect(invalid.success).toBe(false);
  });

  // 第 6 輪審查 BK N5：tags 只允許 Unicode 字母與數字（trim 後）。
  describe("tags", () => {
    const schemas = [
      ["updateSettings", (tags: string[]) => updateSettingsSchema.body.safeParse({ tags })],
      [
        "createTemplate",
        (tags: string[]) =>
          createTemplateSchema.body.safeParse({ templateName: "T", title: "Title", tags }),
      ],
      ["updateTemplate", (tags: string[]) => updateTemplateSchema.body.safeParse({ tags })],
    ] as const;

    it.each(schemas)("%s accepts letters/numbers incl. CJK and trims", (_name, parse) => {
      const result = parse(["  English1 ", "\u4e2d\u6587", "\u65e5\u672c\u8a9e2"]);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.tags).toEqual(["English1", "\u4e2d\u6587", "\u65e5\u672c\u8a9e2"]);
      }
    });

    it.each(schemas)("%s rejects tags with spaces or symbols", (_name, parse) => {
      expect(parse(["two words"]).success).toBe(false);
      expect(parse(["tag-with-dash"]).success).toBe(false);
      expect(parse(["#hashtag"]).success).toBe(false);
      expect(parse(["emoji\u{1F600}"]).success).toBe(false);
    });

    // 第 6 輪審查 EF：印地/泰文含組合記號（\p{M}）要能通過；NFC 正規化後比 code point 數。
    it.each(schemas)("%s accepts combining marks and NFC-normalizes", (_name, parse) => {
      const hindi = "हिंदी";
      const thai = "นักเล่น";
      const result = parse([hindi, thai, "Café"]);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.tags).toEqual([hindi, thai, "Café"]);
      }
    });

    it.each(schemas)("%s limits tags to 25 characters after NFC", (_name, parse) => {
      // 25 個分解形 e+U+0301（UTF-16 長度 50）NFC 後為 25 字，應通過。
      expect(parse(["é".repeat(25)]).success).toBe(true);
      // 擴充平面字每字 UTF-16 長度 2，以 code point 計 25 字應通過、26 字擋下。
      expect(parse(["\u{20000}".repeat(25)]).success).toBe(true);
      expect(parse(["\u{20000}".repeat(26)]).success).toBe(false);
      expect(parse(["a".repeat(26)]).success).toBe(false);
      expect(parse(["   "]).success).toBe(false);
      expect(parse(["́"]).success).toBe(true);
    });
  });

  // 第 6 輪審查 CG N2：Twitch 合法語言碼（含小寫地區碼、asl、other）要能通過。
  it.each(["zh", "zh-hk", "zh-TW", "en", "asl", "other"])("accepts language %s", (language) => {
    expect(updateSettingsSchema.body.safeParse({ language }).success).toBe(true);
    expect(
      createTemplateSchema.body.safeParse({ templateName: "T", title: "Title", language }).success
    ).toBe(true);
    expect(updateTemplateSchema.body.safeParse({ language }).success).toBe(true);
  });

  it.each(["", "english", "zh_tw", "zh-hant", "e", "OTHER1"])("rejects language %s", (language) => {
    expect(updateSettingsSchema.body.safeParse({ language }).success).toBe(false);
  });

  // 第 6 輪審查 CG N3：gameId "" 代表清除分類，updateSettings 要放行。
  it("allows clearing the game category with an empty gameId", () => {
    const parsed = updateSettingsSchema.body.parse({ gameId: "" });
    expect(parsed).toEqual({ gameId: "" });
    expect(updateSettingsSchema.body.safeParse({ gameId: "x".repeat(65) }).success).toBe(false);
  });
});

// 第 6 輪審查 ZK：body strict + query strict 空物件，拼錯/放錯位置直接拒絕
describe("strict body/query (ZK)", () => {
  it("rejects misspelled settings/template fields instead of stripping them", () => {
    expect(updateSettingsSchema.body.safeParse({ title: "T", gameid: "123" }).success).toBe(false);
    expect(
      createTemplateSchema.body.safeParse({ templateName: "T", title: "T", gamename: "G" }).success
    ).toBe(false);
    expect(updateTemplateSchema.body.safeParse({ titel: "T" }).success).toBe(false);
  });

  it("rejects any query parameter on settings/templates writes", () => {
    for (const schema of [updateSettingsSchema, createTemplateSchema, updateTemplateSchema]) {
      expect(schema.query.safeParse({}).success).toBe(true);
      expect(schema.query.safeParse({ title: "T" }).success).toBe(false);
    }
  });

  it("deleteTemplateSchema rejects query/body misuse", () => {
    expect(deleteTemplateSchema.query.safeParse({}).success).toBe(true);
    expect(deleteTemplateSchema.query.safeParse({ confirm: "false" }).success).toBe(false);
    expect(deleteTemplateSchema.body.safeParse({}).success).toBe(true);
    expect(deleteTemplateSchema.body.safeParse({ confirm: false }).success).toBe(false);
  });
});
