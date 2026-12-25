/**
 * 第 6 輪審查 VX（QUA-8）：useExportJob 自 settings page 拆出後的
 * 輪詢單元測試，鎖住拆分前行為（既有頁面測試未覆蓋的分支）：
 * 30 次仍 processing、expired、429 無 retryAfterMs 不計連續失敗。
 */
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useExportJob } from "../useExportJob";
import { createExportJob, getExportJobStatus } from "@/lib/api/privacy";
import type { SettingsMessage } from "../../types";

jest.mock("@/lib/api/privacy", () => ({
  createExportJob: jest.fn(),
  getExportJobStatus: jest.fn(),
}));
jest.mock("@/lib/api/httpClient", () => ({
  fetchWithRefresh: jest.fn(),
}));

function setup() {
  const messages: Array<SettingsMessage | null> = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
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
    expect(messages).toContainEqual({
      type: "error",
      text: "settings.dataManagement.exportStillProcessing",
    });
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
    expect(messages).toContainEqual({
      type: "error",
      text: "settings.dataManagement.exportFailed",
    });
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
    expect(messages).toContainEqual({
      type: "success",
      text: "settings.dataManagement.exportCompleted",
    });
  });
});
