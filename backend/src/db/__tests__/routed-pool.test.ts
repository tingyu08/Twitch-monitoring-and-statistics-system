/**
 * RoutedPool 依 ALS context 路由主池/job 池。
 * 用不連線的真 pg.Pool（lazy）並 stub connect/query/end 驗證路由，
 * 不需要真 DB。
 */
import pg from "pg";

import { isBackgroundDbContext, runWithBackgroundDb } from "../db-context";
import { RoutedPool } from "../routed-pool";

function stubPool(label: string) {
  const pool = new pg.Pool({ connectionString: "postgresql://u:p@localhost:5432/db" });
  const calls: string[] = [];
  pool.connect = (async () => {
    calls.push(`${label}:connect`);
    return { label };
  }) as unknown as typeof pool.connect;
  pool.query = (async () => {
    calls.push(`${label}:query`);
    return { rows: [{ label }] };
  }) as unknown as typeof pool.query;
  pool.end = async () => {
    calls.push(`${label}:end`);
  };
  return { pool, calls };
}

describe("RoutedPool", () => {
  it("routes query/connect to main pool outside background context", async () => {
    const main = stubPool("main");
    const job = stubPool("job");
    const routed = new RoutedPool(main.pool, job.pool);

    expect(isBackgroundDbContext()).toBe(false);
    await routed.query("SELECT 1");
    await routed.connect();
    expect(main.calls).toEqual(["main:query", "main:connect"]);
    expect(job.calls).toEqual([]);
  });

  it("routes query/connect to job pool inside background context", async () => {
    const main = stubPool("main");
    const job = stubPool("job");
    const routed = new RoutedPool(main.pool, job.pool);

    await runWithBackgroundDb(async () => {
      expect(isBackgroundDbContext()).toBe(true);
      await routed.query("SELECT 1");
      await routed.connect();
      // context 穿過 await/timer（cron callback 內的 jitter 等待）
      await new Promise((resolve) => setTimeout(resolve, 1));
      await routed.query("SELECT 2");
    });
    expect(job.calls).toEqual(["job:query", "job:connect", "job:query"]);
    expect(main.calls).toEqual([]);
    expect(isBackgroundDbContext()).toBe(false);
  });

  it("end() ends both pools", async () => {
    const main = stubPool("main");
    const job = stubPool("job");
    const routed = new RoutedPool(main.pool, job.pool);

    await routed.end();
    expect(main.calls).toEqual(["main:end"]);
    expect(job.calls).toEqual(["job:end"]);
  });

  it("is a pg.Pool instance (adapter-pg external pool detection)", () => {
    const main = stubPool("main");
    const job = stubPool("job");
    expect(new RoutedPool(main.pool, job.pool)).toBeInstanceOf(pg.Pool);
  });
});
