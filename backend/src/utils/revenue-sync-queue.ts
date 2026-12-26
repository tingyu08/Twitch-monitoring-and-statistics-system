import type { RedisOptions } from "ioredis";
import { readEnv } from "../config/env-schema";
import type { RevenueSyncJobData } from "./memory-queue";
import {
  BullMQQueueAdapter,
  createQueueAdapter,
  MemoryQueueAdapter,
  percentile,
  type QueueAdapter,
  type QueueAdapterConfig,
} from "./queue-adapter";

const config: QueueAdapterConfig<RevenueSyncJobData> = {
  queueName: "revenue-sync",
  logName: "RevenueQueue",
  concurrency: 2,
  // AES（rescore-2 #68）：每日快照重試涵蓋約 17 小時（attempts 12 /
  // 30s 指數退避，總退避 30*(2^11-1)s），00:20 UTC 入列者當天
  // 17:25 UTC 前仍在重試補當天快照，隔天補不回來；重試存 Redis，
  // 重啟不遺失。記憶體佇列 maxRetries 由 adapter 換算 attempts-1。
  attempts: 12,
  retryDelayMs: 30000,
  removeOnComplete: { count: 50, age: 86400 },
  removeOnFail: { count: 100, age: 86400 },
  // 記憶體佇列只是 Redis 不可用時的 fallback，上限放寬到與 BullMQ 路徑同級，
  // 否則第 51 位之後的實況主每天被跳過。
  memoryMaxQueueSize: readEnv("REVENUE_MEMORY_QUEUE_MAX_SIZE"),
  maxQueuedJobs: readEnv("REVENUE_QUEUE_MAX_WAITING"),
  // 同一實況主同一小時只入列一次（jobId 去重）
  buildJobId: (data) => `revenue:${data.streamerId}:${new Date().toISOString().slice(0, 13)}`,
  dedupeByJobId: true,
  convertNonRetryable: true,
};

export const revenueSyncQueue: QueueAdapter<RevenueSyncJobData> = createQueueAdapter(config);

class MemoryRevenueSyncQueueAdapter extends MemoryQueueAdapter<RevenueSyncJobData> {
  constructor() {
    super(config);
  }
}

class BullMQRevenueSyncQueueAdapter extends BullMQQueueAdapter<RevenueSyncJobData> {
  constructor(connection: RedisOptions) {
    super(config, connection);
  }
}

export const __revenueSyncQueueTestables = {
  percentile,
  MemoryRevenueSyncQueueAdapter,
  BullMQRevenueSyncQueueAdapter,
};

export type { RevenueSyncJobData };
