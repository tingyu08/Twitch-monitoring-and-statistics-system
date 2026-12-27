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
