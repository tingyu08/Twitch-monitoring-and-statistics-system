/**
 * ADP（rescore-2 #10）：背景 job 與互動/API 的連線池分離 context。
 *
 * 單一 PrismaClient、池層路由（見 routed-pool.ts）：批次 job 的
 * run/execute 本體包 runWithBackgroundDb，context 內的查詢走 job 池
 * （DB_JOB_POOL_MAX、較長 statement_timeout），其餘（API、EventSub、
 * 即時 job）走主池。獨立模組而非 db/prisma 匯出：job 測試的 mock
 * factory 只回傳 { prisma }，從 prisma 匯出會在測試裡變 undefined。
 *
 * 已知殘餘：佇列 worker（BullMQ、follow-sync maintenance loop）與
 * API 觸發的 fire-and-forget 工作不在 context 內、走主池；摘要刷新
 * timer 在 flush 入口明確包 context（見 summary-refresh-queue）。
 * Prisma findUnique 同 tick batch 合併可能偶爾走錯池，無害（兩池
 * 同 DB、同權限，差別只有連線數與 statement_timeout）。
 */
import { AsyncLocalStorage } from "node:async_hooks";

const backgroundDbContext = new AsyncLocalStorage<true>();

export function runWithBackgroundDb<T>(fn: () => Promise<T>): Promise<T> {
  // AEJ：PrismaPromise 惰性執行（.then 才跑），fn 直接回傳未 await 的
  // PrismaPromise 時查詢會在 context 外開始、走錯池（prisma.ts job 池
  // 預熱即此形狀）。在 ALS 範圍內 await 才保證 context 還在。
  return backgroundDbContext.run(true, async () => await fn());
}

export function isBackgroundDbContext(): boolean {
  return backgroundDbContext.getStore() === true;
}
