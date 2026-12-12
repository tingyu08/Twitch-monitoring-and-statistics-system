import { act, render } from "@testing-library/react";
import { toast } from "sonner";

import { EXTENSION_STALE_TOAST_ID, ExtensionStaleNotice } from "../ExtensionStaleNotice";

jest.mock("sonner", () => ({
  toast: { warning: jest.fn() },
}));

// 第 6 輪審查 DH：content script 回報 extension 失效時提示重新整理
describe("ExtensionStaleNotice", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function postFromPage(data: unknown, origin = window.location.origin): void {
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data, origin, source: window }));
    });
  }

  it("shows a deduplicated refresh toast on BMAD_EXTENSION_STALE", () => {
    render(<ExtensionStaleNotice />);

    postFromPage({ type: "BMAD_EXTENSION_STALE" });

    expect(toast.warning).toHaveBeenCalledWith(
      "extensionStale",
      expect.objectContaining({
        id: EXTENSION_STALE_TOAST_ID,
        action: expect.objectContaining({ label: "extensionStaleRefresh" }),
      })
    );
  });

  it("ignores other message types and cross-origin messages", () => {
    render(<ExtensionStaleNotice />);

    postFromPage({ type: "BMAD_EXTENSION_READY" });
    postFromPage({ type: "BMAD_EXTENSION_STALE" }, "https://evil.example");

    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("stops listening after unmount", () => {
    const { unmount } = render(<ExtensionStaleNotice />);
    unmount();

    postFromPage({ type: "BMAD_EXTENSION_STALE" });
    expect(toast.warning).not.toHaveBeenCalled();
  });
});
