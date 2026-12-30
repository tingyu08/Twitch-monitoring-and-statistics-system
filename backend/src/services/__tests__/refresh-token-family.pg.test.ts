/**
 * refresh 輪換真 PostgreSQL 測試。
 * 驗證 migration 建表、原子輪換 SQL、並行同代次收斂、重用分級。
 */
jest.mock("../../db/prisma", () =>
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  require("../../../test-helpers/pg-test-db").mockPrismaModule("refresh_family_pg")
);

import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import {
  createRefreshTokenFamily,
  rotateRefreshTokenFamily,
} from "../refresh-token-family.service";

const pg = createPgTestDb("refresh_family_pg");

describePg("refresh token family 輪換（真 PostgreSQL）", () => {
  beforeAll(() => pg.init());
  afterAll(() => pg.teardown(prisma));

  async function insertViewer(id: string, tokenVersion = 1): Promise<void> {
    await pg.exec(
      `INSERT INTO "viewers" ("id", "twitchUserId", "tokenVersion", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, now(), now())`,
      [id, `tw-${id}`, tokenVersion]
    );
  }

  async function createFamily(viewerId: string): Promise<string> {
    return prisma.$transaction((tx) => createRefreshTokenFamily(tx, viewerId));
  }

  it("三個並行請求送同一代次：全部成功且收斂同一代", async () => {
    await insertViewer("viewer-concurrent");
    const fid = await createFamily("viewer-concurrent");
    const input = { fid, gen: 0, viewerId: "viewer-concurrent", tokenVersion: 1 };

    const outcomes = await Promise.all([
      rotateRefreshTokenFamily(input),
      rotateRefreshTokenFamily(input),
      rotateRefreshTokenFamily(input),
    ]);

    for (const outcome of outcomes) {
      expect(outcome.kind === "rotated" || outcome.kind === "grace").toBe(true);
      if (outcome.kind === "rotated" || outcome.kind === "grace") {
        expect(outcome.gen).toBe(1);
      }
    }
    expect(outcomes.filter((o) => o.kind === "rotated")).toHaveLength(1);
  });

  it("回應遺失：60 秒後舊代次只刪 family、不 bump", async () => {
    await insertViewer("viewer-lost");
    const fid = await createFamily("viewer-lost");
    const input = { fid, gen: 0, viewerId: "viewer-lost", tokenVersion: 1 };

    await expect(rotateRefreshTokenFamily(input)).resolves.toEqual({
      kind: "rotated",
      gen: 1,
    });
    await pg.exec(
      `UPDATE "refresh_token_families" SET "rotatedAt" = now() - interval '61 seconds'
       WHERE "id" = $1`,
      [fid]
    );
    // 不相干的使用者代次相同：刪除少了 id 條件，這一列就會一起被刪、被迫登出
    await insertViewer("viewer-same-gen");
    const otherFid = await createFamily("viewer-same-gen");
    const otherInput = { fid: otherFid, gen: 0, viewerId: "viewer-same-gen", tokenVersion: 1 };
    await expect(rotateRefreshTokenFamily(otherInput)).resolves.toEqual({
      kind: "rotated",
      gen: 1,
    });

    const outcome = await rotateRefreshTokenFamily(input);
    expect(outcome).toMatchObject({ kind: "reuse", bumped: false, generationGap: 1 });
    const families = await pg.query(
      `SELECT "id" FROM "refresh_token_families" WHERE "viewerId" = ANY($1)`,
      [["viewer-lost", "viewer-same-gen"]]
    );
    expect(families).toEqual([{ id: otherFid }]);
    const viewers = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM "viewers" WHERE "id" = $1`,
      ["viewer-lost"]
    );
    expect(viewers[0]!.tokenVersion).toBe(1);
  });

  it("差 2 代：bump tokenVersion 並刪所有 family", async () => {
    await insertViewer("viewer-reuse");
    const fid = await createFamily("viewer-reuse");
    await createFamily("viewer-reuse"); // 另一裝置的 family
    const base = { fid, viewerId: "viewer-reuse", tokenVersion: 1 };

    await rotateRefreshTokenFamily({ ...base, gen: 0 });
    await rotateRefreshTokenFamily({ ...base, gen: 1 });
    const outcome = await rotateRefreshTokenFamily({ ...base, gen: 0 });

    expect(outcome).toMatchObject({ kind: "reuse", bumped: true, generationGap: 2 });
    const viewers = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM "viewers" WHERE "id" = $1`,
      ["viewer-reuse"]
    );
    expect(viewers[0]!.tokenVersion).toBe(2);
    const families = await pg.query(
      `SELECT "id" FROM "refresh_token_families" WHERE "viewerId" = $1`,
      ["viewer-reuse"]
    );
    expect(families).toHaveLength(0);
  });

  it("tokenVersion 不符（已登出）不輪換也不 bump", async () => {
    await insertViewer("viewer-logout", 2);
    const fid = await createFamily("viewer-logout");
    const outcome = await rotateRefreshTokenFamily({
      fid,
      gen: 0,
      viewerId: "viewer-logout",
      tokenVersion: 1,
    });
    expect(outcome).toEqual({ kind: "invalid" });
    const viewers = await pg.query<{ tokenVersion: number }>(
      `SELECT "tokenVersion" FROM "viewers" WHERE "id" = $1`,
      ["viewer-logout"]
    );
    expect(viewers[0]!.tokenVersion).toBe(2);
  });
});
