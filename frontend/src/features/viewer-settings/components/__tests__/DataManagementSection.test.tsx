/**
 * 下載中停用匯出/下載按鈕，防連點。
 * 下載中按鈕文字改 downloading（180 秒長下載要有進行中提示）。
 * busy 改 aria-disabled 保留焦點（原生 disabled 掉焦點到 body）。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { DataManagementSection } from "../DataManagementSection";

function renderSection(overrides: Partial<Parameters<typeof DataManagementSection>[0]> = {}) {
  const props = {
    exportStatus: { isExporting: false, jobId: "job-1", downloadReady: true },
    isDownloading: false,
    onExport: jest.fn(),
    onDownload: jest.fn(),
    onLogout: jest.fn(),
    deletionStatus: { hasPendingDeletion: false },
    deletionStatusError: false,
    onRetryLoad: jest.fn(),
    retryingLoad: false,
    onRequestDelete: jest.fn(),
    ...overrides,
  };
  render(<DataManagementSection {...props} />);
  return props;
}

// 沿用既有匯出檔時，下載鈕旁要標明是舊檔與何時能重新產生
describe("DataManagementSection reused export note", () => {
  const NOTE = "settings.dataManagement.exportReusedNote";

  it("shows the note with the expiry formatted in the active locale", () => {
    const localeSpy = jest.spyOn(Date.prototype, "toLocaleString");
    renderSection({
      exportStatus: {
        isExporting: false,
        jobId: "job-1",
        downloadReady: true,
        reusedUntil: "2026-12-30T06:03:00.000Z",
      },
    });
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(localeSpy).toHaveBeenCalledWith("en", { dateStyle: "medium", timeStyle: "short" });
    localeSpy.mockRestore();
  });

  it("hides the note for a freshly generated export", () => {
    renderSection();
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });

  it.each([null, "not-a-date"])("hides the note when the expiry is %s", (reusedUntil) => {
    renderSection({
      exportStatus: { isExporting: false, jobId: "job-1", downloadReady: true, reusedUntil },
    });
    expect(screen.queryByText(NOTE)).not.toBeInTheDocument();
  });
});

describe("DataManagementSection download button (ABM)", () => {
  it("shows downloading copy and aria-disables the button while a download is in flight", () => {
    const props = renderSection({ isDownloading: true });
    const button = screen.getByRole("button", {
      name: "settings.dataManagement.downloading",
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(props.onDownload).not.toHaveBeenCalled();
    expect(props.onExport).not.toHaveBeenCalled();
  });

  it("aria-disables the button while exporting and ignores clicks", () => {
    const props = renderSection({
      exportStatus: { isExporting: true, jobId: "job-1", downloadReady: false },
    });
    const button = screen.getByRole("button", {
      name: "settings.dataManagement.exporting",
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button);
    expect(props.onExport).not.toHaveBeenCalled();
    expect(props.onDownload).not.toHaveBeenCalled();
  });

  it("keeps the download button enabled when idle", () => {
    const props = renderSection();
    const button = screen.getByRole("button", {
      name: "📥 settings.dataManagement.download",
    });
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute("aria-disabled");
    fireEvent.click(button);
    expect(props.onDownload).toHaveBeenCalledTimes(1);
  });
  // 長按 Enter repeat 擋 keydown——guard 只擋 busy 期間，完成後
  // repeat 會自動觸發下一步（匯出→下載、下載→重複下載）。jsdom 的
  // fireEvent.keyDown 不產生 click，故斷言 preventDefault 回傳值。
  it("blocks Enter key repeat on the export/download button", () => {
    renderSection();
    const download = screen.getByRole("button", {
      name: "📥 settings.dataManagement.download",
    });
    expect(fireEvent.keyDown(download, { key: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(download, { key: "Enter", repeat: false })).toBe(true);
    expect(fireEvent.keyDown(download, { key: " ", repeat: true })).toBe(true);
  });

  it("blocks Enter key repeat before export starts", () => {
    renderSection({
      exportStatus: { isExporting: false, downloadReady: false },
    });
    const button = screen.getByRole("button", {
      name: "📤 settings.dataManagement.exportButton",
    });
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
  });

  // pending/送出中刪除鈕 aria-disabled+guard（成功後焦點還給本鈕
  // 不再被 refresh 的 pending 原生 disabled 掉焦點；送出中擋重開對話框）；
  // 狀態未載入維持原生 disabled。pending 時 describedby 指向橫幅說明。
  it("aria-disables the delete button while deletion is pending", () => {
    const props = renderSection({ deletionStatus: { hasPendingDeletion: true } });
    const button = screen.getByRole("button", {
      name: "🗑️ settings.dataManagement.deleteButton",
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    expect(button).toHaveAttribute("aria-describedby", "pending-deletion-message");
    fireEvent.click(button);
    expect(props.onRequestDelete).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
  });

  it("aria-disables the delete button while a deletion action is in flight", () => {
    const props = renderSection({ deletionActionInFlight: true });
    const button = screen.getByRole("button", {
      name: "🗑️ settings.dataManagement.deleteButton",
    });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).not.toBeDisabled();
    fireEvent.click(button);
    expect(props.onRequestDelete).not.toHaveBeenCalled();
  });

  it("keeps the delete button natively disabled before status loads", () => {
    renderSection({ deletionStatus: null });
    const button = screen.getByRole("button", {
      name: "🗑️ settings.dataManagement.deleteButton",
    });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAttribute("aria-disabled");
  });
});
