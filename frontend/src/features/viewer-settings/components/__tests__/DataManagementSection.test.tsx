/**
 * 第 6 輪審查 ABM：下載中停用匯出/下載按鈕，防連點。
 * ABZ：下載中按鈕文字改 downloading（180 秒長下載要有進行中提示）。
 * ACP：busy 改 aria-disabled 保留焦點（原生 disabled 掉焦點到 body）。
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
});
