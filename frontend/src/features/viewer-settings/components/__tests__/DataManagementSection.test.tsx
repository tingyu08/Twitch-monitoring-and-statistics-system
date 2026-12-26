/**
 * 第 6 輪審查 ABM：下載中停用匯出/下載按鈕，防連點。
 * ABZ：下載中按鈕文字改 downloading（180 秒長下載要有進行中提示）。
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
    onRequestDelete: jest.fn(),
    ...overrides,
  };
  render(<DataManagementSection {...props} />);
  return props;
}

describe("DataManagementSection download button (ABM)", () => {
  it("shows downloading copy and disables the button while a download is in flight", () => {
    const props = renderSection({ isDownloading: true });
    const button = screen.getByRole("button", {
      name: "settings.dataManagement.downloading",
    });
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(props.onDownload).not.toHaveBeenCalled();
  });

  it("keeps the download button enabled when idle", () => {
    const props = renderSection();
    const button = screen.getByRole("button", {
      name: "📥 settings.dataManagement.download",
    });
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(props.onDownload).toHaveBeenCalledTimes(1);
  });
});
