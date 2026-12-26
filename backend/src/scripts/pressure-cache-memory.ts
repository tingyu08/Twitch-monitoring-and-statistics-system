import { CacheManager } from "../utils/cache-manager";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function runCacheStampedePressure(): Promise<{
  passed: boolean;
  factoryRuns: number;
  requestCount: number;
}> {
  const cache = new CacheManager(10);
  let factoryRuns = 0;
  const requestCount = 300;

  const values = await Promise.all(
    Array.from({ length: requestCount }, () =>
      cache.getOrSetWithTags(
        "pressure:cache:single-key",
        async () => {
          factoryRuns += 1;
          await sleep(20);
          return { value: "ok" };
        },
        120,
        ["pressure-test"],
        { localOnly: true }
      )
    )
  );

  const allConsistent = values.every((item) => item.value === "ok");
  const passed = allConsistent && factoryRuns <= 2;

  return {
    passed,
    factoryRuns,
    requestCount,
  };
}

async function main(): Promise<void> {
  console.log("\n[Pressure] cache stampede test");
  const cacheResult = await runCacheStampedePressure();
  console.log(
    `- requests=${cacheResult.requestCount}, factoryRuns=${cacheResult.factoryRuns}, passed=${cacheResult.passed}`
  );

  if (!cacheResult.passed) {
    process.exitCode = 1;
    return;
  }

  console.log("\nPressure checks passed.\n");
}

void main();
