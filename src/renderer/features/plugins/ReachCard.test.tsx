import {
  act,
  renderHook,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { useReachCatalog, ReachCard } from "./ReachCard";
const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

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

it("shows the safe rejection and clears it on retry", async () => {
  const message = "登录状态已过期，请重新登录账号";
  const update = vi
    .fn()
    .mockRejectedValueOnce(message)
    .mockResolvedValue(undefined);
  render(
    <ReachCard
      team="研发"
      state={{
        daily_remaining: 1,
        monthly_remaining: 9,
        active: false,
        consent: false,
      }}
      update={update}
    />,
  );
  fireEvent.click(screen.getByText("开启"));
  fireEvent.click(screen.getByText("确认开启"));
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  fireEvent.click(screen.getByText("确认开启"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("rejects missing generations before invoking Tauri", async () => {
  invoke.mockClear();
  const { result } = renderHook(() => useReachCatalog());
  await expect(result.current.toggle("team", true)).rejects.toThrow("登录");
  expect(invoke).not.toHaveBeenCalled();
});

it("keeps internal errors out of the UI and log, and clears on cancel", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    render(
      <ReachCard
        team="研发"
        state={{
          daily_remaining: 1,
          monthly_remaining: 9,
          active: false,
          consent: false,
        }}
        update={vi.fn().mockRejectedValue(new Error("Bearer SECRET"))}
      />,
    );
    fireEvent.click(screen.getByText("开启"));
    fireEvent.click(screen.getByText("确认开启"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "设置失败，请刷新授权",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SECRET");
    fireEvent.click(screen.getByText("取消"));
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    warn.mockRestore();
  }
});

it("never reloads an old account when a toggle finishes after a change", async () => {
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  invoke
    .mockReset()
    .mockImplementation((cmd, args) =>
      cmd === "cmd_reach_toggle"
        ? pending
        : Promise.resolve([{ team_id: String(args.generation) }]),
    );
  const { result, rerender } = renderHook((g: number) => useReachCatalog(g), {
    initialProps: 1,
  });
  await waitFor(() => expect(result.current.rows[0]?.team_id).toBe("1"));
  const toggle = result.current.toggle("1", true);
  expect(invoke).toHaveBeenCalledWith("cmd_reach_toggle", {
    generation: 1,
    teamId: "1",
    active: true,
  });
  rerender(2);
  await waitFor(() => expect(result.current.rows[0]?.team_id).toBe("2"));
  await act(async () => {
    complete();
    await toggle;
  });
  expect(result.current.rows[0]?.team_id).toBe("2");
  expect(invoke).toHaveBeenLastCalledWith("cmd_reach_catalog", {
    generation: 2,
  });
});
