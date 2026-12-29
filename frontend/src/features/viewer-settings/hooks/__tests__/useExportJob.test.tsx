/**
 * useExportJob 自 settings page 拆出後的
 * 輪詢單元測試，鎖住拆分前行為（既有頁面測試未覆蓋的分支）：
 * 30 次仍 processing、expired、429 無 retryAfterMs 不計連續失敗。
 */
import { StrictMode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useExportJob } from "../useExportJob";
import { createExportJob, getExportJobStatus } from "@/lib/api/privacy";
import { fetchWithRefresh } from "@/lib/api/httpClient";
import type { SettingsMessage } from "../../types";

jest.mock("@/lib/api/privacy", () => ({
  createExportJob: jest.fn(),
  getExportJobStatus: jest.fn(),
}));
jest.mock("@/lib/api/httpClient", () => ({
  fetchWithRefresh: jest.fn(),
}));

const PROCESSING = { type: "success", text: "settings.dataManagement.exportProcessing" };
const COMPLETED = { type: "success", text: "settings.dataManagement.exportCompleted" };
// POST 直接回 completed 是沿用既有匯出檔，文案與輪詢到完成的新檔不同
const REUSED = { type: "success", text: "settings.dataManagement.exportReused" };
const FAILED = { type: "error", text: "settings.dataManagement.exportFailed" };
const STILL = { type: "error", text: "settings.dataManagement.exportStillProcessing" };
const DOWNLOAD_FAILED = { type: "error", text: "settings.dataManagement.exportDownloadFailed" };
const EXPORT_UNAVAILABLE = { type: "error", text: "settings.dataManagement.exportUnavailable" };
const DOWNLOADING = { type: "success", text: "settings.dataManagement.downloading" };
const DOWNLOAD_COMPLETED = {
  type: "success",
  text: "settings.dataManagement.exportDownloadCompleted",
};

function setup({ strict = false }: { strict?: boolean } = {}) {
  const messages: Array<SettingsMessage | null> = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => {
    const tree = <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    return strict ? <StrictMode>{tree}</StrictMode> : tree;
  };
  // setMessage 型別放寬為 Dispatch<SetStateAction<...>>，harness 忠實模擬
  // React setState：函式以目前值求值，結果與目前值 Object.is 相同則不記錄
  // （React bail out），其餘斷言不變。
  let current: SettingsMessage | null = null;
  const hook = renderHook(
    () =>
      useExportJob((m) => {
        const next = typeof m === "function" ? m(current) : m;
        if (!Object.is(next, current)) messages.push(next);
        current = next;
      }),
    { wrapper }
  );
  return { ...hook, messages };
}

describe("useExportJob (VX)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    (createExportJob as jest.Mock).mockResolvedValue({ jobId: "job-1", status: "processing" });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("reports still-processing after 30 polls and keeps the jobId", async () => {
    (getExportJobStatus as jest.Mock).mockResolvedValue({
      job: { status: "processing", downloadReady: false },
    });
    const { result, messages } = setup();

    let done: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000 * 30);
    });
    await act(async () => {
      await done;
    });

    expect(getExportJobStatus).toHaveBeenCalledTimes(30);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: false,
    });
    expect(messages).toEqual([PROCESSING, STILL]);
  });

  it("reports unavailable when the job expires (ACP)", async () => {
    (getExportJobStatus as jest.Mock).mockResolvedValue({
      job: { status: "expired", downloadReady: false },
    });
    const { result, messages } = setup();

    let done: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    await act(async () => {
      await done;
    });

    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: false,
    });
    expect(messages).toEqual([PROCESSING, EXPORT_UNAVAILABLE]);
  });

  it("does not count 429 without retryAfterMs toward consecutive failures", async () => {
    (getExportJobStatus as jest.Mock)
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValueOnce({ status: 429 })
      .mockResolvedValue({ job: { status: "completed", downloadReady: true } });
    const { result, messages } = setup();

    let done: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000 * 7);
    });
    await act(async () => {
      await done;
    });

    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([PROCESSING, COMPLETED]);
  });
});

// 拆分前特徵測試，鎖輪詢 outcome 化前後的精確訊息序列與時序。
describe("useExportJob characterization (ABC)", () => {
  const poll = () => getExportJobStatus as jest.Mock;
  const create = () => createExportJob as jest.Mock;
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const start = (result: { current: ReturnType<typeof useExportJob> }) => {
    let done!: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    return done;
  };
  const finish = (done: Promise<void>) =>
    act(async () => {
      await done;
    });
  const job = (status: string, downloadReady = false) => ({ job: { status, downloadReady } });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    create().mockResolvedValue({ jobId: "job-1", status: "processing" });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("completes immediately without polling and clears the message at 3000ms", async () => {
    create().mockResolvedValue({ jobId: "job-1", status: "completed" });
    const { result, messages } = setup();

    await finish(start(result));

    expect(poll()).not.toHaveBeenCalled();
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED]);
    await advance(2999);
    expect(messages).toEqual([REUSED]);
    await advance(1);
    expect(messages).toEqual([REUSED, null]);
  });

  // 有效期內再匯出拿到的是舊檔：狀態須帶到期時刻供畫面標示，
  // 輪詢到完成的新檔不得帶，否則新檔會被標成舊檔。
  it("marks a reused export with its expiry and drops the mark for a fresh one", async () => {
    const expiresAt = "2026-12-30T06:03:00.000Z";
    create().mockResolvedValueOnce({ jobId: "job-old", status: "completed", expiresAt });
    const { result, messages } = setup();

    await finish(start(result));
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-old",
      downloadReady: true,
      reusedUntil: expiresAt,
    });
    expect(messages).toEqual([REUSED]);

    create().mockResolvedValueOnce({ jobId: "job-new", status: "processing", expiresAt });
    poll().mockResolvedValue(job("completed", true));
    const done = start(result);
    await advance(2000);
    await finish(done);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-new",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED, PROCESSING, COMPLETED]);
  });

  it.each([
    ["downloadReady while still processing", job("processing", true), true, COMPLETED],
    ["completed status without downloadReady", job("completed", false), true, COMPLETED],
    ["failed status", job("failed"), false, FAILED],
  ])("ends polling on %s", async (_name, response, downloadReady, message) => {
    poll().mockResolvedValue(response);
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(1);
    expect(poll()).toHaveBeenCalledWith("job-1");
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady,
    });
    expect(messages).toEqual([PROCESSING, message]);
  });

  it("keeps the processing state and message past 3s while polling", async () => {
    poll().mockResolvedValueOnce(job("processing")).mockResolvedValue(job("completed", true));
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000);
    expect(result.current.exportStatus).toEqual({
      isExporting: true,
      jobId: "job-1",
      downloadReady: false,
    });
    await advance(1500);
    expect(messages).toEqual([PROCESSING]);
    await advance(500);
    await finish(done);
    expect(messages).toEqual([PROCESSING, COMPLETED]);
  });

  it("fails after 5 consecutive poll errors (incl. a null rejection) and stops", async () => {
    poll()
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce(null)
      .mockRejectedValueOnce({ status: 503 })
      .mockRejectedValueOnce(new Error("timeout"));
    const { result, messages } = setup();

    const done = start(result);
    await advance(8000);
    expect(messages).toEqual([PROCESSING]);
    poll().mockRejectedValue({ status: 500 });
    await advance(2000);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(5);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: false,
    });
    expect(messages).toEqual([PROCESSING, FAILED]);
    await advance(20000);
    expect(poll()).toHaveBeenCalledTimes(5);
  });

  it("resets the consecutive failure count after a successful poll", async () => {
    poll()
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockResolvedValueOnce(job("processing"))
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockResolvedValue(job("completed", true));
    const { result, messages } = setup();

    const done = start(result);
    await advance(20000);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(10);
    expect(messages).toEqual([PROCESSING, COMPLETED]);
  });

  it("applies a 429 retryAfterMs delay to the next poll only", async () => {
    poll()
      .mockRejectedValueOnce({ status: 429, retryAfterMs: 10000 })
      .mockResolvedValueOnce(job("processing"))
      .mockResolvedValue(job("completed", true));
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000);
    expect(poll()).toHaveBeenCalledTimes(1);
    await advance(9999);
    expect(poll()).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(poll()).toHaveBeenCalledTimes(2);
    await advance(1999);
    expect(poll()).toHaveBeenCalledTimes(2);
    await advance(1);
    await finish(done);
    expect(poll()).toHaveBeenCalledTimes(3);
    expect(messages).toEqual([PROCESSING, COMPLETED]);
  });

  it("429 neither resets nor increments the consecutive failure count", async () => {
    poll()
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 429 })
      .mockRejectedValue({ status: 500 });
    const { result, messages } = setup();

    const done = start(result);
    await advance(10000);
    expect(poll()).toHaveBeenCalledTimes(5);
    expect(messages).toEqual([PROCESSING]);
    await advance(2000);
    await finish(done);
    expect(poll()).toHaveBeenCalledTimes(6);
    expect(messages).toEqual([PROCESSING, FAILED]);
  });

  it.each([
    ["below the poll interval", 1999, 2000],
    ["a numeric string", "10000", 2000],
    ["just below the cap", 59999, 59999],
    ["above the cap", 120000, 60000],
  ])("429 retryAfterMs %s delays the next poll by %ims", async (_n, retryAfterMs, delay) => {
    poll()
      .mockRejectedValueOnce({ status: 429, retryAfterMs })
      .mockResolvedValue(job("completed", true));
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000);
    await advance(delay - 1);
    expect(poll()).toHaveBeenCalledTimes(1);
    await advance(1);
    await finish(done);
    expect(poll()).toHaveBeenCalledTimes(2);
    expect(messages).toEqual([PROCESSING, COMPLETED]);
  });

  it("reports still-processing when the last poll errors", async () => {
    let calls = 0;
    poll().mockImplementation(() =>
      ++calls < 30 ? Promise.resolve(job("processing")) : Promise.reject({ status: 500 })
    );
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000 * 30);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(30);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: false,
    });
    expect(messages).toEqual([PROCESSING, STILL]);
  });

  it("reports still-processing immediately when the last poll is rate limited", async () => {
    let calls = 0;
    poll().mockImplementation(() =>
      ++calls < 30
        ? Promise.resolve(job("processing"))
        : Promise.reject({ status: 429, retryAfterMs: 60000 })
    );
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000 * 30);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(30);
    expect(messages).toEqual([PROCESSING, STILL]);
  });

  it("failed wins over still-processing when the 5th failure lands on the last poll", async () => {
    let calls = 0;
    poll().mockImplementation(() =>
      ++calls <= 25 ? Promise.resolve(job("processing")) : Promise.reject({ status: 500 })
    );
    const { result, messages } = setup();

    const done = start(result);
    await advance(2000 * 30);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(30);
    expect(messages).toEqual([PROCESSING, FAILED]);
  });

  it("clears status without a jobId when creating the job fails", async () => {
    create().mockRejectedValue(new Error("boom"));
    const { result, messages } = setup();

    await finish(start(result));

    expect(poll()).not.toHaveBeenCalled();
    expect(result.current.exportStatus).toEqual({ isExporting: false });
    expect(messages).toEqual([FAILED]);
    await advance(3000);
    expect(messages).toEqual([FAILED, null]);
  });

  it("stops before the first poll when unmounted during the sleep", async () => {
    poll().mockResolvedValue(job("completed", true));
    const { result, messages, unmount } = setup();

    const done = start(result);
    await advance(1000);
    unmount();
    await advance(20000);
    await finish(done);

    expect(poll()).not.toHaveBeenCalled();
    expect(messages).toEqual([PROCESSING]);
  });

  it("ignores a completed poll that resolves after unmount", async () => {
    let resolvePoll!: (value: unknown) => void;
    poll().mockImplementation(() => new Promise((resolve) => (resolvePoll = resolve)));
    const { result, messages, unmount } = setup();

    const done = start(result);
    await advance(2000);
    expect(poll()).toHaveBeenCalledTimes(1);
    unmount();
    resolvePoll(job("completed", true));
    await finish(done);
    await advance(10000);

    expect(poll()).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([PROCESSING]);
  });

  it("ignores the 5th failure when it rejects after unmount", async () => {
    let rejectPoll!: (reason: unknown) => void;
    poll()
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockImplementation(() => new Promise((_resolve, reject) => (rejectPoll = reject)));
    const { result, messages, unmount } = setup();

    const done = start(result);
    await advance(10000);
    expect(poll()).toHaveBeenCalledTimes(5);
    unmount();
    rejectPoll({ status: 500 });
    await finish(done);
    await advance(10000);

    expect(messages).toEqual([PROCESSING]);
  });

  it("stays silent when job creation rejects after unmount", async () => {
    let rejectCreate!: (reason: unknown) => void;
    create().mockImplementation(() => new Promise((_resolve, reject) => (rejectCreate = reject)));
    const { result, messages, unmount } = setup();

    const done = start(result);
    await advance(0);
    unmount();
    rejectCreate(new Error("boom"));
    await finish(done);
    await advance(10000);

    expect(messages).toEqual([]);
  });

  it("never polls when job creation resolves processing after unmount", async () => {
    let resolveCreate!: (value: unknown) => void;
    create().mockImplementation(() => new Promise((resolve) => (resolveCreate = resolve)));
    poll().mockResolvedValue(job("completed", true));
    const { result, messages, unmount } = setup();

    const done = start(result);
    await advance(0);
    unmount();
    resolveCreate({ jobId: "job-1", status: "processing" });
    await advance(20000);
    await finish(done);

    expect(poll()).not.toHaveBeenCalled();
    expect(messages).toEqual([]);
  });

  it("schedules no message clear when creation resolves completed after unmount", async () => {
    let resolveCreate!: (value: unknown) => void;
    create().mockImplementation(() => new Promise((resolve) => (resolveCreate = resolve)));
    const { result, messages, unmount } = setup();

    const done = start(result);
    await advance(0);
    unmount();
    resolveCreate({ jobId: "job-1", status: "completed" });
    await finish(done);
    await advance(10000);

    expect(messages).toEqual([]);
  });

  it("polls to completion under StrictMode remounting", async () => {
    poll().mockResolvedValueOnce(job("processing")).mockResolvedValue(job("completed", true));
    const { result, messages } = setup({ strict: true });

    const done = start(result);
    await advance(4000);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(2);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([PROCESSING, COMPLETED]);
  });
});

// 3 秒清訊息計時器取消、建立中卸載守衛、handleDownload 狀態碼。
describe("useExportJob message timer / unmount / download (ABI)", () => {
  const poll = () => getExportJobStatus as jest.Mock;
  const create = () => createExportJob as jest.Mock;
  const download = () => fetchWithRefresh as jest.Mock;
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const start = (result: { current: ReturnType<typeof useExportJob> }) => {
    let done!: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    return done;
  };
  const finish = (done: Promise<void>) =>
    act(async () => {
      await done;
    });
  const job = (status: string, downloadReady = false) => ({ job: { status, downloadReady } });
  const completedExport = async (result: { current: ReturnType<typeof useExportJob> }) => {
    create().mockResolvedValue({ jobId: "job-1", status: "completed" });
    await finish(start(result));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    create().mockResolvedValue({ jobId: "job-1", status: "processing" });
    download().mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("keeps the processing message when retrying 500ms after a failure", async () => {
    create().mockRejectedValueOnce(new Error("boom"));
    poll().mockResolvedValueOnce(job("processing")).mockResolvedValue(job("completed", true));
    const { result, messages } = setup();

    await finish(start(result));
    expect(messages).toEqual([FAILED]);
    await advance(500);
    const done = start(result);
    await advance(0);
    expect(messages).toEqual([FAILED, PROCESSING]);
    await advance(2500); // 舊失敗訊息的 3 秒清除點
    expect(messages).toEqual([FAILED, PROCESSING]);
    await advance(2000);
    await finish(done);
    expect(messages).toEqual([FAILED, PROCESSING, COMPLETED]);
  });

  it("still clears the failure message while a retry POST is pending", async () => {
    let resolveCreate!: (value: unknown) => void;
    create()
      .mockRejectedValueOnce(new Error("boom"))
      .mockImplementation(() => new Promise((resolve) => (resolveCreate = resolve)));
    const { result, messages } = setup();

    await finish(start(result));
    await advance(1000);
    const done = start(result);
    await advance(2000);
    expect(messages).toEqual([FAILED, null]);
    resolveCreate({ jobId: "job-1", status: "completed" });
    await finish(done);
    expect(messages).toEqual([FAILED, null, REUSED]);
  });

  it("gives a second failure its own full 3 seconds", async () => {
    create().mockRejectedValue(new Error("boom"));
    const { result, messages } = setup();

    await finish(start(result));
    await advance(1000);
    await finish(start(result));
    expect(messages).toEqual([FAILED, FAILED]);
    await advance(2000);
    expect(messages).toEqual([FAILED, FAILED]);
    await advance(999);
    expect(messages).toEqual([FAILED, FAILED]);
    await advance(1);
    expect(messages).toEqual([FAILED, FAILED, null]);
    await advance(5000);
    expect(messages).toEqual([FAILED, FAILED, null]);
  });

  it("stays silent when a download rejects after unmount", async () => {
    let rejectDownload!: (reason: unknown) => void;
    download().mockImplementation(
      () => new Promise((_resolve, reject) => (rejectDownload = reject))
    );
    const { result, messages, unmount } = setup();

    await completedExport(result);
    let done!: Promise<void>;
    act(() => {
      done = result.current.handleDownload();
    });
    expect(messages).toEqual([REUSED, DOWNLOADING]);
    unmount();
    rejectDownload(new Error("boom"));
    await finish(done);
    await advance(10000);
    expect(messages).toEqual([REUSED, DOWNLOADING]);
  });

  it("completed-message timer does not re-clear after a download starts", async () => {
    download().mockImplementation(() => new Promise(() => {}));
    const { result, messages } = setup();

    await completedExport(result);
    await advance(1000);
    act(() => {
      void result.current.handleDownload();
    });
    expect(messages).toEqual([REUSED, DOWNLOADING]);
    await advance(10000);
    expect(messages).toEqual([REUSED, DOWNLOADING]);
  });

  it.each([
    [404, { isExporting: false }, EXPORT_UNAVAILABLE],
    [410, { isExporting: false }, EXPORT_UNAVAILABLE],
    [500, { isExporting: false, jobId: "job-1", downloadReady: true }, DOWNLOAD_FAILED],
  ])(
    "download %i shows its own message and sets status",
    async (status, expectedStatus, failure) => {
      const blob = jest.fn();
      download().mockResolvedValue({ ok: false, status, blob });
      const { result, messages } = setup();

      await completedExport(result);
      await advance(1000);
      await act(async () => {
        await result.current.handleDownload();
      });

      expect(download()).toHaveBeenCalledWith("/api/viewer/privacy/export/job-1/download", {
        credentials: "include",
        signal: expect.any(AbortSignal),
      });
      expect(blob).not.toHaveBeenCalled();
      expect(result.current.exportStatus).toEqual(expectedStatus);
      expect(messages).toEqual([REUSED, DOWNLOADING, failure]);
      await advance(1999);
      expect(messages).toEqual([REUSED, DOWNLOADING, failure]);
      await advance(1); // 舊完成訊息的清除點：身分不符不清
      expect(messages).toEqual([REUSED, DOWNLOADING, failure]);
      await advance(999);
      expect(messages).toEqual([REUSED, DOWNLOADING, failure]);
      await advance(1); // 下載失敗訊息自己的 3 秒
      expect(messages).toEqual([REUSED, DOWNLOADING, failure, null]);
      await advance(5000);
      expect(messages).toEqual([REUSED, DOWNLOADING, failure, null]);
    }
  );
});

// 下載文案分流與連點防重入、晚回不覆寫新匯出。
describe("useExportJob download copy / re-entry (ABM)", () => {
  const create = () => createExportJob as jest.Mock;
  const download = () => fetchWithRefresh as jest.Mock;
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const finish = (done: Promise<void>) =>
    act(async () => {
      await done;
    });
  const completedExport = async (result: { current: ReturnType<typeof useExportJob> }) => {
    create().mockResolvedValue({ jobId: "job-1", status: "completed" });
    let done!: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    await finish(done);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    download().mockReset();
    window.URL.createObjectURL = jest.fn(() => "blob:mock");
    window.URL.revokeObjectURL = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("shows download-failed copy on a network error and keeps the job", async () => {
    download().mockRejectedValue(new Error("network down"));
    const { result, messages } = setup();
    await completedExport(result);

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED, DOWNLOADING, DOWNLOAD_FAILED]);
  });

  it("shows download-failed copy when reading the blob fails and keeps the job", async () => {
    download().mockResolvedValue({
      ok: true,
      blob: async () => {
        throw new Error("blob failed");
      },
    });
    const { result, messages } = setup();
    await completedExport(result);

    await act(async () => {
      await result.current.handleDownload();
    });

    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED, DOWNLOADING, DOWNLOAD_FAILED]);
    expect(result.current.isDownloading).toBe(false);
  });

  it("ignores repeated download clicks while one is in flight", async () => {
    let resolveDownload!: (value: unknown) => void;
    download().mockImplementation(() => new Promise((resolve) => (resolveDownload = resolve)));
    const { result, messages } = setup();
    await completedExport(result);

    let first!: Promise<void>;
    act(() => {
      first = result.current.handleDownload();
      void result.current.handleDownload();
      void result.current.handleDownload();
    });
    expect(download()).toHaveBeenCalledTimes(1);
    expect(result.current.isDownloading).toBe(true);
    // 開始訊息只送一次（setMessage 在防重入檢查之後）
    expect(messages).toEqual([REUSED, DOWNLOADING]);

    resolveDownload({ ok: true, blob: async () => new Blob(["x"]) });
    await finish(first);
    expect(result.current.isDownloading).toBe(false);

    download().mockResolvedValue({ ok: true, blob: async () => new Blob(["x"]) });
    await act(async () => {
      await result.current.handleDownload();
    });
    expect(download()).toHaveBeenCalledTimes(2);
  });

  it("late 404 from a superseded download does not clear the new export", async () => {
    let resolveDownload!: (value: unknown) => void;
    download().mockImplementation(() => new Promise((resolve) => (resolveDownload = resolve)));
    const { result, messages } = setup();
    await completedExport(result);

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleDownload();
    });
    expect(messages).toEqual([REUSED, DOWNLOADING]);

    create().mockResolvedValue({ jobId: "job-2", status: "completed" });
    let exported!: Promise<void>;
    act(() => {
      exported = result.current.handleExport();
    });
    await finish(exported);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-2",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED, DOWNLOADING, REUSED]);

    resolveDownload({ ok: false, status: 404, blob: jest.fn() });
    await finish(pending);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-2",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED, DOWNLOADING, REUSED]);
    expect(result.current.isDownloading).toBe(false);
    await advance(3000);
    expect(messages).toEqual([REUSED, DOWNLOADING, REUSED, null]);
  });

  // 下載開始/成功訊息播報（原成功不送訊息、開始只清不播）。
  it("announces download start and completion, clearing after 3 seconds", async () => {
    download().mockResolvedValue({ ok: true, blob: async () => new Blob(["x"]) });
    const { result, messages } = setup();
    await completedExport(result);

    await act(async () => {
      await result.current.handleDownload();
    });
    expect(messages).toEqual([REUSED, DOWNLOADING, DOWNLOAD_COMPLETED]);
    await advance(2999);
    expect(messages).toEqual([REUSED, DOWNLOADING, DOWNLOAD_COMPLETED]);
    await advance(1);
    expect(messages).toEqual([REUSED, DOWNLOADING, DOWNLOAD_COMPLETED, null]);
  });

  it("stays silent when a download succeeds after unmount, but still saves the file", async () => {
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    let resolveDownload!: (value: unknown) => void;
    download().mockImplementation(() => new Promise((resolve) => (resolveDownload = resolve)));
    const { result, messages, unmount } = setup();
    await completedExport(result);

    let done!: Promise<void>;
    act(() => {
      done = result.current.handleDownload();
    });
    expect(messages).toEqual([REUSED, DOWNLOADING]);
    unmount();
    resolveDownload({ ok: true, blob: async () => new Blob(["x"]) });
    await finish(done);
    // 守衛只包訊息不包 click：檔案照存、不送完成訊息
    expect(click).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([REUSED, DOWNLOADING]);
    click.mockRestore();
  });

  it("late success from a superseded download does not overwrite the new export", async () => {
    const click = jest.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    let resolveDownload!: (value: unknown) => void;
    download().mockImplementation(() => new Promise((resolve) => (resolveDownload = resolve)));
    const { result, messages } = setup();
    await completedExport(result);

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleDownload();
    });
    create().mockResolvedValue({ jobId: "job-2", status: "completed" });
    let exported!: Promise<void>;
    act(() => {
      exported = result.current.handleExport();
    });
    await finish(exported);
    expect(messages).toEqual([REUSED, DOWNLOADING, REUSED]);

    resolveDownload({ ok: true, blob: async () => new Blob(["x"]) });
    await finish(pending);
    expect(click).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([REUSED, DOWNLOADING, REUSED]);
    click.mockRestore();
  });
});

// 下載 401/403 文案分流、handleExport 防重入。
describe("useExportJob download auth copy / export re-entry (ABR)", () => {
  const create = () => createExportJob as jest.Mock;
  const poll = () => getExportJobStatus as jest.Mock;
  const download = () => fetchWithRefresh as jest.Mock;
  const SESSION_EXPIRED = {
    type: "error",
    text: "settings.dataManagement.exportSessionExpired",
  };
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const finish = (done: Promise<void>) =>
    act(async () => {
      await done;
    });
  const completedExport = async (result: { current: ReturnType<typeof useExportJob> }) => {
    create().mockResolvedValue({ jobId: "job-1", status: "completed" });
    let done!: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    await finish(done);
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    download().mockReset();
    window.URL.createObjectURL = jest.fn(() => "blob:mock");
    window.URL.revokeObjectURL = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("download 401 shows session-expired copy, keeps the job, retry can succeed", async () => {
    download().mockResolvedValueOnce({ ok: false, status: 401, blob: jest.fn() });
    const { result, messages } = setup();
    await completedExport(result);

    await act(async () => {
      await result.current.handleDownload();
    });
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([REUSED, DOWNLOADING, SESSION_EXPIRED]);

    // 重新登入後同 jobId 直接重試下載成功
    download().mockResolvedValueOnce({ ok: true, blob: async () => new Blob(["x"]) });
    await act(async () => {
      await result.current.handleDownload();
    });
    expect(download()).toHaveBeenLastCalledWith("/api/viewer/privacy/export/job-1/download", {
      credentials: "include",
      signal: expect.any(AbortSignal),
    });
    expect(result.current.isDownloading).toBe(false);
  });

  it("download 403 clears the job with export-unavailable copy", async () => {
    download().mockResolvedValueOnce({ ok: false, status: 403, blob: jest.fn() });
    const { result, messages } = setup();
    await completedExport(result);

    await act(async () => {
      await result.current.handleDownload();
    });
    expect(result.current.exportStatus).toEqual({ isExporting: false });
    expect(messages).toEqual([REUSED, DOWNLOADING, EXPORT_UNAVAILABLE]);
  });

  it.each([429, 503])(
    "download %i (synthetic refresh failure) keeps download-failed copy and the job",
    async (status) => {
      download().mockResolvedValueOnce({ ok: false, status, blob: jest.fn() });
      const { result, messages } = setup();
      await completedExport(result);

      await act(async () => {
        await result.current.handleDownload();
      });
      expect(result.current.exportStatus).toEqual({
        isExporting: false,
        jobId: "job-1",
        downloadReady: true,
      });
      expect(messages).toEqual([REUSED, DOWNLOADING, DOWNLOAD_FAILED]);
    }
  );

  it("export POST 401 shows session-expired copy instead of export-failed", async () => {
    create().mockRejectedValueOnce(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const { result, messages } = setup();

    let done!: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    await finish(done);
    expect(result.current.exportStatus).toEqual({ isExporting: false });
    expect(messages).toEqual([SESSION_EXPIRED]);
  });

  it("ignores repeated export calls in the same tick (single POST)", async () => {
    let resolveCreate!: (value: unknown) => void;
    create().mockImplementation(() => new Promise((resolve) => (resolveCreate = resolve)));
    const { result, messages } = setup();

    let first!: Promise<void>;
    act(() => {
      first = result.current.handleExport();
      void result.current.handleExport();
      void result.current.handleExport();
    });
    await advance(0); // mutateAsync 非同步啟動
    expect(create()).toHaveBeenCalledTimes(1);

    resolveCreate({ jobId: "job-1", status: "completed" });
    await finish(first);
    expect(messages).toEqual([REUSED]);

    // 完成後可再匯出（ref 已放開）
    create().mockResolvedValue({ jobId: "job-2", status: "completed" });
    let second!: Promise<void>;
    act(() => {
      second = result.current.handleExport();
    });
    await finish(second);
    expect(create()).toHaveBeenCalledTimes(2);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-2",
      downloadReady: true,
    });
  });

  it("ignores export calls while polling, allows retry after failure", async () => {
    create().mockResolvedValue({ jobId: "job-1", status: "processing" });
    poll().mockResolvedValue({ job: { status: "processing", downloadReady: false } });
    const { result } = setup();

    let first!: Promise<void>;
    act(() => {
      first = result.current.handleExport();
    });
    await advance(0); // POST 完成、進入輪詢
    expect(result.current.exportStatus.isExporting).toBe(true);
    act(() => {
      void result.current.handleExport();
    });
    expect(create()).toHaveBeenCalledTimes(1);

    poll().mockResolvedValue({ job: { status: "completed", downloadReady: true } });
    await advance(2000);
    await finish(first);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });

    // POST 失敗後 ref 放開、可重試
    create().mockRejectedValueOnce(new Error("boom"));
    let failed!: Promise<void>;
    act(() => {
      failed = result.current.handleExport();
    });
    await finish(failed);
    create().mockResolvedValue({ jobId: "job-3", status: "completed" });
    let retry!: Promise<void>;
    act(() => {
      retry = result.current.handleExport();
    });
    await finish(retry);
    expect(create()).toHaveBeenCalledTimes(3);
    expect(result.current.exportStatus.jobId).toBe("job-3");
  });
});

// 輪詢 401 立即停+登入失效文案；403/404 維持重試鎖現狀。
describe("useExportJob poll session expiry (ABV)", () => {
  const create = () => createExportJob as jest.Mock;
  const poll = () => getExportJobStatus as jest.Mock;
  const SESSION_EXPIRED = {
    type: "error",
    text: "settings.dataManagement.exportSessionExpired",
  };
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  const start = (result: { current: ReturnType<typeof useExportJob> }) => {
    let done!: Promise<void>;
    act(() => {
      done = result.current.handleExport();
    });
    return done;
  };
  const finish = (done: Promise<void>) =>
    act(async () => {
      await done;
    });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    create().mockResolvedValue({ jobId: "job-1", status: "processing" });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("stops polling on the first 401 with session-expired copy", async () => {
    poll().mockRejectedValue({ status: 401 });
    const { result, messages } = setup();
    const done = start(result);
    await advance(2000);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(1);
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: false,
    });
    expect(messages).toEqual([PROCESSING, SESSION_EXPIRED]);
    await advance(20000);
    expect(poll()).toHaveBeenCalledTimes(1);
  });

  it("401 after 4 consecutive failures wins over the generic failure", async () => {
    poll()
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValueOnce({ status: 500 })
      .mockRejectedValue({ status: 401 });
    const { result, messages } = setup();
    const done = start(result);
    await advance(10000);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(5);
    expect(messages).toEqual([PROCESSING, SESSION_EXPIRED]);
  });

  it("401 on the last poll wins over still-processing", async () => {
    poll().mockImplementation(() =>
      poll().mock.calls.length >= 30
        ? Promise.reject({ status: 401 })
        : Promise.resolve({ job: { status: "processing", downloadReady: false } })
    );
    const { result, messages } = setup();
    const done = start(result);
    await advance(2000 * 30);
    await finish(done);

    expect(poll()).toHaveBeenCalledTimes(30);
    expect(messages).toEqual([PROCESSING, SESSION_EXPIRED]);
  });

  // 404 同 403 維持重試（刪帳空窗下一輪轉 401、代理暫時錯誤
  // 重試可撐，真終局立即停只省約 8 秒），鎖打滿 5 次落 FAILED。
  it.each([403, 404])(
    "keeps retrying on %s until the consecutive failure limit",
    async (status) => {
      poll().mockRejectedValue({ status });
      const { result, messages } = setup();
      const done = start(result);
      await advance(10000);
      await finish(done);

      expect(poll()).toHaveBeenCalledTimes(5);
      expect(messages).toEqual([PROCESSING, FAILED]);
    }
  );

  it("can re-export after a poll 401 and reach download-ready", async () => {
    poll().mockRejectedValueOnce({ status: 401 });
    const { result, messages } = setup();
    const first = start(result);
    await advance(2000);
    await finish(first);
    expect(messages).toEqual([PROCESSING, SESSION_EXPIRED]);

    // 重新登入後再按匯出：後端回既有 completed job，直接可下載
    create().mockResolvedValue({ jobId: "job-1", status: "completed" });
    await finish(start(result));
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });
    expect(messages).toEqual([PROCESSING, SESSION_EXPIRED, REUSED]);
  });
});
