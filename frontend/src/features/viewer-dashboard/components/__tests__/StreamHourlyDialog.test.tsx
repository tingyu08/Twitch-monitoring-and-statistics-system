import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { useStreamDialogs } from "@/app/[locale]/dashboard/viewer/[channelId]/useStreamDialogs";
import { DaySessionsDialog } from "../DaySessionsDialog";
import { StreamHourlyDialog } from "../StreamHourlyDialog";
import type { HourlyViewerStat, ViewerTrendPoint } from "@/lib/api/viewer";

const mockGetHourly = jest.fn();

jest.mock("@/lib/api/viewer", () => ({
  viewerApi: {
    getChannelStreamHourlyStats: (...args: unknown[]) => mockGetHourly(...args),
  },
}));

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => "en",
}));

jest.mock("@/components/charts/SafeResponsiveContainer", () => ({
  SafeResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

jest.mock("recharts", () => ({
  AreaChart: ({ data }: { data: HourlyViewerStat[] }) => (
    <div data-testid="hourly-chart">{data.map((d) => d.viewers).join(",")}</div>
  ),
  Area: () => null,
  XAxis: () => null,
  YAxis: () => null,
  Tooltip: () => null,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const baseProps = {
  open: true,
  onOpenChange: jest.fn(),
  channelId: "ch1",
  date: "2026-03-10T02:00:00.000Z",
  title: "Stream",
};

describe("StreamHourlyDialog", () => {
  // ADJ：壞 date 標題不印 Invalid Date（fallback 空字串比照 null）
  it("does not show Invalid Date in the title for a bad date", async () => {
    mockGetHourly.mockResolvedValue([]);
    const { container } = render(<StreamHourlyDialog {...baseProps} date="not-a-date" />);
    expect(await screen.findByText(/charts\.hourlyAnalysis/)).toBeInTheDocument();
    expect(container.textContent).not.toContain("Invalid Date");
  });

  beforeEach(() => {
    mockGetHourly.mockReset();
  });

  // 第 6 輪審查 BO N1：有 sessionId 時以 sessionId 查詢
  it("requests hourly stats by sessionId when provided", async () => {
    mockGetHourly.mockResolvedValue([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 }]);

    render(<StreamHourlyDialog {...baseProps} sessionId="sess-evening" />);

    expect(mockGetHourly).toHaveBeenCalledWith("ch1", { sessionId: "sess-evening" });
    expect(await screen.findByTestId("hourly-chart")).toHaveTextContent("55");
  });

  it("falls back to date when sessionId is missing (legacy cached data)", async () => {
    mockGetHourly.mockResolvedValue([]);

    render(<StreamHourlyDialog {...baseProps} sessionId={null} />);

    expect(mockGetHourly).toHaveBeenCalledWith("ch1", { date: "2026-03-10T02:00:00.000Z" });
    expect(await screen.findByText("charts.noHourlyData")).toBeInTheDocument();
  });

  // 第 6 輪審查 BO N2：切換場次時舊請求較晚回來不能覆蓋新場次，也不能提前關掉 loading
  it("ignores stale responses after switching sessions", async () => {
    const first = deferred<HourlyViewerStat[] | null>();
    const second = deferred<HourlyViewerStat[] | null>();
    mockGetHourly.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const { rerender, container } = render(
      <StreamHourlyDialog {...baseProps} sessionId="sess-a" />
    );
    rerender(<StreamHourlyDialog {...baseProps} sessionId="sess-b" />);

    // 舊請求先回來：仍在載入新場次，不顯示舊資料
    await act(async () => {
      first.resolve([{ timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 }]);
      await first.promise;
    });
    expect(container.querySelector(".animate-spin")).toBeTruthy();
    expect(screen.queryByTestId("hourly-chart")).not.toBeInTheDocument();

    await act(async () => {
      second.resolve([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 }]);
      await second.promise;
    });
    expect(screen.getByTestId("hourly-chart")).toHaveTextContent("55");
    expect(screen.getByTestId("hourly-chart")).not.toHaveTextContent("11");
  });

  it("clears previous session data when opening another session", async () => {
    mockGetHourly.mockResolvedValueOnce([{ timestamp: "2026-03-10T02:00:00.000Z", viewers: 11 }]);
    const { rerender } = render(<StreamHourlyDialog {...baseProps} sessionId="sess-a" />);
    expect(await screen.findByTestId("hourly-chart")).toHaveTextContent("11");

    const pending = deferred<HourlyViewerStat[] | null>();
    mockGetHourly.mockReturnValueOnce(pending.promise);
    rerender(<StreamHourlyDialog {...baseProps} open={false} sessionId="sess-a" />);
    rerender(<StreamHourlyDialog {...baseProps} sessionId="sess-b" />);

    expect(screen.queryByTestId("hourly-chart")).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve(null);
      await pending.promise;
    });
    expect(screen.getByText("charts.noHourlyData")).toBeInTheDocument();
  });

  // 第 6 輪審查 CF：失敗顯示錯誤與重試，不是「無詳細分析資料」；重試成功後顯示圖表
  it("shows error with retry on failure and reloads on retry", async () => {
    mockGetHourly
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 77 }]);

    render(<StreamHourlyDialog {...baseProps} sessionId="sess-a" />);

    expect(await screen.findByRole("alert")).toHaveTextContent("charts.hourlyLoadFailed");
    expect(screen.queryByText("charts.noHourlyData")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));

    expect(await screen.findByTestId("hourly-chart")).toHaveTextContent("77");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockGetHourly).toHaveBeenCalledTimes(2);
  });
});

// 第 6 輪審查 AAN：遷移 DialogPanel 後的 dialog 語意與鍵盤行為
describe("StreamHourlyDialog dialog behavior (AAN)", () => {
  function Harness() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          opener
        </button>
        <StreamHourlyDialog
          open={open}
          onOpenChange={setOpen}
          channelId="ch1"
          date="2026-03-10T02:00:00.000Z"
          sessionId="sess-a"
          title="Stream"
        />
      </>
    );
  }

  beforeEach(() => {
    mockGetHourly.mockReset();
    mockGetHourly.mockResolvedValue([{ timestamp: "2026-03-10T14:00:00.000Z", viewers: 55 }]);
  });

  it("exposes dialog semantics and focuses the close button on open", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));

    const dialog = screen.getByRole("dialog", { name: "charts.hourlyAnalysis" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("button", { name: "common.close" })).toHaveFocus();
    await screen.findByTestId("hourly-chart");
  });

  it("Escape closes and restores focus to the opener", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    await screen.findByTestId("hourly-chart");
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("does not close on Escape repeat or while IME composing", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    const close = screen.getByRole("button", { name: "common.close" });
    fireEvent.keyDown(close, { key: "Escape", repeat: true });
    fireEvent.keyDown(close, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await act(async () => {});
  });

  it("traps Tab on the close button when it is the only focusable element", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    await screen.findByTestId("hourly-chart");
    const close = screen.getByRole("button", { name: "common.close" });
    expect(close).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(close).toHaveFocus();
  });

  it("closes on overlay click but not on clicks inside the panel", async () => {
    const user = userEvent.setup();
    const { container } = render(<Harness />);

    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    await screen.findByTestId("hourly-chart");
    await user.click(screen.getByTestId("hourly-chart"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const overlay = container.querySelector(".fixed.inset-0");
    expect(overlay).not.toBeNull();
    await user.click(overlay as Element);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it("traps Tab between close and retry in the error state", async () => {
    const user = userEvent.setup();
    mockGetHourly.mockReset();
    mockGetHourly.mockRejectedValue(new Error("boom"));
    render(<Harness />);

    await user.click(screen.getByRole("button", { name: "opener" }));
    await screen.findByRole("alert");
    const close = screen.getByRole("button", { name: "common.close" });
    const retry = screen.getByRole("button", { name: "common.retry" });

    expect(close).toHaveFocus();
    await user.tab();
    expect(retry).toHaveFocus();
    await user.tab();
    expect(close).toHaveFocus();
    await user.tab({ shift: true });
    expect(retry).toHaveFocus();
  });

  // useStreamDialogs.handleSelectSession 同一 render 關 DaySessions、開
  // StreamHourly：焦點須進 Hourly，關閉後回到最初的開啟者，不是已卸載的
  // 場次按鈕。
  it("keeps focus restore working across the DaySessions to hourly switch", async () => {
    const user = userEvent.setup();
    const sessions = [
      {
        date: "2026-03-10T02:00:00.000Z",
        title: "Morning stream",
        avgViewers: 100,
        peakViewers: 200,
        durationHours: 2.5,
        category: null,
        sessionId: "sess-a",
      },
      {
        date: "2026-03-10T12:00:00.000Z",
        title: "Evening stream",
        avgViewers: 300,
        peakViewers: 400,
        durationHours: 3,
        category: null,
        sessionId: "sess-b",
      },
    ] as unknown as ViewerTrendPoint[];

    function SwitchHarness() {
      const dialogs = useStreamDialogs();
      return (
        <>
          <button type="button" onClick={() => dialogs.handleDayClick(sessions, "2026-03-10")}>
            opener
          </button>
          <DaySessionsDialog
            open={dialogs.isDaySessionsOpen}
            onOpenChange={dialogs.setIsDaySessionsOpen}
            date={dialogs.daySessionsDate}
            sessions={dialogs.daySessionsList}
            onSelectSession={dialogs.handleSelectSession}
          />
          <StreamHourlyDialog
            open={dialogs.isHourlyModalOpen}
            onOpenChange={dialogs.setIsHourlyModalOpen}
            channelId="ch1"
            date={dialogs.selectedStream?.date || null}
            sessionId={dialogs.selectedStream?.sessionId || null}
            title={dialogs.selectedStream?.title || null}
          />
        </>
      );
    }

    render(<SwitchHarness />);
    const opener = screen.getByRole("button", { name: "opener" });
    await user.click(opener);
    await user.click(screen.getByRole("button", { name: /Morning stream/ }));

    expect(screen.getByRole("dialog", { name: "charts.hourlyAnalysis" })).toBeInTheDocument();
    await screen.findByTestId("hourly-chart");
    expect(screen.getByRole("button", { name: "common.close" })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  // AAS：重試鈕被 loading 分支移除後焦點拉回 panel 本身（不拉到 X，
  // 長按 Enter repeat 不會誤關），Esc 仍可關。
  it("pulls focus to the panel after retry removes the retry button", async () => {
    const user = userEvent.setup();
    const pending = deferred<HourlyViewerStat[] | null>();
    mockGetHourly.mockRejectedValueOnce(new Error("boom")).mockReturnValueOnce(pending.promise);
    const onOpenChange = jest.fn();
    render(
      <StreamHourlyDialog
        open
        onOpenChange={onOpenChange}
        channelId="ch1"
        date="2026-03-10T02:00:00.000Z"
        sessionId="sess-a"
        title="Stream"
      />
    );
    const retry = await screen.findByRole("button", { name: "common.retry" });
    retry.focus();
    await user.keyboard("{Enter}");

    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(screen.getByRole("button", { name: "common.close" })).not.toHaveFocus();

    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);

    await act(async () => {
      pending.resolve([]);
      await pending.promise;
    });
  });
});
