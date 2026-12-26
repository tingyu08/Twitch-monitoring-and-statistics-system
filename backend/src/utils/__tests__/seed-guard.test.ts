import { assertSeedTargetAllowed } from "../seed-guard";

describe("assertSeedTargetAllowed (review-r4-U)", () => {
  it("allows databases whose name contains a test/dev/local segment", () => {
    expect(assertSeedTargetAllowed("postgresql://u:p@localhost:5432/twitch_test", {})).toEqual({
      host: "localhost",
      database: "twitch_test",
    });
    expect(assertSeedTargetAllowed("postgresql://u:p@localhost/dev", {})).toEqual({
      host: "localhost",
      database: "dev",
    });
    expect(assertSeedTargetAllowed("postgresql://u:p@db.internal:5432/app_local_1", {})).toEqual({
      host: "db.internal",
      database: "app_local_1",
    });
  });

  it("rejects a production-looking database on localhost (VM-local PostgreSQL)", () => {
    expect(() => assertSeedTargetAllowed("postgresql://u:p@localhost:5432/twitch", {})).toThrow(
      /SEED_CONFIRM_DATABASE=twitch/
    );
  });

  it("does not treat substrings like 'latest' or 'device' as safe segments", () => {
    expect(() => assertSeedTargetAllowed("postgresql://u:p@localhost/latest", {})).toThrow(
      /SEED_CONFIRM_DATABASE=latest/
    );
    expect(() => assertSeedTargetAllowed("postgresql://u:p@localhost/device", {})).toThrow(
      /SEED_CONFIRM_DATABASE=device/
    );
  });

  it("allows a non-safe database only when SEED_CONFIRM_DATABASE matches exactly", () => {
    expect(
      assertSeedTargetAllowed("postgresql://u:p@localhost/twitch", {
        SEED_CONFIRM_DATABASE: "twitch",
      })
    ).toEqual({ host: "localhost", database: "twitch" });
    expect(() =>
      assertSeedTargetAllowed("postgresql://u:p@localhost/twitch", {
        SEED_CONFIRM_DATABASE: "other",
      })
    ).toThrow(/SEED_CONFIRM_DATABASE=twitch/);
    expect(() =>
      assertSeedTargetAllowed("postgresql://u:p@localhost/twitch", {
        SEED_CONFIRM_DATABASE: "1",
      })
    ).toThrow(/SEED_CONFIRM_DATABASE=twitch/);
  });

  it("always rejects NODE_ENV=production, even with confirmation or a test name", () => {
    expect(() =>
      assertSeedTargetAllowed("postgresql://u:p@localhost/twitch_test", {
        NODE_ENV: "production",
      })
    ).toThrow(/production/);
    expect(() =>
      assertSeedTargetAllowed("postgresql://u:p@localhost/twitch", {
        NODE_ENV: "production",
        SEED_CONFIRM_DATABASE: "twitch",
      })
    ).toThrow(/production/);
  });

  it("rejects unparseable URLs and missing database names", () => {
    expect(() => assertSeedTargetAllowed("not a url", {})).toThrow(/無法解析/);
    expect(() => assertSeedTargetAllowed("postgresql://u:p@localhost:5432/", {})).toThrow(
      /未指定資料庫名稱/
    );
    expect(() => assertSeedTargetAllowed("postgresql://u:p@localhost", {})).toThrow(
      /未指定資料庫名稱/
    );
  });
});
