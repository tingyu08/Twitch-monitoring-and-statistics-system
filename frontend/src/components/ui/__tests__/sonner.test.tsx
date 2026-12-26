/**
 * Toaster（sonner 包裝）真 render 測試：以前逐檔覆蓋基準為 0。
 * mock next-themes 與 sonner 本體，斷言 theme 透傳與預設 system。
 */
import { render } from "@testing-library/react";
import { useTheme } from "next-themes";
import { Toaster as SonnerToaster } from "sonner";

import { Toaster } from "../sonner";

jest.mock("next-themes", () => ({
  useTheme: jest.fn(),
}));

jest.mock("sonner", () => ({
  Toaster: jest.fn(() => null),
}));

const mockUseTheme = useTheme as jest.MockedFunction<typeof useTheme>;
const mockSonner = SonnerToaster as unknown as jest.Mock;

describe("Toaster", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("theme 未定時預設 system", () => {
    mockUseTheme.mockReturnValue({} as ReturnType<typeof useTheme>);
    render(<Toaster />);
    expect(mockSonner.mock.calls[0][0]).toMatchObject({ theme: "system" });
  });

  it("透傳目前 theme 與 toast classNames", () => {
    mockUseTheme.mockReturnValue({ theme: "dark" } as ReturnType<typeof useTheme>);
    render(<Toaster />);
    const props = mockSonner.mock.calls[0][0] as {
      theme: string;
      toastOptions: { classNames: Record<string, string> };
    };
    expect(props.theme).toBe("dark");
    expect(props.toastOptions.classNames.toast).toContain("group toast");
    expect(props.toastOptions.classNames.description).toContain("group-[.toast]:text-gray-500");
  });
});
