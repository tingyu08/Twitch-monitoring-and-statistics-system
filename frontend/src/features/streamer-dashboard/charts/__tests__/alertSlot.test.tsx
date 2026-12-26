import { render, screen } from "@testing-library/react";

import { claimAlertSlot, claimPriorityAlertSlot } from "../alertSlot";

// ACJ：槽位語意單獨測（元件層重掛會遮住 cleanup 殘留等問題）。
// 每案 unmount 釋放模組層 holder，避免漏到下一案。
describe("alertSlot", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("同節點 ref 關閉後 role 消失（cleanup 移除，不殘留到正常內容）", () => {
    const { rerender, unmount } = render(<div ref={claimAlertSlot}>錯誤</div>);
    expect(screen.getByRole("alert")).toHaveTextContent("錯誤");

    // 同位置同型別 div、只拿掉 ref：React 沿用同一 DOM 節點，
    // cleanup 必須移除 role，否則正常內容殘留 role="alert"。
    rerender(<div>正常內容</div>);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("正常內容")).not.toHaveAttribute("role");
    unmount();
  });

  // ACN：claim 型別放寬 HTMLElement，p 等非 div 元素也可 claim
  // （channel 整頁錯誤 p、rangeError p）
  it("非 div 元素（p）也可 claim", () => {
    const { unmount } = render(<p ref={claimAlertSlot}>整頁錯誤</p>);
    expect(screen.getByRole("alert")).toHaveTextContent("整頁錯誤");
    unmount();
  });

  it("優先 claim 時間窗內搶非優先持有者，舊持有者 role 被移除", () => {
    const { unmount } = render(
      <>
        <div ref={claimAlertSlot}>圖表錯誤</div>
        <div ref={claimPriorityAlertSlot}>摘要錯誤</div>
      </>
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("摘要錯誤");
    expect(screen.getByText("圖表錯誤")).not.toHaveAttribute("role");
    unmount();
  });

  it("非優先 claim 時間窗內不能搶優先持有者", () => {
    const { unmount } = render(
      <>
        <div ref={claimPriorityAlertSlot}>摘要錯誤</div>
        <div ref={claimAlertSlot}>圖表錯誤</div>
      </>
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("摘要錯誤");
    unmount();
  });

  it("逾時間窗後非優先新卡接手優先持有者（獨立後續錯誤仍播報）", () => {
    let now = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const { rerender, unmount } = render(<div ref={claimPriorityAlertSlot}>摘要錯誤</div>);
    expect(screen.getByRole("alert")).toHaveTextContent("摘要錯誤");

    now += 2001;
    rerender(
      <>
        <div ref={claimPriorityAlertSlot}>摘要錯誤</div>
        <div ref={claimAlertSlot}>圖表錯誤</div>
      </>
    );
    const alerts = screen.getAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toHaveTextContent("圖表錯誤");
    unmount();
  });
});
