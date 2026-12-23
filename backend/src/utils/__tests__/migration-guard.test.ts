import fs from "fs";
import os from "os";
import path from "path";
import {
  computePendingMigrations,
  getPendingMigrations,
  listLocalMigrations,
} from "../migration-guard";

describe("migration-guard (QA)", () => {
  const originalEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it("computePendingMigrations returns unapplied sorted", () => {
    expect(computePendingMigrations(["b", "a", "c"], ["a"])).toEqual(["b", "c"]);
    expect(computePendingMigrations(["a"], ["a", "x"])).toEqual([]);
  });

  it("listLocalMigrations lists directories only", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-"));
    fs.mkdirSync(path.join(dir, "20260101_a"));
    fs.writeFileSync(path.join(dir, "migration_lock.toml"), "");
    expect(listLocalMigrations(dir)).toEqual(["20260101_a"]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("non-production skips the check", async () => {
    process.env.NODE_ENV = "test";
    const client = { $queryRaw: jest.fn() };
    await expect(getPendingMigrations(client as never)).resolves.toEqual([]);
    expect(client.$queryRaw).not.toHaveBeenCalled();
  });

  it("production reports pending migrations", async () => {
    process.env.NODE_ENV = "production";
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-"));
    fs.mkdirSync(path.join(dir, "20260101_a"));
    fs.mkdirSync(path.join(dir, "20260102_b"));
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([{ migration_name: "20260101_a" }]),
    };
    await expect(getPendingMigrations(client as never, dir)).resolves.toEqual([
      "20260102_b",
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
