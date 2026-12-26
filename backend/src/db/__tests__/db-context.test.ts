/**
 * AEJ：runWithBackgroundDb 必須在 ALS 範圍內 await，惰性
 * PrismaPromise（.then 才執行）才不會走錯連線池。
 */
import { isBackgroundDbContext, runWithBackgroundDb } from "../db-context";

describe("runWithBackgroundDb", () => {
  it("async fn 內看得到 background context", async () => {
    const seen = await runWithBackgroundDb(async () => isBackgroundDbContext());
    expect(seen).toBe(true);
    expect(isBackgroundDbContext()).toBe(false);
  });

  it("惰性 thenable 在 .then 執行時仍在 context 內", async () => {
    let seenAtExecution: boolean | undefined;
    const lazy = {
      then(onFulfilled: (value: string) => void) {
        seenAtExecution = isBackgroundDbContext();
        onFulfilled("done");
      },
    };
    const result = await runWithBackgroundDb(() => lazy as unknown as Promise<string>);
    expect(result).toBe("done");
    expect(seenAtExecution).toBe(true);
  });
});
