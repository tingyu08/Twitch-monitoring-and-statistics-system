// Prisma 7.x Configuration
import "dotenv/config";
import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    path: "prisma/migrations",
  },
  datasource: {
    // XX：用 || 不用 ??——DIRECT_DATABASE_URL 留空時沿用 DATABASE_URL，
    // 不要得到空網址讓 prisma migrate 失敗（清舊值時刪行或留空皆可）。
    url: process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || "",
  },
});
