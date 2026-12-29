import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { ReachCard } from "./ReachCard";
it("requires first-use confirmation before enabling", async () => {
  const update = vi.fn().mockResolvedValue(undefined);
  render(
    <ReachCard
      team="研发"
      state={{
        daily_remaining: 9,
        monthly_remaining: 99,
        consent: false,
        active: false,
      }}
      update={update}
    />,
  );
  fireEvent.click(screen.getByText("开启"));
  expect(update).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("确认开启"));
  await waitFor(() => expect(update).toHaveBeenCalledWith(true));
});
