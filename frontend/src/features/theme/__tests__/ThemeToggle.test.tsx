import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeToggle, ThemeToggleSimple } from "../ThemeToggle";

jest.mock("next-intl", () => ({
  useTranslations: () => (key: string, values?: { label?: string }) =>
    values?.label ? `${key}:${values.label}` : key,
}));

const mockUseTheme = jest.fn();

jest.mock("../ThemeProvider", () => ({
  useTheme: () => mockUseTheme(),
}));

describe("ThemeToggle", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("renders all theme options and triggers theme changes", async () => {
    const user = userEvent.setup();
    const setTheme = jest.fn();
    mockUseTheme.mockReturnValue({
      theme: "light",
      resolvedTheme: "light",
      setTheme,
    });

    render(<ThemeToggle showLabel size="lg" />);

    expect(screen.getByRole("button", { name: "switchToTheme:themeLight" }).className).toContain(
      "bg-white"
    );
    // AAG：選取狀態不只靠顏色
    expect(screen.getByRole("button", { name: "switchToTheme:themeLight" })).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    expect(screen.getByRole("button", { name: "switchToTheme:themeDark" })).toHaveAttribute(
      "aria-pressed",
      "false"
    );
    expect(screen.getByText("themeLight")).toBeInTheDocument();
    expect(screen.getByText("themeDark")).toBeInTheDocument();
    expect(screen.getByText("themeSystem")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "switchToTheme:themeDark" }));
    await user.click(screen.getByRole("button", { name: "switchToTheme:themeSystem" }));

    expect(setTheme).toHaveBeenNthCalledWith(1, "dark");
    expect(setTheme).toHaveBeenNthCalledWith(2, "system");
  });

  it("toggles from dark to light in the simple variant", async () => {
    const user = userEvent.setup();
    const setTheme = jest.fn();
    mockUseTheme.mockReturnValue({
      resolvedTheme: "dark",
      setTheme,
    });

    render(<ThemeToggleSimple size="sm" />);

    await user.click(screen.getByRole("button", { name: "switchToLight" }));

    expect(setTheme).toHaveBeenCalledWith("light");
  });

  it("toggles from light to dark in the simple variant", async () => {
    const user = userEvent.setup();
    const setTheme = jest.fn();
    mockUseTheme.mockReturnValue({
      resolvedTheme: "light",
      setTheme,
    });

    render(<ThemeToggleSimple />);

    await user.click(screen.getByRole("button", { name: "switchToDark" }));

    expect(setTheme).toHaveBeenCalledWith("dark");
  });

  it("uses default props when no explicit options are provided", () => {
    const setTheme = jest.fn();
    mockUseTheme.mockReturnValue({
      theme: "system",
      resolvedTheme: "light",
      setTheme,
    });

    render(<ThemeToggle />);

    expect(screen.getByRole("button", { name: "switchToTheme:themeLight" })).toBeInTheDocument();
  });
});
