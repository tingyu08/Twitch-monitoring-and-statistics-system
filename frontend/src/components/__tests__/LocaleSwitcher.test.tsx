import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import LocaleSwitcher, { buildLocaleSwitchTarget } from "../LocaleSwitcher";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}));

const mockReplacePage = jest.fn();
jest.mock("@/lib/reload-page", () => ({
  replacePage: (url: string) => mockReplacePage(url),
}));

let mockPathname = "/zh-TW/dashboard/viewer";
let mockParams: { locale?: string } = { locale: "zh-TW" };

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useParams: () => mockParams,
}));

describe("buildLocaleSwitchTarget", () => {
  it("replaces the locale prefix and keeps query and hash", () => {
    expect(buildLocaleSwitchTarget("/zh-TW/dashboard/viewer", "en", "?a=1", "#top")).toBe(
      "/en/dashboard/viewer?a=1#top"
    );
  });

  it("adds a prefix when the path has none", () => {
    expect(buildLocaleSwitchTarget("/dashboard/viewer", "en", "", "")).toBe("/en/dashboard/viewer");
  });

  it("keeps the default locale prefixed so middleware writes the language cookie", () => {
    // 無前綴路徑只能依舊 cookie/Accept-Language 判定，英文瀏覽器
    // 選繁中會被轉回英文；帶前綴整頁導覽才會寫入 NEXT_LOCALE。
    expect(buildLocaleSwitchTarget("/en/dashboard/viewer", "zh-TW", "", "")).toBe(
      "/zh-TW/dashboard/viewer"
    );
    expect(buildLocaleSwitchTarget("/dashboard/viewer", "zh-TW", "", "")).toBe(
      "/zh-TW/dashboard/viewer"
    );
  });

  it("handles root paths without a trailing slash", () => {
    expect(buildLocaleSwitchTarget("/", "en", "", "")).toBe("/en");
    expect(buildLocaleSwitchTarget("/en", "zh-TW", "?authError=unknown", "")).toBe(
      "/zh-TW?authError=unknown"
    );
    expect(buildLocaleSwitchTarget("/zh-TW", "en", "", "")).toBe("/en");
  });

  it("does not strip a path segment that merely starts with a locale name", () => {
    expect(buildLocaleSwitchTarget("/english", "zh-TW", "", "")).toBe("/zh-TW/english");
  });

  it("keeps a double-slash remainder behind the locale prefix", () => {
    expect(buildLocaleSwitchTarget("/en//host", "zh-TW", "", "")).toBe("/zh-TW//host");
  });
});

describe("LocaleSwitcher", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = "/zh-TW/dashboard/viewer";
    mockParams = { locale: "zh-TW" };
    window.history.replaceState(null, "", "/zh-TW/dashboard/viewer");
  });

  it("renders locale options and uses the current locale from params", () => {
    render(<LocaleSwitcher />);

    expect(screen.getByRole("combobox", { name: "switchLanguage" })).toHaveValue("zh-TW");
    expect(screen.getByRole("option", { name: "繁體中文" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "English" })).toBeInTheDocument();
  });

  it("navigates the whole page to the prefixed path when switching to English", async () => {
    const user = userEvent.setup();
    render(<LocaleSwitcher />);

    await user.selectOptions(screen.getByRole("combobox", { name: "switchLanguage" }), "en");

    expect(mockReplacePage).toHaveBeenCalledWith("/en/dashboard/viewer");
  });

  it("navigates the whole page to the prefixed default locale when switching back", async () => {
    const user = userEvent.setup();
    mockPathname = "/en/dashboard/viewer";
    mockParams = { locale: "en" };
    window.history.replaceState(null, "", "/en/dashboard/viewer?authError=unknown#top");
    render(<LocaleSwitcher />);

    await user.selectOptions(screen.getByRole("combobox", { name: "switchLanguage" }), "zh-TW");

    expect(mockReplacePage).toHaveBeenCalledWith("/zh-TW/dashboard/viewer?authError=unknown#top");
  });

  it("adds a locale prefix when the path has no locale segment", async () => {
    const user = userEvent.setup();
    mockPathname = "/dashboard/viewer";
    mockParams = {};
    window.history.replaceState(null, "", "/dashboard/viewer");

    render(<LocaleSwitcher />);

    expect(screen.getByRole("combobox", { name: "switchLanguage" })).toHaveValue("zh-TW");

    await user.selectOptions(screen.getByRole("combobox", { name: "switchLanguage" }), "en");

    expect(mockReplacePage).toHaveBeenCalledWith("/en/dashboard/viewer");
  });
});
