import { Suspense, lazy } from "react";
import { render, screen } from "@testing-library/react";

import { SectionErrorBoundary } from "../SectionErrorBoundary";
import { reportClientError } from "@/lib/report-client-error";

jest.mock("@/lib/report-client-error", () => ({
  reportClientError: jest.fn(),
}));

const mockReport = reportClientError as jest.Mock;

function Thrower(): never {
  throw new Error("Loading chunk 123 failed");
}

// 第 6 輪審查 ABX：next/dynamic 只有 React.lazy+Suspense、無 error
// boundary，chunk 失敗原本冒泡整頁 error.tsx。局部 boundary 須接住
// render throw 與 lazy rejection、顯示 fallback、回報帶 section，
// 且不影響 boundary 外的兄弟內容。
describe("SectionErrorBoundary (ABX)", () => {
  let consoleError: jest.SpyInstance;

  beforeEach(() => {
    mockReport.mockClear();
    // React 會 console.error 記錄 boundary 接住的錯誤，測試中抑制
    consoleError = jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleError.mockRestore();
  });

  it("正常時透傳 children、不回報", () => {
    render(
      <SectionErrorBoundary section="heatmap" fallback={<div>fallback</div>}>
        <div>chart</div>
      </SectionErrorBoundary>
    );
    expect(screen.getByText("chart")).toBeInTheDocument();
    expect(screen.queryByText("fallback")).not.toBeInTheDocument();
    expect(mockReport).not.toHaveBeenCalled();
  });

  it("子元件 throw 時顯示 fallback、兄弟內容不受影響、回報帶 section", () => {
    render(
      <div>
        <div>sibling</div>
        <SectionErrorBoundary section="heatmap" fallback={<div>fallback</div>}>
          <Thrower />
        </SectionErrorBoundary>
      </div>
    );
    expect(screen.getByText("fallback")).toBeInTheDocument();
    expect(screen.getByText("sibling")).toBeInTheDocument();
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][0]).toBeInstanceOf(Error);
    expect(mockReport.mock.calls[0][1]).toBe("locale");
    expect(mockReport.mock.calls[0][2]).toBe("heatmap");
  });

  it('boundary="global" 時回報分類為 global（ConsentBanner 用）', () => {
    const { container } = render(
      <SectionErrorBoundary section="consent-banner" boundary="global" fallback={null}>
        <Thrower />
      </SectionErrorBoundary>
    );
    expect(container).toBeEmptyDOMElement();
    expect(mockReport.mock.calls[0][1]).toBe("global");
    expect(mockReport.mock.calls[0][2]).toBe("consent-banner");
  });

  it("真的 React.lazy rejection（chunk 載入失敗）也被接住", async () => {
    // 不 mock next/dynamic：lazy loader 直接 reject，模擬部署後舊
    // chunk 404。先顯示 Suspense fallback，reject 後換 boundary fallback。
    const LazyChart = lazy(() =>
      Promise.reject(new Error("Failed to fetch dynamically imported module"))
    );
    render(
      <SectionErrorBoundary section="timeseries" fallback={<div>chunk-fallback</div>}>
        <Suspense fallback={<div>loading</div>}>
          <LazyChart />
        </Suspense>
      </SectionErrorBoundary>
    );
    expect(await screen.findByText("chunk-fallback")).toBeInTheDocument();
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][2]).toBe("timeseries");
  });
});
