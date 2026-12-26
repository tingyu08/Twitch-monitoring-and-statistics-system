import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChartLoading, ChartError, ChartEmpty, ChartDataLimitedBanner } from "../ChartStates";

describe("ChartStates", () => {
  describe("ChartLoading", () => {
    it("應該顯示自訂載入訊息", () => {
      render(<ChartLoading message="載入圖表資料..." />);
      expect(screen.getByText("載入圖表資料...")).toBeInTheDocument();
    });

    it("應該顯示預設載入訊息", () => {
      render(<ChartLoading />);
      expect(screen.getByText("loading")).toBeInTheDocument();
      // ACD：裸 gray-400 淺底約 2.4:1，鎖淺/深 token
      expect(screen.getByText("loading")).toHaveClass("text-gray-600", "dark:text-gray-300");
      expect(screen.getByText("loading")).not.toHaveClass("dark:text-gray-400");
      expect(screen.getByText("loading")).not.toHaveClass("text-gray-400");
    });

    // ABQ：dynamic fallback 共用 ChartLoading，預設高 300、className 覆寫
    it("預設高度 h-[300px] 且不帶 role/aria-busy", () => {
      const { container } = render(<ChartLoading />);
      const root = container.firstElementChild;
      expect(root).toHaveClass("h-[300px]");
      expect(root).not.toHaveAttribute("role");
      expect(root).not.toHaveAttribute("aria-busy");
    });

    it("className 覆寫高度與卡片外觀", () => {
      const { container } = render(<ChartLoading className="theme-card h-[352px]" />);
      const root = container.firstElementChild;
      expect(root).toHaveClass("theme-card");
      expect(root).toHaveClass("h-[352px]");
      expect(root).not.toHaveClass("h-[300px]");
    });

    it("應該顯示旋轉載入動畫", () => {
      const { container } = render(<ChartLoading />);
      const spinner = container.querySelector(".animate-spin");
      expect(spinner).toBeInTheDocument();
      expect(spinner).toHaveClass("border-purple-500");
    });
  });

  describe("ChartError", () => {
    it("應該顯示錯誤訊息", () => {
      render(<ChartError error="API 連線失敗" />);
      expect(screen.getByText("errorTitle")).toBeInTheDocument();
      expect(screen.getByText("API 連線失敗")).toBeInTheDocument();
      // ACD：裸 red-400/gray-400 淺底約 2.6/2.4:1，鎖淺/深 token
      expect(screen.getByText("errorTitle")).toHaveClass("text-red-700", "dark:text-red-200");
      expect(screen.getByText("errorTitle")).not.toHaveClass("dark:text-red-400");
      expect(screen.getByText("errorTitle")).not.toHaveClass("text-red-400");
      expect(screen.getByText("API 連線失敗")).toHaveClass("text-gray-600", "dark:text-gray-300");
      expect(screen.getByText("API 連線失敗")).not.toHaveClass("dark:text-gray-400");
      expect(screen.getByText("API 連線失敗")).not.toHaveClass("text-gray-400");
    });

    it("應該顯示警告圖示", () => {
      const { container } = render(<ChartError error="測試錯誤" />);
      const emojiDiv = container.querySelector(".text-5xl");
      expect(emojiDiv).toHaveTextContent("⚠️");
    });

    it("有 onRetry 時應該顯示重試按鈕", () => {
      const onRetry = jest.fn();
      render(<ChartError error="測試錯誤" onRetry={onRetry} />);
      expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    });

    it("沒有 onRetry 時不應該顯示重試按鈕", () => {
      render(<ChartError error="測試錯誤" />);
      expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
    });

    // ACF：與 chunk/render 錯誤卡共用 alert 槽位，多圖同時 API
    // 失敗只播報一張（其餘仍可見、重試按鈕可聚焦）
    it("多張 ChartError 同時掛載只有一張 role=alert", () => {
      render(
        <div>
          <ChartError error="錯誤一" onRetry={jest.fn()} />
          <ChartError error="錯誤二" onRetry={jest.fn()} />
          <ChartError error="錯誤三" onRetry={jest.fn()} />
        </div>
      );
      expect(screen.getAllByRole("alert")).toHaveLength(1);
      expect(screen.getByText("錯誤二")).toBeInTheDocument();
      expect(screen.getAllByRole("button", { name: /retry/i })).toHaveLength(3);
    });

    it("點擊重試按鈕時應該呼叫 onRetry", async () => {
      const onRetry = jest.fn();
      const user = userEvent.setup();

      render(<ChartError error="測試錯誤" onRetry={onRetry} />);
      const retryButton = screen.getByRole("button", { name: /retry/i });

      await user.click(retryButton);
      expect(onRetry).toHaveBeenCalledTimes(1);
    });
  });

  describe("ChartEmpty", () => {
    it("應該顯示所有提供的內容", () => {
      const { container } = render(
        <ChartEmpty
          emoji="🎯"
          title="自訂標題"
          description="目前沒有資料"
          hint="請選擇不同的時間範圍"
        />
      );

      const emojiDiv = container.querySelector(".text-5xl");
      expect(emojiDiv).toHaveTextContent("🎯");
      expect(screen.getByText("自訂標題")).toBeInTheDocument();
      expect(screen.getByText("目前沒有資料")).toBeInTheDocument();
      expect(screen.getByText("請選擇不同的時間範圍")).toBeInTheDocument();
    });

    it("應該使用預設 emoji 和 title", () => {
      const { container } = render(<ChartEmpty description="無資料" />);
      const emojiDiv = container.querySelector(".text-5xl");
      expect(emojiDiv).toHaveTextContent("📊");
      expect(screen.getByText("emptyTitle")).toBeInTheDocument();
    });

    it("沒有 hint 時不應該顯示提示文字", () => {
      render(<ChartEmpty description="無資料" />);
      expect(screen.queryByText(/請選擇/)).not.toBeInTheDocument();
    });

    it("應該正確顯示不同的 emoji", () => {
      const { container } = render(<ChartEmpty emoji="🔍" description="無資料" />);
      const emojiDiv = container.querySelector(".text-5xl");
      expect(emojiDiv).toHaveTextContent("🔍");
    });

    it("有 actionButton 且非 loading 時應該顯示按鈕標籤", () => {
      const onClick = jest.fn();
      render(
        <ChartEmpty
          description="無資料"
          actionButton={{ label: "立即同步", onClick, isLoading: false }}
        />
      );
      expect(screen.getByRole("button", { name: "立即同步" })).toBeInTheDocument();
    });

    it("有 actionButton 且 isLoading=true 時應該顯示 syncing 文字且按鈕 disabled", () => {
      const onClick = jest.fn();
      render(
        <ChartEmpty
          description="無資料"
          actionButton={{ label: "立即同步", onClick, isLoading: true }}
        />
      );
      const btn = screen.getByRole("button");
      expect(btn).toBeDisabled();
      expect(screen.getByText("syncing")).toBeInTheDocument();
    });

    it("點擊 actionButton 時應該呼叫 onClick", async () => {
      const onClick = jest.fn();
      const user = userEvent.setup();
      render(<ChartEmpty description="無資料" actionButton={{ label: "立即同步", onClick }} />);
      await user.click(screen.getByRole("button", { name: "立即同步" }));
      expect(onClick).toHaveBeenCalledTimes(1);
    });
  });

  describe("ChartDataLimitedBanner", () => {
    it("應該顯示 limited data 訊息", () => {
      render(<ChartDataLimitedBanner currentDays={3} minDays={7} />);
      expect(screen.getByText("comingSoon")).toBeInTheDocument();
      // limitedData translation key rendered by mock
      expect(screen.getByText(/limitedData/i)).toBeInTheDocument();
      // ACA：淺色 yellow-400/gray-300 疊 yellow-900/20 約 1.1:1，鎖淺/深 token
      const heading = screen.getByText("comingSoon");
      expect(heading).toHaveClass("text-yellow-800", "dark:text-yellow-400");
      expect(heading).not.toHaveClass("text-yellow-400");
      const body = screen.getByText(/limitedData/i);
      expect(body).toHaveClass("text-gray-700", "dark:text-gray-300");
      expect(body).not.toHaveClass("text-gray-300");
      const banner = heading.closest("div")?.parentElement?.parentElement;
      expect(banner).toHaveClass("bg-yellow-50", "dark:bg-yellow-900/20");
      expect(banner).not.toHaveClass("bg-yellow-900/20");
    });

    it("沒有 onSync 時不應該顯示同步按鈕", () => {
      render(<ChartDataLimitedBanner currentDays={3} minDays={7} />);
      expect(screen.queryByRole("button")).not.toBeInTheDocument();
    });

    it("有 onSync 且非 syncing 時應該顯示 syncNow", () => {
      const onSync = jest.fn();
      render(<ChartDataLimitedBanner currentDays={3} minDays={7} onSync={onSync} />);
      expect(screen.getByText("syncNow")).toBeInTheDocument();
      expect(screen.getByRole("button")).not.toBeDisabled();
      // ACD：白字疊 yellow-600 約 2.9:1，改 yellow-700（兩主題）
      expect(screen.getByRole("button")).toHaveClass(
        "bg-yellow-700",
        "hover:bg-yellow-800",
        "text-white"
      );
      expect(screen.getByRole("button")).not.toHaveClass("bg-yellow-600");
    });

    it("isSyncing=true 時應該顯示 syncing 並且按鈕 disabled", () => {
      const onSync = jest.fn();
      render(<ChartDataLimitedBanner currentDays={3} minDays={7} onSync={onSync} isSyncing />);
      const btn = screen.getByRole("button");
      expect(btn).toBeDisabled();
      expect(screen.getByText("syncing")).toBeInTheDocument();
    });

    it("點擊同步按鈕時應該呼叫 onSync", async () => {
      const onSync = jest.fn();
      const user = userEvent.setup();
      render(<ChartDataLimitedBanner currentDays={3} minDays={7} onSync={onSync} />);
      await user.click(screen.getByRole("button"));
      expect(onSync).toHaveBeenCalledTimes(1);
    });
  });
});
