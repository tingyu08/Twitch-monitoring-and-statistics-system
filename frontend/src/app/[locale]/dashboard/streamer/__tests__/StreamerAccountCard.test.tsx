import { render, screen } from "@testing-library/react";

import { StreamerAccountCard } from "../StreamerAccountCard";

// ACR：頻道連結淺 hover purple-500 卡上 3.65、深 purple-400 3.06
// 皆不過 AA，改 hover purple-700／深 purple-300、深 hover purple-200。
describe("StreamerAccountCard", () => {
  it("頻道連結對比 token", () => {
    render(
      <StreamerAccountCard
        t={(key) => key}
        user={
          {
            displayName: "Name",
            twitchUserId: "1",
            streamerId: "2",
            channelUrl: "https://twitch.tv/name",
          } as never
        }
      />
    );
    const link = screen.getByRole("link");
    expect(link).toHaveClass(
      "text-purple-600",
      "dark:text-purple-300",
      "hover:text-purple-700",
      "dark:hover:text-purple-200"
    );
    expect(link).not.toHaveClass("dark:text-purple-400");
    expect(link).not.toHaveClass("hover:text-purple-500");
  });
});
