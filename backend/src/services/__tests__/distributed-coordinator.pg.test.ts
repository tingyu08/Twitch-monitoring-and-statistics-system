/**
 * 分散式監聽鎖的真 PostgreSQL 整合測試。
 *
 * 取鎖是單一條件式 upsert（INSERT ... ON CONFLICT DO UPDATE ...
 * WHERE 自己持有或心跳過期 RETURNING id），mock 測試只看得到
 * SQL 字串，衝突目標、WHERE 條件寫反、RETURNING 判讀錯誤都要
 * 真資料列才驗得到。這支在 TEST_POSTGRES_URL 有設定時才執行
 * （CI 已設 postgres:17 service），在獨立 schema 重放 migrations
 * 建表，走真協調器取鎖/釋放。本機可用 PGlite socket server
 * 驗證（--runInBand，最終以 CI 為準）。
 *
 * instanceId 預設是模組層級常數，第二個協調器在 start 前改寫
 * 私有欄位即可在同程序模擬另一實例（兩者共用同一 prisma 連
 * 線池，但取鎖 SQL 的判定只看 instanceId 與心跳）。競爭案斷言
 * 恰好一個成功，與時序無關；「先查再寫」式退化靠持鎖案抓：
 * 另一連線把過期鎖改成他實例新鮮持有但不 commit，取鎖必須
 * 等列鎖、commit 後重新評估 WHERE 回 false。PGlite 單一
 * backend 時持鎖案跳過鎖斷言，CI 真 PostgreSQL 跑完整斷言。
 */

jest.mock("../../db/prisma", () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const helper =
    require("../../../test-helpers/pg-test-db") as typeof import("../../../test-helpers/pg-test-db");
  /* eslint-enable @typescript-eslint/no-require-imports */
  return helper.mockPrismaModule("dist_coord_pg");
});

import { z } from "zod";

import { parseRawRows } from "../../db/raw-rows";
import { prisma } from "../../db/prisma";
import { createPgTestDb, describePg } from "../../../test-helpers/pg-test-db";
import { assignPrivate } from "../../../test-helpers/private-access";
import { DistributedListenerCoordinator } from "../distributed-coordinator";

const pg = createPgTestDb("dist_coord_pg");
const coordinator = new DistributedListenerCoordinator();
const second = new DistributedListenerCoordinator();
assignPrivate(second, "instanceId", "coord-second-instance");

async function lockRow(channelId: string) {
  return prisma.channelListenerLock.findUnique({
    where: { channelId },
    select: { instanceId: true, lastHeartbeat: true },
  });
}

async function seedLock(channelId: string, instanceId: string, heartbeatAgeMs: number) {
  const heartbeat = new Date(Date.now() - heartbeatAgeMs);
  await prisma.channelListenerLock.create({
    data: { channelId, instanceId, lastHeartbeat: heartbeat, acquiredAt: heartbeat },
  });
}

describePg("分散式監聽鎖（真 PostgreSQL）", () => {
  beforeAll(async () => {
    await pg.init();
    await coordinator.start();
    await second.start();
    // start 不等首次心跳，而首次心跳會清掉心跳過期的鎖列；
    // 先等兩邊首次心跳跑完再種過期列，否則種子可能被清掉，
    // 過期接管案會退化成單純 INSERT 而假綠
    await coordinator["heartbeatPromise"];
    await second["heartbeatPromise"];
  }, 60000);

  afterAll(async () => {
    await second.stop();
    await coordinator.stop();
    await pg.teardown(prisma);
  });

  it("取得新頻道鎖：回 true 且 DB 列記自己", async () => {
    await expect(coordinator.tryAcquireChannel("coord-new")).resolves.toBe(true);
    await expect(lockRow("coord-new")).resolves.toMatchObject({
      instanceId: coordinator.getInstanceId(),
    });
    expect(coordinator.isHeld("coord-new")).toBe(true);
  });

  it("重複取得自己持有的鎖：回 true 且仍只有一列", async () => {
    await expect(coordinator.tryAcquireChannel("coord-new")).resolves.toBe(true);
    await expect(
      prisma.channelListenerLock.count({ where: { channelId: "coord-new" } })
    ).resolves.toBe(1);
  });

  it("他實例新鮮持有：回 false 且列不被改寫", async () => {
    await seedLock("coord-held", "other-instance", 0);
    await expect(coordinator.tryAcquireChannel("coord-held")).resolves.toBe(false);
    await expect(lockRow("coord-held")).resolves.toMatchObject({
      instanceId: "other-instance",
    });
    expect(coordinator.isHeld("coord-held")).toBe(false);
  });

  it("他實例心跳過期：接管成功、列換成自己且 id 不變", async () => {
    // 鎖逾時 60 秒，種 61 秒前的心跳；id 不變證明走的是
    // ON CONFLICT 更新分支，不是列被清掉後重新 INSERT
    await seedLock("coord-expired", "dead-instance", 61_000);
    const seeded = await prisma.channelListenerLock.findUnique({
      where: { channelId: "coord-expired" },
      select: { id: true },
    });
    await expect(coordinator.tryAcquireChannel("coord-expired")).resolves.toBe(true);
    const row = await prisma.channelListenerLock.findUnique({
      where: { channelId: "coord-expired" },
      select: { id: true, instanceId: true, lastHeartbeat: true },
    });
    expect(row?.id).toBe(seeded?.id);
    expect(row?.instanceId).toBe(coordinator.getInstanceId());
    expect(Date.now() - (row?.lastHeartbeat.getTime() ?? 0)).toBeLessThan(60_000);
  });

  it("釋放自己的鎖：列消失且可再取得", async () => {
    await coordinator.releaseChannel("coord-new");
    await expect(lockRow("coord-new")).resolves.toBeNull();
    expect(coordinator.isHeld("coord-new")).toBe(false);
    await expect(coordinator.tryAcquireChannel("coord-new")).resolves.toBe(true);
  });

  it("釋放他實例持有的頻道：不刪別人的列", async () => {
    await coordinator.releaseChannel("coord-held");
    await expect(lockRow("coord-held")).resolves.toMatchObject({
      instanceId: "other-instance",
    });
  });

  it("併發取得同一新頻道：全成功且只有一列", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => coordinator.tryAcquireChannel("coord-race"))
    );
    expect(results).toEqual(Array.from({ length: 8 }, () => true));
    await expect(
      prisma.channelListenerLock.count({ where: { channelId: "coord-race" } })
    ).resolves.toBe(1);
  });

  it("併發取得不同頻道：全成功且逐列記自己", async () => {
    const channels = Array.from({ length: 20 }, (_, i) => `coord-many-${i}`);
    const results = await Promise.all(channels.map((ch) => coordinator.tryAcquireChannel(ch)));
    expect(results).toEqual(channels.map(() => true));
    await expect(
      prisma.channelListenerLock.count({
        where: { channelId: { in: channels }, instanceId: coordinator.getInstanceId() },
      })
    ).resolves.toBe(20);
  });

  it("雙實例競爭同一新頻道：恰好一個成功", async () => {
    const results = await Promise.all([
      coordinator.tryAcquireChannel("coord-duel-new"),
      second.tryAcquireChannel("coord-duel-new"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? coordinator : second;
    await expect(lockRow("coord-duel-new")).resolves.toMatchObject({
      instanceId: winner.getInstanceId(),
    });
  });

  it("雙實例競爭同一過期鎖：恰好一個接管且 id 不變", async () => {
    await seedLock("coord-duel-expired", "dead-instance", 61_000);
    const seeded = await prisma.channelListenerLock.findUnique({
      where: { channelId: "coord-duel-expired" },
      select: { id: true },
    });
    const results = await Promise.all([
      coordinator.tryAcquireChannel("coord-duel-expired"),
      second.tryAcquireChannel("coord-duel-expired"),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? coordinator : second;
    const row = await prisma.channelListenerLock.findUnique({
      where: { channelId: "coord-duel-expired" },
      select: { id: true, instanceId: true },
    });
    expect(row?.id).toBe(seeded?.id);
    expect(row?.instanceId).toBe(winner.getInstanceId());
  });

  it("過期鎖被改成他實例新鮮持有（未 commit）：取鎖等鎖、commit 後回 false", async () => {
    await seedLock("coord-held-expired", "dead-instance", 61_000);
    const holderPid = (await pg.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`))[0]!.pid;
    const prismaPid = parseRawRows(
      "dist-coord-backend-pid",
      z.object({ pid: z.number() }),
      await prisma.$queryRaw`SELECT pg_backend_pid() AS pid`
    )[0]!.pid;
    if (holderPid === prismaPid) {
      // PGlite 單一底層連線：鎖互斥驗不到（CI postgres:17 會跑完整斷言）
      console.warn("監聽鎖持鎖測試：單一 backend（PGlite），跳過鎖斷言");
      return;
    }

    await pg.exec("BEGIN");
    let pending: Promise<boolean> | undefined;
    try {
      await pg.exec(
        `UPDATE channel_listener_locks
            SET "instanceId" = 'third-instance', "lastHeartbeat" = CURRENT_TIMESTAMP
          WHERE "channelId" = 'coord-held-expired'`
      );
      pending = coordinator.tryAcquireChannel("coord-held-expired");
      pending.catch(() => undefined);
      const deadline = Date.now() + 5000;
      for (;;) {
        const rows = await pg.query<{ one: number }>(
          `SELECT 1 AS one FROM pg_locks
            WHERE NOT granted AND pg_backend_pid() = ANY (pg_blocking_pids(pid))`
        );
        if (rows.length > 0) break;
        if (Date.now() > deadline) {
          throw new Error("取鎖未在 5 秒內進入等鎖狀態");
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await pg.exec("COMMIT");
      await expect(pending).resolves.toBe(false);
    } finally {
      await pg.exec("ROLLBACK").catch(() => undefined);
      await pending?.catch(() => undefined);
    }
    await expect(lockRow("coord-held-expired")).resolves.toMatchObject({
      instanceId: "third-instance",
    });
  });

  it("自己持有且心跳在未來：再取鎖不讓心跳倒退", async () => {
    // 被放棄的舊取鎖晚到時，GREATEST 擋住把較新的續約心跳改舊
    const future = new Date(Date.now() + 30_000);
    await prisma.channelListenerLock.create({
      data: {
        channelId: "coord-future",
        instanceId: coordinator.getInstanceId(),
        lastHeartbeat: future,
        acquiredAt: future,
      },
    });
    await expect(coordinator.tryAcquireChannel("coord-future")).resolves.toBe(true);
    const row = await lockRow("coord-future");
    expect(row?.lastHeartbeat.getTime()).toBe(future.getTime());
  });
});
