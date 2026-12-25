import type { RedisOptions } from "ioredis";
import { readEnv } from "../config/env-schema";
import {
  BullMQQueueAdapter,
  createQueueAdapter,
  MemoryQueueAdapter,
  percentile,
  type QueueAdapter,
  type QueueAdapterConfig,
  type QueueAttemptInfo,
} from "./queue-adapter";

export interface DataExportJobData {
  exportJobId: string;
}

/**
 * 佇列會自動重試，processor 需要知道這次是否為最後一次
 * 嘗試——只有最後一次失敗才該把匯出標成 failed。
 */
export type DataExportAttemptInfo = QueueAttemptInfo;

const config: QueueAdapterConfig<DataExportJobData> = {
  queueName: "data-export",
  logName: "DataExportQueue",
  concurrency: 1,
  attempts: 3,
  retryDelayMs: 10000,
  removeOnComplete: 50,
  removeOnFail: 100,
  memoryMaxQueueSize: 100,
  maxQueuedJobs: readEnv("EXPORT_QUEUE_MAX_WAITING"),
  buildJobId: (data) => `export-${data.exportJobId}-${Date.now()}`,
};

export const dataExportQueue: QueueAdapter<DataExportJobData> = createQueueAdapter(config);

class MemoryDataExportQueueAdapter extends MemoryQueueAdapter<DataExportJobData> {
  constructor() {
    super(config);
  }
}

class BullMQDataExportQueueAdapter extends BullMQQueueAdapter<DataExportJobData> {
  constructor(connection: RedisOptions) {
    super(config, connection);
  }
}

export const __dataExportQueueTestables = {
  percentile,
  MemoryDataExportQueueAdapter,
  BullMQDataExportQueueAdapter,
};
