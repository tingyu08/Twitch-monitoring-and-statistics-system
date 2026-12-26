/**
 * redis-client.ts 真 Redis 整合測試。
 *
 * 以前 redis-client.test.ts 全 mock ioredis，7 段 Lua（merge、tag add、
 * bump begin/end/無 phase、fill 版本比對、release lock）從未真的執行，
 * 語法錯也不會紅。本檔比照 pg 整合測試模式：TEST_REDIS_URL 未設就
 * describe.skip；有設就代表預期能連，連不上直接 fail 不 skip。
 * 接線（redis:7 service + TEST_REDIS_URL）由協調者加進 ci.yml，
 * 只設 TEST_REDIS_URL、不要在 job 層設 REDIS_URL，否則其他測試行為會變。
 *
 * 注意：initRedis 首次連線必 INCR 共用世代 key bmad:cache-gen，
 * 會讓共用環境的快取失效——只能指向拋棄式 Redis（CI service / 本機）。
 * 本檔 key/tag 名都帶唯一後綴隔離，afterAll 以 scan 清掉。
 *
 * 假陽性防線（與 Claude 辯論共識）：
 * - 回 void/null/[] 的函式會吞錯（熔斷打開也是同結果），反向斷言一律
 *   用自建 raw client 直接查 key；每支測試後斷言 lastFailureReason
 *   為 null（所有 eval 的 catch 都會設它且從不清除，第一個失敗後
 *   後面會連環紅，看第一個就好）。
 * - begin 標記擋 fill 必須用「目前版本」傳入（begin 同時 INCR 版本，
 *   用舊版本測，標記邏輯全壞也會因版本衝突而過）。
 * - 錯誤 token 解不了鎖要接著驗正確 token 能解且 key 真的消失。
 */

import { z } from "zod";

import Redis from "ioredis";

const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
const describeRedis = TEST_REDIS_URL ? describe : describe.skip;

const suffix = `wj${process.pid}_${Date.now().toString(36)}`;
const key = (name: string) => `${name}-${suffix}`;
const tag = (name: string) => `${name}-${suffix}`;

describeRedis("redis-client – real Redis Lua", () => {
  let rc: typeof import("../redis-client");
  let raw: Redis;
  let savedRedisUrl: string | undefined;

  beforeAll(async () => {
    // 先用自建 probe client 確認連得上（retryStrategy null 不無限重連）；
    // 若直接 initRedis 失敗，底層 client 會背景無限重連、jest 不結束，
    // 且 getRedisClient() 回 null 拿不到它 disconnect。
    raw = new Redis(TEST_REDIS_URL as string, {
      retryStrategy: () => null,
      maxRetriesPerRequest: 1,
      connectTimeout: 5000,
      lazyConnect: true,
    });
    raw.on("error", () => undefined);
    await raw.connect();
    await raw.ping();

    savedRedisUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = TEST_REDIS_URL;
    rc = await import("../redis-client");
    const ok = await rc.initRedis();
    if (!ok) {
      throw new Error("initRedis failed although probe ping succeeded");
    }
  }, 30000);

  afterEach(() => {
    expect(rc.getRedisCircuitBreakerStats().lastFailureReason).toBeNull();
  });

  afterAll(async () => {
    // 清掉本檔建的 key（各類 key 都含唯一後綴）
    let cursor = "0";
    do {
      const [next, keys] = await raw.scan(cursor, "MATCH", `*${suffix}*`, "COUNT", 200);
      cursor = next;
      if (keys.length > 0) await raw.del(...keys);
    } while (cursor !== "0");

    const client = rc.getRedisClient();
    if (client) {
      const ended = new Promise<void>((resolve) => client.once("end", () => resolve()));
      client.disconnect();
      await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 5000))]);
    }
    raw.disconnect();
    if (savedRedisUrl === undefined) {
      delete process.env.REDIS_URL;
    } else {
      process.env.REDIS_URL = savedRedisUrl;
    }
  }, 30000);

  it("merge follow-sync state: union, completed removal, addedAt, live flag", async () => {
    const stateKey = key("follow-sync");
    const a = key("viewer-a");
    const b = key("viewer-b");
    const c = key("viewer-c");

    const first = await rc.redisMergeFollowSyncState(
      stateKey,
      [
        { id: a, addedAt: 1000 },
        { id: b, addedAt: 2000 },
      ],
      [],
      true,
      0,
      3600
    );
    expect(first).not.toBeNull();
    expect([...(first?.pendingSummaryViewerIds ?? [])].sort()).toEqual([a, b].sort());
    expect(first?.pendingSummaryViewerAddedAt).toEqual({ [a]: 1000, [b]: 2000 });

    const rawState = await rc.redisGetJsonRaw(
      stateKey,
      z.looseObject({ liveStatusRefreshPending: z.boolean() })
    );
    expect(rawState?.liveStatusRefreshPending).toBe(true);

    // completedAt >= addedAt 才移除；b 的 completedAt 早於 addedAt 必須保留
    const second = await rc.redisMergeFollowSyncState(
      stateKey,
      [{ id: c, addedAt: 3000 }],
      [
        { id: a, completedAt: 1500 },
        { id: b, completedAt: 1500 },
      ],
      false,
      0,
      3600
    );
    expect([...(second?.pendingSummaryViewerIds ?? [])].sort()).toEqual([b, c].sort());
    expect(second?.pendingSummaryViewerAddedAt?.[b]).toBe(2000);

    // 清 live flag：clearedAt 用回傳的 updatedAt，不用本機時鐘
    const cleared = await rc.redisMergeFollowSyncState(
      stateKey,
      [],
      [b, c],
      false,
      second?.updatedAt ?? 0,
      3600
    );
    expect(cleared?.pendingSummaryViewerIds).toEqual([]);
    const rawAfter = await raw.get(`bmad:cache:raw:${stateKey}`);
    // cjson 空 table 會編成 {}，腳本手動組 JSON 保證空陣列為 []
    expect(rawAfter).toContain('"pendingSummaryViewerIds":[]');
    const rawStateAfter = await rc.redisGetJsonRaw(
      stateKey,
      z.looseObject({ liveStatusRefreshPending: z.boolean() })
    );
    expect(rawStateAfter?.liveStatusRefreshPending).toBe(false);
  });

  it("tag add/get/delete, legacy SET TTL backfill, shorter TTL does not shrink", async () => {
    const t = tag("tagadd");
    const k1 = key("tagged-1");
    const k2 = key("tagged-2");

    // 種無 TTL 的舊版 SET，TAG_ADD_SCRIPT 應補 EXPIRE
    await raw.sadd(`bmad:cache-tag:${t}`, "legacy-member");
    expect(await raw.ttl(`bmad:cache-tag:${t}`)).toBe(-1);

    await rc.redisTagAddKeys(t, [k1, k2], 3600);
    const members = await rc.redisTagGetKeys(t);
    expect(members).toContain(k1);
    expect(members).toContain(k2);
    expect(await raw.ttl(`bmad:cache-tag:${t}`)).toBeGreaterThan(0);

    // 較短 TTL 的後續寫入不可縮短 tag 索引壽命
    // SCAN 單次不保證掃完（COUNT 只是提示），迴圈掃到 cursor 為 0 為止
    const tagzKeys: string[] = [];
    let scanCursor = "0";
    do {
      const [nextCursor, batch] = await raw.scan(
        scanCursor,
        "MATCH",
        `bmad:cache-tagz:*${t}`,
        "COUNT",
        10
      );
      scanCursor = nextCursor;
      tagzKeys.push(...batch);
    } while (scanCursor !== "0");
    expect(tagzKeys).toHaveLength(1);
    const pttlBefore = await raw.pttl(tagzKeys[0]!);
    expect(pttlBefore).toBeGreaterThan(3500_000);
    await rc.redisTagAddKeys(t, [k1], 60);
    expect(await raw.pttl(tagzKeys[0]!)).toBeGreaterThan(3500_000);

    // 已過期成員在下次寫入時被 ZREMRANGEBYSCORE 清掉
    await raw.zadd(tagzKeys[0]!, Date.now() - 1000, "expired-member");
    await rc.redisTagAddKeys(t, [k2], 3600);
    expect(await raw.zscore(tagzKeys[0]!, "expired-member")).toBeNull();

    await rc.redisTagDelete(t, [k1]);
    const afterDelete = await rc.redisTagGetKeys(t);
    expect(afterDelete).not.toContain(k1);
    expect(afterDelete).toContain(k2);
  });

  it("bump tag version: increments, begin marker blocks, end releases", async () => {
    const t = tag("bump");

    await expect(rc.redisGetTagVersions([t])).resolves.toEqual([0]);
    await rc.redisBumpTagVersion(t);
    await expect(rc.redisGetTagVersions([t])).resolves.toEqual([1]);

    await rc.redisBumpTagVersion(t, "begin", "marker-1");
    await expect(rc.redisGetTagVersions([t])).resolves.toBeNull();

    // 錯誤 marker 的 end 不可解除別人的失效標記
    await rc.redisBumpTagVersion(t, "end", "marker-wrong");
    await expect(rc.redisGetTagVersions([t])).resolves.toBeNull();

    await rc.redisBumpTagVersion(t, "end", "marker-1");
    // begin/end 各 INCR 一次：1 -> 2 -> 3 -> 4
    await expect(rc.redisGetTagVersions([t])).resolves.toEqual([4]);
  });

  it("fill write: version conflict rejected, match written with tag index", async () => {
    const t = tag("fill");
    const fillKey = key("fill-value");

    await rc.redisBumpTagVersion(t); // version 0 -> 1

    const conflict = await rc.redisSetJsonForFill(fillKey, { v: "stale" }, 3600, [t], [0]);
    expect(conflict).toBe("conflict");
    await expect(rc.redisGetJsonWithTtl(fillKey, z.unknown())).resolves.toBeNull();

    // 種無 TTL 的舊版 SET，fill 腳本應補 EXPIRE
    await raw.sadd(`bmad:cache-tag:${t}`, "legacy-member");

    const written = await rc.redisSetJsonForFill(fillKey, { v: "fresh" }, 3600, [t], [1]);
    expect(written).toBe("written");
    const readBack = await rc.redisGetJsonWithTtl(fillKey, z.object({ v: z.string() }));
    expect(readBack?.value).toEqual({ v: "fresh" });
    expect(readBack?.ttlSeconds).toBeGreaterThan(0);
    expect(await rc.redisTagGetKeys(t)).toContain(fillKey);
    expect(await raw.ttl(`bmad:cache-tag:${t}`)).toBeGreaterThan(0);
  });

  it("fill write: begin marker blocks even with current version", async () => {
    const t = tag("fill-marker");
    const fillKey = key("fill-marker-value");

    await rc.redisBumpTagVersion(t, "begin", "marker-1");
    // begin 同時 INCR 版本；用 raw 讀目前版本傳入，確保擋下的是標記不是版本
    const currentVersion = Number(await raw.get(`bmad:cache-tag-ver:${t}`));
    expect(currentVersion).toBeGreaterThan(0);

    const blocked = await rc.redisSetJsonForFill(
      fillKey,
      { v: "blocked" },
      3600,
      [t],
      [currentVersion]
    );
    expect(blocked).toBe("conflict");
    await expect(rc.redisGetJsonWithTtl(fillKey, z.unknown())).resolves.toBeNull();

    await rc.redisBumpTagVersion(t, "end", "marker-1");
    const afterVersion = Number(await raw.get(`bmad:cache-tag-ver:${t}`));
    const written = await rc.redisSetJsonForFill(
      fillKey,
      { v: "after" },
      3600,
      [t],
      [afterVersion]
    );
    expect(written).toBe("written");
  });

  it("lock: held for others, wrong token cannot release, right token releases", async () => {
    const lockName = key("lock");

    const first = await rc.redisAcquireLock(lockName, "token-1", 5000);
    expect(first.state).toBe("acquired");
    expect(first.lockKey).not.toBeNull();
    const lockKey = first.lockKey as string;
    expect(await raw.get(lockKey)).toBe("token-1");

    const second = await rc.redisAcquireLock(lockName, "token-2", 5000);
    expect(second.state).toBe("held");

    await rc.redisReleaseLock(lockKey, "token-wrong");
    expect(await raw.get(lockKey)).toBe("token-1");

    await rc.redisReleaseLock(lockKey, "token-1");
    expect(await raw.get(lockKey)).toBeNull();

    const third = await rc.redisAcquireLock(lockName, "token-2", 5000);
    expect(third.state).toBe("acquired");
    await rc.redisReleaseLock(third.lockKey as string, "token-2");
    expect(await raw.get(lockKey)).toBeNull();
  });
});
