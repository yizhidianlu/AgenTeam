import {
  within,
  act,
  renderHook,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { it, expect, vi } from "vitest";
import { useReachCatalog, ReachCard } from "./ReachCard";
import { i18n } from "@/i18n";
import { beforeEach } from "vitest";
beforeEach(async () => {
  await i18n.changeLanguage("zh-CN");
});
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
  fireEvent.click(screen.getByRole("switch"));
  expect(screen.getByText("未启用 · 今日 9 · 本月 99")).toBeVisible();
  expect(
    screen.getByRole("dialog", { name: "开启 Agent Reach Cloud" }),
  ).toHaveTextContent(/计费组织.*研发当前可用额度今日 9 次 · 本月 99 次/);
  expect(screen.getByText(/仅桌面端直聊/)).toBeVisible();
  fireEvent.click(screen.getByText("取消"));
  fireEvent.click(screen.getByRole("switch"));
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
  fireEvent.click(screen.getByRole("switch"));
  fireEvent.click(screen.getByText("确认开启"));
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByText("重试")).toBeVisible();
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
    fireEvent.click(screen.getByRole("switch"));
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

const state = {
  active: false,
  consent: true,
  daily_remaining: 9,
  monthly_remaining: 99,
};
it.each([true, false])(
  "toggles directly and locks pending controls (active %s)",
  async (active) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const update = vi.fn(() => promise);
    render(
      <ReachCard team="研发" state={{ ...state, active }} update={update} />,
    );
    if (active)
      expect(screen.getByText("已启用 · 今日 9 · 本月 99")).toBeVisible();
    const control = screen.getByRole("switch");
    fireEvent.keyDown(control, { key: "Enter" });
    fireEvent.click(control);
    expect(control).toBeDisabled();
    expect(document.querySelector(".animate-spin")).toBeTruthy();
    fireEvent.click(control);
    expect(update).toHaveBeenCalledExactlyOnceWith(!active);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => resolve());
  },
);

it("keeps drawer in sync on failure and refresh, restores focus and handles keyboard", async () => {
  const refresh = vi.fn().mockResolvedValue(undefined);
  render(
    <ReachCard
      team="研发"
      state={state}
      update={vi.fn().mockRejectedValue("网络出口受限")}
      refresh={refresh}
    />,
  );
  const card = screen.getByRole("button", { name: /Agent Reach Cloud/ });
  expect(card.tabIndex).toBe(0);
  fireEvent.click(screen.getByRole("switch"));
  await screen.findByText("重试");
  fireEvent.click(card);
  const drawer = screen.getByRole("dialog");
  expect(drawer).toContainElement(document.activeElement as HTMLElement);
  expect(drawer).toHaveTextContent("99 次");
  fireEvent.click(within(drawer).getByText("刷新授权"));
  await waitFor(() => expect(within(drawer).getByRole("switch")).toBeEnabled());
  fireEvent.click(within(drawer).getByRole("switch"));
  await within(drawer).findByText("网络出口受限");
  fireEvent.click(within(drawer).getByText("重试"));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  expect(drawer).toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(card).toHaveFocus();
  fireEvent.keyDown(card, { key: "Enter" });
  fireEvent.mouseDown(screen.getByRole("dialog").parentElement!);
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.keyDown(card, { key: " " });
  fireEvent.click(within(screen.getByRole("dialog")).getByLabelText(/关闭/));
  fireEvent.click(screen.getByRole("switch"));
  fireEvent.click(await screen.findByText("重试"));
  await waitFor(() => expect(screen.getByLabelText("刷新授权")).toBeEnabled());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("dismisses the confirmation before the drawer", async () => {
  render(
    <ReachCard
      team="研发"
      state={{ ...state, consent: false }}
      update={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByText("Agent Reach Cloud"));
  const drawer = screen.getByRole("dialog");
  fireEvent.click(within(drawer).getByRole("switch"));
  expect(screen.getAllByRole("dialog")).toHaveLength(2);
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("dialog")).toBe(drawer);
});
