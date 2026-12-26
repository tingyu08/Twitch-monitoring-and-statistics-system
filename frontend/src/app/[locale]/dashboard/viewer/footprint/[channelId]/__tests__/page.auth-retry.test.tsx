import React, { Profiler } from "react";
import { act, render, screen } from "@testing-library/react";

import { AuthProvider } from "@/features/auth/AuthContext";
import { HttpClientError } from "@/lib/api/httpClient";
import { getLifetimeStats } from "@/lib/api/lifetime-stats";

import ViewerFootprintPage from "../page";

// ACQ（ACL 殘餘）：authUnknown 重試成功那一幀，user 已是 viewer 但
// footprint effect 還沒跑 setLoading(true)、stats 仍 null，舊 render
// 順序落入「無資料」閃一幀。RTL rerender 會 flush effect，事後斷言
// 看不到那一幀；改用真 AuthProvider 走事故路徑，並以 Profiler
// onRender 在 commit 時（passive effect 前）快照 DOM 文字，斷言
// 任一 commit 都不含 channel.noData。正向對照：快照須先出現重試
// 文案、解析後須出現 common.loading，Profiler 沒觸發不會假綠。

jest.mock("next/dynamic", () => () => {
  const PendingDynamic = () => null;
  return PendingDynamic;
});
jest.mock("next-intl", () => {
  const t = (key: string) => key;
  return { useTranslations: () => t };
});
jest.mock("next/navigation", () => ({
  useParams: () => ({ channelId: "c1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/api/auth", () => ({
  captureAuthEpoch: jest.fn(() => 0),
  getMe: jest.fn(),
  isAuthEpochCurrent: jest.fn(() => true),
  logout: jest.fn(),
  isStreamer: (user: { role: string }) => user.role === "streamer",
  isViewer: (user: { role: string; viewerId?: string }) =>
    user.role === "viewer" || (user.role === "streamer" && !!user.viewerId),
}));
jest.mock("@/hooks/useExtensionSync", () => ({
  useExtensionSync: jest.fn(),
}));
jest.mock("@/lib/api/lifetime-stats", () => ({
  getLifetimeStats: jest.fn(),
}));
jest.mock("@/lib/api/dashboard-layout", () => ({
  getDashboardLayout: jest.fn(async () => null),
}));

const mockGetMe = require("@/lib/api/auth").getMe as jest.Mock;
const mockGetLifetimeStats = getLifetimeStats as jest.Mock;

describe("ViewerFootprintPage auth-unknown retry (ACQ)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("重試成功到資料載入間不閃「無資料」", async () => {
    // getMe 503 四次（初次＋三次退避）→ authUnknown；15 秒後背景
    // 重試成功解析成 viewer。stats 保持 pending，停在載入中。
    for (let i = 0; i < 4; i += 1) {
      mockGetMe.mockRejectedValueOnce(new HttpClientError("unavailable", 503));
    }
    mockGetMe.mockResolvedValueOnce({
      role: "viewer",
      viewerId: "v1",
      twitchUserId: "9",
      displayName: "V",
    });
    mockGetLifetimeStats.mockImplementation(() => new Promise(() => {}));

    const snapshots: string[] = [];
    render(
      <Profiler
        id="footprint"
        onRender={() => {
          snapshots.push(document.body.textContent ?? "");
        }}
      >
        <AuthProvider>
          <ViewerFootprintPage />
        </AuthProvider>
      </Profiler>
    );

    await act(async () => {});
    for (const delay of [1000, 2000, 4000]) {
      await act(async () => {
        jest.advanceTimersByTime(delay);
      });
    }
    await act(async () => {});

    expect(mockGetMe).toHaveBeenCalledTimes(4);
    expect(screen.getByText("common.authUnknownRetry")).toBeInTheDocument();
    // 正向對照一：快照確實記錄到 authUnknown 期間的 commit
    expect(snapshots.some((text) => text.includes("common.authUnknownRetry"))).toBe(true);
    expect(mockGetLifetimeStats).not.toHaveBeenCalled();

    await act(async () => {
      jest.advanceTimersByTime(15000);
    });
    await act(async () => {});

    expect(mockGetMe).toHaveBeenCalledTimes(5);
    expect(mockGetLifetimeStats).toHaveBeenCalledWith("v1", "c1");
    // 正向對照二：解析後進入載入中
    expect(screen.getByText("common.loading")).toBeInTheDocument();
    expect(snapshots.some((text) => text.includes("common.loading"))).toBe(true);
    // 主鎖：全程任一 commit 都不得出現「無資料」
    expect(snapshots.filter((text) => text.includes("channel.noData"))).toEqual([]);
  });
});
