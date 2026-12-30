import { render, screen } from "@testing-library/react";

import { ChannelProfileHeader } from "../ChannelProfileHeader";

type Channel = React.ComponentProps<typeof ChannelProfileHeader>["channel"];

function channel(overrides: Partial<Channel>): Channel {
  return {
    id: "ch1",
    name: "somechannel",
    displayName: "SomeChannel",
    avatarUrl: "",
    isLive: false,
    ...overrides,
  } as Channel;
}

describe("ChannelProfileHeader 刪帳頻道", () => {
  it("已匿名化頻道不顯示 @名稱與 Twitch 外連", () => {
    render(
      <ChannelProfileHeader
        t={(key) => key}
        channel={channel({ name: "已刪除頻道", displayName: "已刪除頻道" })}
        onViewFootprint={() => {}}
      />
    );
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("已刪除頻道");
    expect(screen.queryByText("@已刪除頻道")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("一般頻道顯示 @名稱與 Twitch 外連", () => {
    render(
      <ChannelProfileHeader t={(key) => key} channel={channel({})} onViewFootprint={() => {}} />
    );
    expect(screen.getByText("@somechannel")).toBeInTheDocument();
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://twitch.tv/somechannel");
  });
});

// 實際尺寸由 e2e/viewer-stats.spec.ts 驗證，這裡鎖必要條件
describe("ChannelProfileHeader 長頻道名", () => {
  it("頭像不被擠窄，名稱可換行", () => {
    render(
      <ChannelProfileHeader
        t={(key) => key}
        channel={channel({ name: "w".repeat(25), displayName: "W".repeat(25) })}
        onViewFootprint={() => {}}
      />
    );
    expect(screen.getByRole("img").parentElement).toHaveClass("shrink-0");
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading).toHaveClass("flex-wrap", "wrap-anywhere");
    // WebKit 只靠 wrap-anywhere 不會把 @名稱縮到比整串窄，兩層都要 min-w-0
    expect(heading.parentElement).toHaveClass("min-w-0");
    const handle = screen.getByText(`@${"w".repeat(25)}`);
    expect(handle).toHaveClass("min-w-0");
    expect(handle.childNodes).toHaveLength(1);
  });
});
