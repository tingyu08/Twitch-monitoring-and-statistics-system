/**
 * Cheer 匿名同意查詢的真 PostgreSQL 整合測試。
 *
 * 決定贊助者是否以實名寫入的查詢（tx 內 SELECT ... FOR SHARE 查
 * viewers 的暫停旗標與同意版本）在 mock 測試下只看得到參數形狀，
 * 欄位名打錯、版本門檻接錯這類錯誤要真資料列才驗得到。這支在
 * TEST_POSTGRES_URL 有設定時才執行（CI 已設 postgres:17 service），
 * 在獨立 schema 重放 migrations 建表，走真 handler 寫入
 * cheer_events 後斷言身分欄位。本機可用 PGlite socket server
 * 驗證（--runInBand，最終以 CI 為準）。FOR SHARE 與暫停切換的
 * 互斥用持鎖寫法驗（另一連線先更新暫停旗標不 commit，cheer
 * 必須等鎖、commit 後讀到新值改匿名），不用 sleep 猜時序；
 * PGlite 單一 backend 時該案跳過鎖斷言，CI 真 PostgreSQL 跑
 * 完整斷言。
 */

// 同意門檻每次呼叫才讀環境，固定 explicit 才驗得到舊版同意
// 不算數；REDIS_URL 清空避免本機 .env 的 Redis 被快取層用上
process.env.REDIS_URL = "";
process.env.CONSENT_MODE = "explicit";

jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("cheer_consent_pg");
});

import { z } from "zod";

import { parseRawRows } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { EventSubEventHandlers } from "../twurple-eventsub-handlers";

const pg = createPgTestDb("cheer_consent_pg");
const handlers = new EventSubEventHandlers();

const BROADCASTER_ID = "cheer-consent-broadcaster";

async function cheer(userId: string, bits: number, isAnonymous = false): Promise<void> {
  await handlers.handleChannelCheer({
    broadcasterId: BROADCASTER_ID,
    broadcasterDisplayName: "CheerConsentStreamer",
    userId,
    userDisplayName: `Fan ${userId}`,
    bits,
    isAnonymous,
  });
}

async function cheerRow(bits: number) {
  const rows = await prisma.cheerEvent.findMany({
    where: { bits },
    select: { twitchUserId: true, userName: true, isAnonymous: true, bits: true },
  });
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

describePg("channel.cheer 同意查詢（真 PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await pg.exec(
      `INSERT INTO streamers (id, "twitchUserId", "displayName", "updatedAt")
       VALUES ('cheer-consent-streamer', $1, 'CheerConsentStreamer', CURRENT_TIMESTAMP)`,
      [BROADCASTER_ID]
    );
    // 已明確同意（現行版本）未暫停、已同意但暫停收集、
    // 從未同意（consentedAt 為空）、舊版登入同意（版本 1）
    await pg.exec(
      `INSERT INTO viewers
         (id, "twitchUserId", "collectionPaused", "consentedAt", "consentVersion", "updatedAt")
       VALUES
         ('cheer-viewer-ok', 'cheer-fan-ok', false, CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP),
         ('cheer-viewer-paused', 'cheer-fan-paused', true, CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP),
         ('cheer-viewer-none', 'cheer-fan-none', false, NULL, NULL, CURRENT_TIMESTAMP),
         ('cheer-viewer-old', 'cheer-fan-old', false, CURRENT_TIMESTAMP, 1, CURRENT_TIMESTAMP),
         ('cheer-viewer-lock', 'cheer-fan-lock', false, CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP)`
    );
  }, 60000);

  afterAll(async () => {
    await pg.teardown(prisma);
  });

  it("已明確同意且未暫停：以實名寫入", async () => {
    await cheer("cheer-fan-ok", 101);
    await expect(cheerRow(101)).resolves.toMatchObject({
      twitchUserId: "cheer-fan-ok",
      userName: "Fan cheer-fan-ok",
      isAnonymous: false,
    });
  });

  it("暫停收集：改匿名寫入，bits 照存", async () => {
    await cheer("cheer-fan-paused", 102);
    await expect(cheerRow(102)).resolves.toMatchObject({
      twitchUserId: null,
      userName: null,
      isAnonymous: true,
      bits: 102,
    });
  });

  it("尚未同意：改匿名寫入", async () => {
    await cheer("cheer-fan-none", 103);
    await expect(cheerRow(103)).resolves.toMatchObject({
      twitchUserId: null,
      userName: null,
      isAnonymous: true,
    });
  });

  it("舊版同意（版本低於現行門檻）：改匿名寫入", async () => {
    await cheer("cheer-fan-old", 104);
    await expect(cheerRow(104)).resolves.toMatchObject({
      twitchUserId: null,
      userName: null,
      isAnonymous: true,
    });
  });

  it("從未註冊（無 viewer 列）：維持實名寫入", async () => {
    // 無列可查同意狀態，現行取捨是維持實名（殘餘事項另有文件記載）
    await cheer("cheer-fan-unregistered", 105);
    await expect(cheerRow(105)).resolves.toMatchObject({
      twitchUserId: "cheer-fan-unregistered",
      userName: "Fan cheer-fan-unregistered",
      isAnonymous: false,
    });
  });

  it("暫停切換未 commit 時 cheer 等鎖，commit 後改匿名", async () => {
    // 持鎖者（pg helper 連線）在交易內把暫停旗標改 true 但不
    // commit；cheer 的同意查詢帶 FOR SHARE，必須等這把列鎖，
    // commit 後讀到新值。拿掉 FOR SHARE 會直接讀舊值以實名
    // 寫入，且永遠不進入等鎖狀態，本案在 waitUntilBlocked 紅。
    const holderPid = (await pg.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`))[0]!.pid;
    const prismaPid = parseRawRows(
      "cheer-consent-backend-pid",
      z.object({ pid: z.number() }),
      await prisma.$queryRaw`SELECT pg_backend_pid() AS pid`
    )[0]!.pid;
    if (holderPid === prismaPid) {
      // PGlite 單一底層連線：鎖互斥驗不到（CI postgres:17 會跑完整斷言）
      console.warn("cheer 持鎖測試：單一 backend（PGlite），跳過鎖斷言");
      return;
    }

    await pg.exec("BEGIN");
    let pending: Promise<void> | undefined;
    try {
      await pg.exec(
        `UPDATE viewers SET "collectionPaused" = true WHERE "twitchUserId" = 'cheer-fan-lock'`
      );
      pending = cheer("cheer-fan-lock", 107);
      pending.catch(() => undefined);
      const deadline = Date.now() + 5000;
      for (;;) {
        // pg_locks 即時反映等鎖狀態；持鎖者就是 pg helper 這條連線
        const rows = await pg.query<{ one: number }>(
          `SELECT 1 AS one FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`
        );
        if (rows.length > 0) break;
        if (Date.now() > deadline) {
          throw new Error("cheer 未在 5 秒內進入等鎖狀態");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await pg.exec("COMMIT");
      await pending;
    } finally {
      await pg.exec("ROLLBACK").catch(() => undefined);
      await pending?.catch(() => undefined);
    }

    await expect(cheerRow(107)).resolves.toMatchObject({
      twitchUserId: null,
      userName: null,
      isAnonymous: true,
      bits: 107,
    });
  });

  it("事件本身匿名：不查同意也匿名寫入", async () => {
    await cheer("cheer-fan-ok", 106, true);
    await expect(cheerRow(106)).resolves.toMatchObject({
      twitchUserId: null,
      userName: null,
      isAnonymous: true,
    });
  });
});
