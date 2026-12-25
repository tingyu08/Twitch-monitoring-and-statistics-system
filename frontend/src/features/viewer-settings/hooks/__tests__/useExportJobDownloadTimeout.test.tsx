/**
 * ABR（ABM 殘餘）：下載逾時整合測試。用真的 fetchWithRefresh
 * （只 mock privacy 與 global fetch），證明請求卡住時逾時 signal
 * 能讓 handleDownload 結束、isDownloading 回 false 且可再按——
 * useExportJob.test.tsx 把 fetchWithRefresh 整個 mock 掉測不到。
 */
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useExportJob } from "../useExportJob";
import { createExportJob } from "@/lib/api/privacy";
import type { SettingsMessage } from "../../types";

jest.mock("@/lib/api/privacy", () => ({
  createExportJob: jest.fn(),
  getExportJobStatus: jest.fn(),
}));

describe("useExportJob download timeout (ABR/ABV)", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("hung download times out, re-enables the button and can be retried", async () => {
    const controller = new AbortController();
    const timeoutSpy = jest.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      expect(ms).toBe(180_000); // ABV：viewer 下載分級 180 秒
      return controller.signal;
    });
    // fetch 卡住不回，直到 signal abort 才 reject（比照瀏覽器行為）
    const fetchMock = jest.fn(
      (_input: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        })
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    (createExportJob as jest.Mock).mockResolvedValue({ jobId: "job-1", status: "completed" });

    const messages: Array<SettingsMessage | null> = [];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () =>
        useExportJob((m) => {
          messages.push(typeof m === "function" ? m(null) : m);
        }),
      { wrapper }
    );

    await act(async () => {
      await result.current.handleExport();
    });
    expect(result.current.exportStatus.downloadReady).toBe(true);

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleDownload();
    });
    expect(result.current.isDownloading).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(timeoutSpy).toHaveBeenCalledWith(180_000);

    // 逾時到期：下載結束、走既有 exportDownloadFailed 文案、按鈕恢復
    await act(async () => {
      controller.abort(new DOMException("timed out", "TimeoutError"));
      await pending;
    });
    expect(result.current.isDownloading).toBe(false);
    expect(messages).toContainEqual({
      type: "error",
      text: "settings.dataManagement.exportDownloadFailed",
    });
    expect(result.current.exportStatus).toEqual({
      isExporting: false,
      jobId: "job-1",
      downloadReady: true,
    });

    // 可再按：第二次下載真的再打 fetch（新 signal 由 spy 回同一
    // controller 已 abort，fetch mock 掛 listener 後不會自動 reject，
    // 改以成功回應驗證可重入）
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      blob: async () => new Blob(["x"]),
    } as Response);
    window.URL.createObjectURL = jest.fn(() => "blob:mock");
    window.URL.revokeObjectURL = jest.fn();
    await act(async () => {
      await result.current.handleDownload();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.isDownloading).toBe(false);
  });
});
