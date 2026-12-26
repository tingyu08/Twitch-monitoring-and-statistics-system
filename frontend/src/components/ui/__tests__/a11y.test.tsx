/**
 * 自動無障礙檢查。
 *
 * 以 axe-core 對關鍵共用元件跑 WCAG 規則（jsdom 內執行，color-contrast
 * 因 jsdom 無版面計算會被 axe 自動標 incomplete 而非 violation，色對比
 * 仍靠人工/視覺回歸）。負向案例證明 axe 真的抓得到問題，不是假綠：
 * 無 label 的 input 必須被報 label violation。
 */
import { render } from "@testing-library/react";
import axe from "axe-core";

import { DeleteAccountModal } from "@/features/viewer-settings/components/DeleteAccountModal";
import { PrivacyToggleRow } from "@/features/viewer-settings/components/PrivacyToggleRow";
import { SaveTemplateDialog } from "@/features/streamer-dashboard/components/SaveTemplateDialog";
import { DateRangePicker } from "@/features/viewer-dashboard/components/DateRangePicker";
import LocaleSwitcher from "@/components/LocaleSwitcher";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
  usePathname: () => "/zh-TW/dashboard",
  useParams: () => ({ locale: "zh-TW" }),
}));

import { DialogPanel } from "../DialogPanel";

async function violationsOf(container: HTMLElement) {
  const results = await axe.run(container, {
    // jsdom 無版面，contrast 無法判定；其餘規則照跑
    rules: { "color-contrast": { enabled: false } },
  });
  return results.violations;
}

describe("axe 無障礙檢查", () => {
  it("DialogPanel（含標籤與按鈕）無 axe violation", async () => {
    const { container } = render(
      <DialogPanel ariaLabel="設定對話框" onClose={jest.fn()}>
        <label htmlFor="a11y-name">名稱</label>
        <input id="a11y-name" type="text" />
        <button type="button">儲存</button>
        <button type="button">取消</button>
      </DialogPanel>
    );
    expect(await violationsOf(container)).toEqual([]);
  });

  it("DeleteAccountModal（真元件）無 axe violation", async () => {
    const { container } = render(
      <DeleteAccountModal
        showDeleteModal
        deletionActionInFlight={false}
        onClose={jest.fn()}
        onConfirmDelete={jest.fn()}
      />
    );
    expect(await violationsOf(container)).toEqual([]);
  });

  it("PrivacyToggleRow（switch + 說明關聯）無 axe violation", async () => {
    const { container } = render(
      <PrivacyToggleRow
        label="暫停資料收集"
        description="暫停後不再記錄觀看與訊息資料"
        checked={false}
        disabled={false}
        onToggle={jest.fn()}
      />
    );
    expect(await violationsOf(container)).toEqual([]);
  });

  it("SaveTemplateDialog（輸入框與按鈕）無 axe violation", async () => {
    const { container } = render(
      <SaveTemplateDialog
        showSaveTemplateDialog
        newTemplateName="晚間開台"
        isTitleBlank={false}
        isGameUnselected={false}
        isTagPending={false}
        templateActionLoading={false}
        onNewTemplateNameChange={jest.fn()}
        onClose={jest.fn()}
        onCreateTemplate={jest.fn()}
      />
    );
    expect(await violationsOf(container)).toEqual([]);
  });

  it("DateRangePicker（日期範圍觸發鈕）無 axe violation", async () => {
    const { container } = render(<DateRangePicker onRangeSelect={jest.fn()} />);
    expect(await violationsOf(container)).toEqual([]);
  });

  it("LocaleSwitcher（語言 select）無 axe violation", async () => {
    const { container } = render(<LocaleSwitcher />);
    expect(await violationsOf(container)).toEqual([]);
  });

  it("負向案例：無 label 的 input 被 axe 抓到（證明非假綠）", async () => {
    const { container } = render(
      <div>
        <input type="text" />
        <button type="button" />
      </div>
    );
    const violations = await violationsOf(container);
    const ids = violations.map((v) => v.id);
    expect(ids).toContain("label");
    expect(ids).toContain("button-name");
  });
});
