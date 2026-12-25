/**
 * 第 6 輪審查 VX（QUA-8）：useExportJob 自 settings page 拆出後的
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
const FAILED = { type: "error", text: "settings.dataManagement.exportFailed" };
const STILL = { type: "error", text: "settings.dataManagement.exportStillProcessing" };

function setup({ strict = false }: { strict?: boolean } = {}) {
  const messages: Array<SettingsMessage | null> = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => {
    const tree = <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    return strict ? <StrictMode>{tree}</StrictMode> : tree;
  };
  const hook = renderHook(() => useExportJob((m) => messages.push(m)), { wrapper });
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

  it("reports failure when the job expires", async () => {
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
    expect(messages).toEqual([PROCESSING, FAILED]);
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

// ABC（ZV 殘餘）：拆分前特徵測試，鎖輪詢 outcome 化前後的精確訊息序列與時序。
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
    expect(messages).toEqual([COMPLETED]);
    await advance(2999);
    expect(messages).toEqual([COMPLETED]);
    await advance(1);
    expect(messages).toEqual([COMPLETED, null]);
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

// ABI（ABC 殘餘）：3 秒清訊息計時器取消、建立中卸載守衛、handleDownload 狀態碼。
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
    expect(messages).toEqual([FAILED, null, COMPLETED]);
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

  it("does not clear the message after unmount", async () => {
    const { result, messages, unmount } = setup();

    await completedExport(result);
    expect(messages).toEqual([COMPLETED]);
    unmount();
    await advance(10000);
    expect(messages).toEqual([COMPLETED]);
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
    expect(messages).toEqual([COMPLETED, null]);
    unmount();
    rejectDownload(new Error("boom"));
    await finish(done);
    await advance(10000);
    expect(messages).toEqual([COMPLETED, null]);
  });

  it("cancels the completed-message timer when a download starts", async () => {
    download().mockImplementation(() => new Promise(() => {}));
    const { result, messages } = setup();

    await completedExport(result);
    await advance(1000);
    act(() => {
      void result.current.handleDownload();
    });
    expect(messages).toEqual([COMPLETED, null]);
    await advance(10000);
    expect(messages).toEqual([COMPLETED, null]);
  });

  it.each([
    [404, { isExporting: false }],
    [410, { isExporting: false }],
    [500, { isExporting: false, jobId: "job-1", downloadReady: true }],
  ])("download %i shows exportFailed and sets status", async (status, expectedStatus) => {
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
    });
    expect(blob).not.toHaveBeenCalled();
    expect(result.current.exportStatus).toEqual(expectedStatus);
    expect(messages).toEqual([COMPLETED, null, FAILED]);
    await advance(1999);
    expect(messages).toEqual([COMPLETED, null, FAILED]);
    await advance(1); // 舊完成訊息的清除點已被取消
    expect(messages).toEqual([COMPLETED, null, FAILED]);
    await advance(999);
    expect(messages).toEqual([COMPLETED, null, FAILED]);
    await advance(1); // 下載失敗訊息自己的 3 秒
    expect(messages).toEqual([COMPLETED, null, FAILED, null]);
    await advance(5000);
    expect(messages).toEqual([COMPLETED, null, FAILED, null]);
  });
});
