import { render, screen, waitFor, act, cleanup } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState, type ReactElement, type ReactNode } from "react";
import { StreamSummaryCards } from "../components/StreamSummaryCards";
import { ChartError } from "../charts/ChartStates";
import { streamerDashboardKeys } from "../hooks/useChartData";
import * as streamerApi from "@/lib/api/streamer";

// 每個 render 一個全新 QueryClient；retryDelay 0 讓錯誤重試不等待（UH）
function FreshQueryClient({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function renderCards(ui: ReactElement) {
  return render(ui, { wrapper: FreshQueryClient });
}

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

// Mock streamer API
jest.mock("@/lib/api/streamer");

describe("StreamSummaryCards", () => {
  const mockSummary = {
    range: "30d" as const,
    totalStreamHours: 10.5,
    totalStreamSessions: 5,
    avgStreamDurationMinutes: 126,
    isEstimated: false,
  };

  // 用於控制 pending promise 的 resolver
  let pendingResolvers: Array<(value: any) => void> = [];

  beforeEach(() => {
    jest.clearAllMocks();
    pendingResolvers = [];
  });

  afterEach(async () => {
    // 解決所有 pending promises 以避免 act() 警告
    pendingResolvers.forEach((resolve) => resolve(mockSummary));
    pendingResolvers = [];

    // 確保所有非同步狀態更新完成
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    cleanup();
  });

  it("應該在載入時顯示 skeleton 狀態", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingResolvers.push(resolve);
        })
    );

    renderCards(<StreamSummaryCards />);

    // 檢查是否有 animate-pulse 類別（skeleton 狀態）
    const skeletonElements = document.querySelectorAll(".animate-pulse");
    expect(skeletonElements.length).toBeGreaterThan(0);
  });

  it("應該成功載入並顯示統計數據", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);

    renderCards(<StreamSummaryCards />);

    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
      expect(screen.getByText("5")).toBeInTheDocument();
      expect(screen.getByText("126")).toBeInTheDocument();
    });

    // 驗證標題
    expect(screen.getByText("summary.totalHours")).toBeInTheDocument();
    expect(screen.getByText("summary.totalSessions")).toBeInTheDocument();
    expect(screen.getByText("summary.avgDuration")).toBeInTheDocument();
  });

  it("應該在無資料時顯示空狀態", async () => {
    const emptySummary = {
      ...mockSummary,
      totalStreamHours: 0,
      totalStreamSessions: 0,
      avgStreamDurationMinutes: 0,
    };
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(emptySummary);

    renderCards(<StreamSummaryCards />);

    await waitFor(() => {
      expect(screen.getByText("noStreamData")).toBeInTheDocument();
    });
  });

  it("應該在錯誤時顯示錯誤訊息", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockRejectedValue(new Error("載入統計資料失敗"));

    renderCards(<StreamSummaryCards />);

    // Wait for error state to be set and loading to complete
    await waitFor(() => {
      // VV（ERR-4）：不再直接顯示 error.message，改在地化（mock t 回鍵名）
      expect(screen.getByText(/generic/)).toBeInTheDocument();
    });

    // Ensure all state updates have settled
    await waitFor(() => {
      expect(screen.queryByText("summary.totalHours")).not.toBeInTheDocument();
    });
  });

  it("應該在切換時間範圍時重新載入資料", async () => {
    const user = userEvent.setup();
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);

    renderCards(<StreamSummaryCards />);

    // 等待初始載入完成
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });

    // 點擊 7 天選項（實際按鈕文字是 "最近 7 天"）
    const button7d = screen.getByText("recent7");
    await user.click(button7d);

    // 驗證 API 被呼叫兩次：一次是初始 30d，一次是切換到 7d
    await waitFor(() => {
      expect(streamerApi.getStreamerSummary).toHaveBeenCalledTimes(2);
    });
    expect(streamerApi.getStreamerSummary).toHaveBeenLastCalledWith("7d");

    const button90d = screen.getByText("recent90");
    await user.click(button90d);

    await waitFor(() => {
      expect(streamerApi.getStreamerSummary).toHaveBeenLastCalledWith("90d");
    });
  });

  it("應該在資料為估算值時顯示警告標籤", async () => {
    const estimatedSummary = { ...mockSummary, isEstimated: true };
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(estimatedSummary);

    renderCards(<StreamSummaryCards />);

    await waitFor(() => {
      // 檢查是否有 "估算" 文字
      expect(screen.getAllByText(/estimated/).length).toBeGreaterThan(0);
    });
    // ACA：StatCard 估算徽章淺色 yellow-400 疊 yellow-900/30 約 1.1:1，
    // 鎖淺/深 token 且無裸舊 token
    const badge = screen.getAllByText(/estimated/)[0];
    expect(badge).toHaveClass("bg-yellow-50", "text-yellow-800");
    expect(badge).toHaveClass("dark:bg-yellow-900/30", "dark:text-yellow-400");
    expect(badge).not.toHaveClass("bg-yellow-900/30");
    expect(badge).not.toHaveClass("text-yellow-400");
  });

  it("應該預設顯示 30 天範圍", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);

    renderCards(<StreamSummaryCards />);

    expect(streamerApi.getStreamerSummary).toHaveBeenCalledWith("30d");

    // 等待狀態更新完成
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });
  });

  it("應該在有 onRangeChange 時呼叫外部 handler 而不更新內部 range", async () => {
    const user = userEvent.setup();
    const onRangeChange = jest.fn();
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);

    renderCards(<StreamSummaryCards selectedRange="30d" onRangeChange={onRangeChange} />);

    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });

    const button7d = screen.getByText("recent7");
    await user.click(button7d);

    expect(onRangeChange).toHaveBeenCalledWith("7d");
  });

  it("bootstrap 未結束（enabled=false）時顯示骨架且不自抓 summary（UH）", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);

    const { rerender } = renderCards(<StreamSummaryCards enabled={false} />);

    expect(document.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);
    expect(streamerApi.getStreamerSummary).not.toHaveBeenCalled();

    rerender(<StreamSummaryCards enabled />);
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });
    // bootstrap 失敗降級後只抓一次
    expect(streamerApi.getStreamerSummary).toHaveBeenCalledTimes(1);
  });

  it("bootstrap 預填的 summary 直接顯示、不重複請求（UH）", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    client.setQueryData(streamerDashboardKeys.summary("30d"), mockSummary);

    render(
      <QueryClientProvider client={client}>
        <StreamSummaryCards enabled />
      </QueryClientProvider>
    );

    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });
    expect(streamerApi.getStreamerSummary).not.toHaveBeenCalled();
  });

  it("切回先前範圍命中快取、不重抓（UH）", async () => {
    const user = userEvent.setup();
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(mockSummary);

    renderCards(<StreamSummaryCards />);
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });

    await user.click(screen.getByText("recent7"));
    await waitFor(() => {
      expect(streamerApi.getStreamerSummary).toHaveBeenCalledTimes(2);
    });

    await user.click(screen.getByText("recent30"));
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });
    expect(streamerApi.getStreamerSummary).toHaveBeenCalledTimes(2);
  });

  it("應該在無資料且 summary=null 時顯示 noStreamData", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(null);

    renderCards(<StreamSummaryCards />);

    await waitFor(() => {
      expect(screen.getByText("noStreamData")).toBeInTheDocument();
    });
  });

  it("應該在零值 summary 且 isEstimated=true 時顯示 dataSyncing 警告", async () => {
    const zeroEstimatedSummary = {
      ...mockSummary,
      totalStreamHours: 0,
      totalStreamSessions: 0,
      avgStreamDurationMinutes: 0,
      isEstimated: true,
    };
    (streamerApi.getStreamerSummary as jest.Mock).mockResolvedValue(zeroEstimatedSummary);

    renderCards(<StreamSummaryCards />);

    await waitFor(() => {
      expect(screen.getByText("noStreamData")).toBeInTheDocument();
      expect(screen.getByText(/summary.dataSyncing/i)).toBeInTheDocument();
    });
    // ACA：dataSyncing 徽章淺色 yellow-500 疊 yellow-900/20 約 1.4:1
    const badge = screen.getByText(/summary.dataSyncing/i);
    expect(badge).toHaveClass("bg-yellow-50", "text-yellow-800");
    expect(badge).toHaveClass("dark:bg-yellow-900/20", "dark:text-yellow-500");
    expect(badge).not.toHaveClass("bg-yellow-900/20");
    expect(badge).not.toHaveClass("text-yellow-500");
  });

  it("應該在錯誤為非 Error 物件時顯示預設錯誤訊息", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockRejectedValue("string error");

    renderCards(<StreamSummaryCards />);

    await waitFor(() => {
      expect(screen.getByText(/generic/)).toBeInTheDocument();
    });
    // ACD：錯誤區裸 red-400 疊 red-900/20 淺色約 1.8:1；重試鈕補 text-white
    const alert = screen.getByRole("alert");
    expect(alert).toHaveClass(
      "bg-red-50",
      "dark:bg-red-900/20",
      "border-red-300",
      "dark:border-red-700"
    );
    expect(alert).not.toHaveClass("bg-red-900/20");
    expect(screen.getByText(/generic/)).toHaveClass("text-red-800", "dark:text-red-400");
    expect(screen.getByRole("button", { name: /retry/i })).toHaveClass("text-white");
  });

  it("應該正確處理載入狀態轉換", async () => {
    let resolvePromise: (value: any) => void;
    (streamerApi.getStreamerSummary as jest.Mock).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePromise = resolve;
          pendingResolvers.push(resolve);
        })
    );

    renderCards(<StreamSummaryCards />);

    // 初始為載入狀態
    expect(document.querySelectorAll(".animate-pulse").length).toBeGreaterThan(0);

    // 解決 Promise
    await act(async () => {
      resolvePromise!(mockSummary);
    });

    // 等待載入完成
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });

    // 確認不再是載入狀態
    expect(document.querySelectorAll(".animate-pulse").length).toBe(0);
  });

  it("背景重抓失敗時保留已載入 summary、不顯示錯誤（UQ）", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
    client.setQueryData(streamerDashboardKeys.summary("30d"), mockSummary);
    (streamerApi.getStreamerSummary as jest.Mock).mockRejectedValue(new Error("refetch failed"));

    render(
      <QueryClientProvider client={client}>
        <StreamSummaryCards enabled />
      </QueryClientProvider>
    );
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });

    await act(async () => {
      await client.invalidateQueries({ queryKey: streamerDashboardKeys.summary("30d") });
    });

    expect(streamerApi.getStreamerSummary).toHaveBeenCalled();
    expect(screen.getByText("10.5")).toBeInTheDocument();
    expect(screen.queryByText(/refetch failed/)).not.toBeInTheDocument();
  });

  it("無資料錯誤時有重試鈕、點擊後可恢復（UQ）", async () => {
    const user = userEvent.setup();
    (streamerApi.getStreamerSummary as jest.Mock)
      .mockRejectedValueOnce(new Error("載入統計資料失敗"))
      .mockRejectedValueOnce(new Error("載入統計資料失敗"))
      .mockResolvedValue(mockSummary);

    renderCards(<StreamSummaryCards />);

    const retryButton = await screen.findByRole("button", { name: "charts.states.retry" });
    const errorNode = screen.getByRole("alert");
    await user.click(retryButton);
    await waitFor(() => {
      expect(screen.getByText("10.5")).toBeInTheDocument();
    });
    // ACJ：恢復後 role 不殘留在 StatCards grid 上，且錯誤節點
    // 真的離開 document（key 重掛，非沿用同一節點改內容）
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(errorNode).not.toBeInTheDocument();
  });

  it("與 ChartError 同波失敗只播一張、且是 summary（ACJ 優先 claim）", async () => {
    (streamerApi.getStreamerSummary as jest.Mock).mockRejectedValue(new Error("載入統計資料失敗"));

    // ChartError 先掛載佔槽（GameStats 自抓不重試的同波情境），
    // summary 失敗後優先 claim 搶槽，同一時間只有一張 alert。
    renderCards(
      <>
        <ChartError error="chart boom" />
        <StreamSummaryCards />
      </>
    );

    await waitFor(() => {
      expect(screen.getByText(/generic/)).toBeInTheDocument();
    });
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent(/generic/);
    // ACJ：硬編 aria-live 已移除，否則非持有者仍是 live region
    expect(alerts[0]).not.toHaveAttribute("aria-live");
    expect(screen.getByText("chart boom").closest("[role]")).toBeNull();
  });
});
