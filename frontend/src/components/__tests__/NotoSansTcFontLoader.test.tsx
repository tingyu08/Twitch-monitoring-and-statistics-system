import { render, waitFor } from "@testing-library/react";

import { NotoSansTcFontLoader } from "../NotoSansTcFontLoader";

jest.mock("@/lib/noto-sans-tc-font", () => ({
  notoSansTC: { variable: "noto-variable-class" },
}));

describe("NotoSansTcFontLoader", () => {
  afterEach(() => {
    document.documentElement.classList.remove("noto-variable-class");
  });

  it("hydration 後動態載入字型模組並把 variable class 加到 html", async () => {
    render(<NotoSansTcFontLoader />);
    await waitFor(() => {
      expect(document.documentElement.classList.contains("noto-variable-class")).toBe(true);
    });
  });
});
