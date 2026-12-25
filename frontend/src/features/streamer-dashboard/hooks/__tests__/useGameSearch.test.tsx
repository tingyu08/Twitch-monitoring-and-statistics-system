/**
 * 第 6 輪審查 VX（QUA-8）：useGameSearch 自 StreamSettingsEditor
 * 拆出後的 debounce 單元測試，鎖住拆分前行為：連續輸入只搜尋
 * 最後一次、少於 2 字不搜尋。
 */
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useGameSearch } from "../useGameSearch";
import { searchStreamGames } from "@/lib/api/streamer";

jest.mock("@/lib/api/streamer", () => ({
  searchStreamGames: jest.fn(),
}));

function setup(initialQuery: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(({ q }: { q: string }) => useGameSearch(q, true), {
    wrapper,
    initialProps: { q: initialQuery },
  });
}

describe("useGameSearch (VX)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    (searchStreamGames as jest.Mock).mockResolvedValue([
      { id: "1", name: "Game", boxArtUrl: "" },
    ]);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("debounces rapid input into a single search for the last query", async () => {
    const { rerender } = setup("ga");
    rerender({ q: "gam" });
    rerender({ q: "game" });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(300);
    });

    expect(searchStreamGames).toHaveBeenCalledTimes(1);
    expect(searchStreamGames).toHaveBeenCalledWith("game", expect.anything());
  });

  it("does not search for queries shorter than 2 characters", async () => {
    setup("g");

    await act(async () => {
      await jest.advanceTimersByTimeAsync(300);
    });

    expect(searchStreamGames).not.toHaveBeenCalled();
  });
});
