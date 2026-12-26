/**
 * ADP（rescore-2 #10）：pg.Pool 層路由，單一 PrismaClient 分兩池。
 *
 * adapter-pg 只用 pool 的 connect()（交易）、query()（一般查詢）與
 * end()（dispose），且以 `instanceof pg.Pool` 判定外部池；覆寫這
 * 三個方法依 ALS context（db-context）選主池或 job 池即可真分離，
 * 不需第二個 PrismaClient（slow-query logger 全域旗標、dev
 * singleton 都只有一份）。本體不持有連線：super 只吃主池 config
 * 讓 options 有值（adapter 取 pool.options 供 shadow DB），實際
 * 連線全在兩個子池，閒置子池不建連線、用才建。
 *
 * adapter 在本體掛的 'error' listener 收不到子池事件，子池 error
 * 由建立端（prisma.ts）各自掛 logger，避免 idle client 錯誤變
 * unhandled 'error' 讓 process 崩潰。
 */
import pg from "pg";

import { isBackgroundDbContext } from "./db-context";

export class RoutedPool extends pg.Pool {
  private readonly mainPool: pg.Pool;
  private readonly jobPool: pg.Pool;

  constructor(mainPool: pg.Pool, jobPool: pg.Pool) {
    super(mainPool.options);
    this.mainPool = mainPool;
    this.jobPool = jobPool;
  }

  private activePool(): pg.Pool {
    return isBackgroundDbContext() ? this.jobPool : this.mainPool;
  }

  override connect(): Promise<pg.PoolClient>;
  override connect(
    callback: (err: Error | undefined, client: pg.PoolClient | undefined, done: () => void) => void
  ): void;
  override connect(
    callback?: (err: Error | undefined, client: pg.PoolClient | undefined, done: () => void) => void
  ): Promise<pg.PoolClient> | void {
    if (callback) {
      this.activePool().connect(callback);
      return;
    }
    return this.activePool().connect();
  }

  override query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    queryConfig: pg.QueryConfig<unknown[]>
  ): Promise<pg.QueryResult<T>>;
  override query<T extends pg.QueryResultRow = pg.QueryResultRow>(
    queryTextOrConfig: string | pg.QueryConfig<unknown[]>,
    values?: unknown[]
  ): Promise<pg.QueryResult<T>>;
  override query(
    queryTextOrConfig: string | pg.QueryConfig<unknown[]>,
    values?: unknown[]
  ): Promise<pg.QueryResult<pg.QueryResultRow>> {
    return this.activePool().query(queryTextOrConfig, values);
  }

  override async end(): Promise<void> {
    await Promise.all([this.mainPool.end(), this.jobPool.end()]);
  }
}
