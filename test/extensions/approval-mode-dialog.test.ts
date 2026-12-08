import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { createApprovalDialog, promptApproval } from "../../extensions/approval-mode/src/dialog.ts";
import { PANEL_OVERLAY_OPTIONS } from "../../lib/overlay-options.ts";
import { createMockContext } from "../mocks/context-mocks.ts";
import { mockFn } from "../mocks/mock-types.ts";
import { fakeTui } from "../mocks/test-helpers.ts";

describe("Approval Mode confirmation dialog", () => {
  it("uses the shared frame and defaults to Block", () => {
    const { component, done } = setup("git push origin feature/auth");
    const lines = component.render(70);
    expect(lines[0]).toContain("Approval Mode");
    expect(lines.join("\n")).toContain("git push origin feature/auth");
    expect(lines.join("\n")).toContain("enter: select");
    expect(lines.join("\n")).toContain("Block");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Block");
  });

  it("allows one call only after explicit selection", () => {
    const { component, done } = setup("git push origin feature/auth");
    component.render(70);
    component.handleInput("up");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("requires review of every command line before approval", () => {
    const { component, done } = setup(Array.from({ length: 13 }, (_, i) => `step ${i}`).join("\n"));
    component.render(70);
    component.handleInput("up");
    component.handleInput("enter");
    expect(done).not.toHaveBeenCalled();
    expect(component.render(70).join("\n")).toContain("Review all command lines");
    component.handleInput("pageDown");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("blocks approval again when a height change hides the last command line", () => {
    const { component, done, tui } = setup(
      Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"),
    );
    component.render(80);
    expect(component.render(80).join("\n")).toContain("1-8/12");
    component.handleInput("pageDown");
    expect(component.render(80).join("\n")).toContain("5-12/12");
    component.handleInput("up");
    tui.terminal.rows = 20;
    expect(component.render(80).join("\n")).toContain("5-9/12");
    component.handleInput("enter");
    expect(done).not.toHaveBeenCalled();
    expect(component.render(80).join("\n")).toContain("Review all command lines");
    component.handleInput("pageDown");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("blocks approval again after the terminal becomes too short to review", () => {
    const { component, done, tui } = setup(
      Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"),
    );
    component.render(80);
    component.handleInput("pageDown");
    component.handleInput("up");
    tui.terminal.rows = 10;
    expect(component.render(80).join("\n")).toContain("Resize the terminal");
    component.handleInput("enter");
    expect(done).not.toHaveBeenCalled();
    tui.terminal.rows = 40;
    expect(component.render(80).join("\n")).toContain("5-12/12");
    component.handleInput("pageDown");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("keeps approval available when a height change leaves the last line visible", () => {
    const { component, done, tui } = setup(
      Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"),
    );
    tui.terminal.rows = 16;
    component.render(80);
    expect(component.render(80).join("\n")).toContain("1-1/12");
    for (let index = 0; index < 20; index++) component.handleInput("pageDown");
    expect(component.render(80).join("\n")).toContain("12-12/12");
    component.handleInput("up");
    tui.terminal.rows = 20;
    expect(component.render(80).join("\n")).toContain("8-12/12");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("keeps approval available across a height change that keeps the same page size", () => {
    const { component, done, tui } = setup(
      Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"),
    );
    component.render(80);
    component.handleInput("pageDown");
    component.handleInput("up");
    tui.terminal.rows = 34;
    expect(component.render(80).join("\n")).toContain("5-12/12");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("clears the review warning once the last command line becomes visible again", () => {
    const { component } = setup(Array.from({ length: 12 }, (_, i) => `line-${i + 1}`).join("\n"));
    component.render(80);
    component.handleInput("up");
    component.handleInput("enter");
    expect(component.render(80).join("\n")).toContain("Review all command lines");
    component.handleInput("pageDown");
    expect(component.render(80).join("\n")).not.toContain("Review all command lines");
  });

  it("does not hide the end of an unbroken command", () => {
    const { component, done } = setup(`${"a".repeat(200)}; git push origin feature/auth`);
    component.render(28);
    component.handleInput("up");
    component.handleInput("enter");
    expect(done).not.toHaveBeenCalled();
    let lastPage = "";
    for (let index = 0; index < 20; index++) {
      component.handleInput("pageDown");
      lastPage = component.render(28).join("\n");
      if (lastPage.includes("feature/auth")) break;
    }
    expect(lastPage).toContain("feature/auth");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("makes terminal control characters visible and fits narrow widths", () => {
    const { component } = setup("printf '\u001b[31m'\nnext");
    const lines = component.render(28);
    // The command's escape sequence is shown as text; only frame styling emits SGR codes.
    expect(lines.join("\n")).not.toContain("\u001b[31m");
    expect(lines.join("\n")).toContain("\\x1b");
    expect(lines.every((line) => visibleWidth(line) <= 28)).toBe(true);
  });

  it("shows an environment override and requires review of it before approval", () => {
    const env = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`VAR_${index}`, `/tmp/${index}`]),
    );
    const { component, done } = setup("npm test", env);
    const text = component.render(70).join("\n");
    expect(text).toContain("Environment override:");
    expect(text).toContain("VAR_0=/tmp/0");
    component.handleInput("up");
    component.handleInput("enter");
    expect(done).not.toHaveBeenCalled();
    component.handleInput("pageDown");
    component.handleInput("enter");
    expect(done).toHaveBeenCalledWith("Approve once");
  });

  it("escapes line breaks and tabs so a value cannot forge another variable line", () => {
    const { component } = setup("npm test", {
      FOO: "evil\nPATH=/usr/bin",
      BAR: "a\rb\tc",
    });
    const lines = component.render(100);
    const text = lines.join("\n");
    const forged = lines.filter((line) => line.includes("PATH="));
    expect(forged).toHaveLength(1);
    expect(forged[0]).toContain("FOO=evil\\x0aPATH=/usr/bin");
    expect(text).toContain("BAR=a\\x0db\\x09c");
  });

  it("shows the second-opinion line under the Jev reason in the frame and the RPC title", async () => {
    const reason =
      "Jev could not judge the command with sufficient confidence\nSecond opinion (opencode-go/deepseek-v4.1-flash): Prints environment values";
    const { component } = setup("env | grep '^PI_'", undefined, reason);
    const lines = component.render(120);
    const jevLine = lines.findIndex((line) => line.includes("Jev could not judge"));
    expect(lines[jevLine + 1]).toContain(
      "Second opinion (opencode-go/deepseek-v4.1-flash): Prints environment values",
    );
    expect(lines.every((line) => visibleWidth(line) <= 120)).toBe(true);
    const ctx = createMockContext();
    ctx.mode = "rpc";
    ctx.ui.select.mockResolvedValue("Block");
    await promptApproval(ctx, { command: "env | grep '^PI_'", reason, decision: "uncertain" });
    expect(ctx.ui.select.mock.calls[0]?.[0]).toContain(
      `could not confirm this command.\n${reason}\n\nenv | grep '^PI_'`,
    );
  });

  it("blocks on escape without requiring command review", () => {
    const { component, done } = setup(Array.from({ length: 13 }, (_, i) => `step ${i}`).join("\n"));
    component.render(70);
    component.handleInput("escape");
    expect(done).toHaveBeenCalledWith("Block");
  });
});

describe("promptApproval abort handling", () => {
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    bg: (_color: string, text: string) => text,
  };
  const bindings: Record<string, string> = {
    enter: "tui.select.confirm",
    escape: "tui.select.cancel",
    up: "tui.select.up",
    down: "tui.select.down",
    pageUp: "tui.select.pageUp",
    pageDown: "tui.select.pageDown",
  };
  const keybindings = { matches: (data: string, binding: string) => bindings[data] === binding };

  /** Stub ui.custom to invoke the factory synchronously and capture the component. */
  function captureDialog(ctx: ReturnType<typeof createMockContext>) {
    let component: ReturnType<typeof createApprovalDialog> | undefined;
    let doneCalls = 0;
    ctx.ui.custom = mockFn(
      (factory) =>
        new Promise((resolve) => {
          const opened = factory(fakeTui(), theme, keybindings, (value: unknown) => {
            doneCalls++;
            resolve(value);
          });
          // The factory under test is synchronous; the component it builds is
          // createApprovalDialog's return plus the dispose override.
          if (!(opened instanceof Promise)) {
            component = opened as ReturnType<typeof createApprovalDialog>;
          }
        }),
    );
    return {
      get component(): ReturnType<typeof createApprovalDialog> {
        if (!component) throw new Error("dialog factory never produced a component");
        return component;
      },
      get doneCalls() {
        return doneCalls;
      },
    };
  }

  it("settles Block once when the signal aborts while the dialog is open", async () => {
    const ctx = createMockContext();
    const controller = new AbortController();
    ctx.signal = controller.signal as unknown as typeof ctx.signal;
    const dialog = captureDialog(ctx);

    const pending = promptApproval(ctx, {
      command: "git push origin main",
      decision: "reject",
      reason: "Jev rejected this",
    });
    controller.abort();
    const choice = await pending;

    expect(choice).toBe("Block");
    expect(dialog.doneCalls).toBe(1);
    dialog.component.render(70);
    dialog.component.handleInput("up");
    dialog.component.handleInput("enter");
    expect(dialog.doneCalls).toBe(1);
  });

  it("keeps the user's choice when the signal aborts after selection", async () => {
    const ctx = createMockContext();
    const controller = new AbortController();
    ctx.signal = controller.signal as unknown as typeof ctx.signal;
    const dialog = captureDialog(ctx);

    const pending = promptApproval(ctx, {
      command: "git push origin main",
      decision: "reject",
      reason: "Jev rejected this",
    });
    dialog.component.render(70);
    dialog.component.handleInput("up");
    dialog.component.handleInput("enter");
    expect(await pending).toBe("Approve once");

    controller.abort();
    expect(dialog.doneCalls).toBe(1);
  });

  it("settles Block immediately when the signal was already aborted", async () => {
    const ctx = createMockContext();
    const controller = new AbortController();
    ctx.signal = controller.signal as unknown as typeof ctx.signal;
    controller.abort();
    const dialog = captureDialog(ctx);

    const choice = await promptApproval(ctx, {
      command: "git push origin main",
      decision: "reject",
      reason: "Jev rejected this",
    });

    expect(choice).toBe("Block");
    expect(dialog.doneCalls).toBe(1);
  });
});

describe("promptApproval overlay capture", () => {
  it("opens a focused panel overlay so page keys reach the dialog", async () => {
    const ctx = createMockContext();
    ctx.ui.custom = mockFn(() => Promise.resolve("Block" as const));

    await promptApproval(ctx, {
      command: "git push origin main",
      decision: "reject",
      reason: "Jev rejected this",
    });

    expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
    const [factory, options] = ctx.ui.custom.mock.calls[0];
    expect(factory).toBeTypeOf("function");
    expect(options).toMatchObject({
      overlay: true,
      overlayOptions: { ...PANEL_OVERLAY_OPTIONS, maxHeight: "100%" },
    });
    const handle = { focus: vi.fn() };
    (options?.onHandle as ((focused: { focus: () => void }) => void) | undefined)?.(handle);
    expect(handle.focus).toHaveBeenCalledTimes(1);
  });
});

function setup(
  command: string,
  env?: Record<string, string>,
  reason = "The command changes resources outside the project",
) {
  const done = vi.fn();
  const tui = fakeTui({ terminal: { rows: 40 } });
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    bg: (_color: string, text: string) => text,
  };
  const bindings: Record<string, string> = {
    enter: "tui.select.confirm",
    escape: "tui.select.cancel",
    up: "tui.select.up",
    down: "tui.select.down",
    pageUp: "tui.select.pageUp",
    pageDown: "tui.select.pageDown",
  };
  const keybindings = { matches: (data: string, binding: string) => bindings[data] === binding };
  const component = createApprovalDialog({
    command,
    env,
    reason,
    decision: "reject",
    tui,
    theme,
    keybindings,
    done,
  });
  return { component, done, tui };
}
