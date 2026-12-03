import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installRailStyles, type RailController } from "../../extensions/tool-style/src/rails.ts";
import { fakeTui } from "../mocks/test-helpers.ts";

const sdk = await import(import.meta.resolve("@earendil-works/pi-coding-agent"));
const agentDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
const { initTheme, theme } = await import(
  pathToFileURL(resolve(agentDist, "modes/interactive/theme/theme.js")).href
);
const { createEditToolDefinition } = await import(
  pathToFileURL(resolve(agentDist, "core/tools/edit.js")).href
);
const ui = fakeTui({ terminal: { rows: 30, columns: 80 } });
const BACKGROUND_RESET = "\u001b[49m";
let controller: RailController | undefined;
const renderFailure = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  initTheme("dark", false);
  controller = installRailStyles(
    sdk,
    () => theme,
    () => "#181b24",
    true,
    renderFailure,
  );
});

afterEach(() => {
  controller?.restore();
  controller = undefined;
});

function plainLines(component: { render(width: number): string[] }, width = 40): string[] {
  return component.render(width).map(stripVTControlCharacters);
}

function tool(outputPad: number, definition?: unknown) {
  return new sdk.ToolExecutionComponent(
    "demo",
    "call-1",
    {},
    { outputPad, showImages: false },
    definition,
    ui,
    process.cwd(),
  );
}

function bash(outputPad: number, excluded = false) {
  const component = new sdk.BashExecutionComponent("true", ui, excluded, outputPad);
  component.appendOutput("shell output");
  component.setComplete(0, false);
  return component;
}

function customMessage(outputPad: number) {
  return new sdk.CustomMessageComponent(
    { customType: "test", content: [{ type: "text", text: "message output" }], display: true },
    undefined,
    undefined,
    outputPad,
  );
}

function editTool() {
  return new sdk.ToolExecutionComponent(
    "edit",
    "call-1",
    { path: "does-not-exist.txt", edits: [{ oldText: "old", newText: "new" }] },
    { outputPad: 1, showImages: false },
    createEditToolDefinition(process.cwd(), {}),
    ui,
    process.cwd(),
  );
}

describe("Tool Style with real Pi 1.5.0 renderers", () => {
  it.each([0, 1, 2])("preserves outputPad=%i for tool, shell, and custom output", (outputPad) => {
    const toolComponent = tool(outputPad);
    toolComponent.updateResult({
      content: [{ type: "text", text: "tool output" }],
      isError: false,
    });
    const shellComponent = bash(outputPad);
    const messageComponent = customMessage(outputPad);

    for (const [component, marker] of [
      [toolComponent, "tool output"],
      [shellComponent, "shell output"],
      [messageComponent, "message output"],
    ] as const) {
      const line = plainLines(component).find((value) => value.includes(marker));
      expect(line).toBeDefined();
      expect(line?.indexOf(marker)).toBe(outputPad + 1);
      expect(line?.startsWith("▏")).toBe(true);
      component.setOutputPad(2 - outputPad);
      const updated = plainLines(component).find((value) => value.includes(marker));
      expect(updated?.indexOf(marker)).toBe(3 - outputPad);
    }
    expect(renderFailure).not.toHaveBeenCalled();
  });

  it("keeps the rail on the block surface at width 20", () => {
    const width = 20;
    const toolComponent = tool(1);
    toolComponent.updateResult({
      content: [{ type: "text", text: "tool output" }],
      isError: true,
    });
    const blocks = [
      { component: toolComponent, marker: "tool output", token: "toolErrorBg" },
      { component: bash(1), marker: "shell output", token: "toolSuccessBg" },
      { component: customMessage(1), marker: "message output", token: "customMessageBg" },
    ] as const;

    for (const { component, marker, token } of blocks) {
      const surface = theme.getBgAnsi(token);
      const line = component.render(width).find((value: string) => value.includes(marker)) ?? "";

      expect(surface).not.toBe("");
      expect(line.startsWith(surface), JSON.stringify(line)).toBe(true);
      expect(line.indexOf("▏"), JSON.stringify(line)).toBeGreaterThan(surface.length);
      expect(line.split(surface), JSON.stringify(line)).toHaveLength(2);
      expect(line.endsWith(BACKGROUND_RESET), JSON.stringify(line)).toBe(true);
      expect(stripVTControlCharacters(line).startsWith("▏")).toBe(true);
    }
  });

  it("gives the rail cell the surface and closes it on lines Pi does not paint", () => {
    const component = new sdk.CustomMessageComponent(
      { customType: "test", content: [{ type: "text", text: "message output" }], display: true },
      () => new Text("message output", 0, 0),
      undefined,
      1,
    );
    const surface = theme.getBgAnsi("customMessageBg");
    const line =
      component.render(20).find((value: string) => value.includes("message output")) ?? "";

    expect(line.startsWith(surface), JSON.stringify(line)).toBe(true);
    expect(stripVTControlCharacters(line).startsWith("▏"), JSON.stringify(line)).toBe(true);
    expect(line.split(surface), JSON.stringify(line)).toHaveLength(2);
    // The surface closes right after the rail cell, so the rest of the line keeps
    // whatever colors the custom renderer chose.
    expect(line.indexOf(BACKGROUND_RESET), JSON.stringify(line)).toBeLessThan(
      line.indexOf("message output"),
    );
  });

  it("keeps the rail on Pi's token backgrounds when no pywal surface exists", () => {
    controller?.restore();
    controller = installRailStyles(
      sdk,
      () => theme,
      () => undefined,
      true,
      renderFailure,
    );
    const toolComponent = tool(1);
    toolComponent.updateResult({
      content: [{ type: "text", text: "tool output" }],
      isError: false,
    });
    const blocks = [
      { component: toolComponent, marker: "tool output", token: "toolSuccessBg" },
      { component: bash(1), marker: "shell output", token: "toolSuccessBg" },
      { component: customMessage(1), marker: "message output", token: "customMessageBg" },
    ] as const;

    // Without a surface the patch is inert, so these are Pi's own token colors.
    expect(theme.getBgAnsi("toolPendingBg")).not.toBe(theme.getBgAnsi("toolSuccessBg"));

    for (const { component, marker, token } of blocks) {
      const surface = theme.getBgAnsi(token);
      const line = component.render(20).find((value: string) => value.includes(marker)) ?? "";

      expect(surface, token).not.toBe("");
      expect(theme.bg(token, "x"), token).toBe(`${surface}x${BACKGROUND_RESET}`);
      expect(line.startsWith(surface), JSON.stringify(line)).toBe(true);
      expect(line.split(surface), JSON.stringify(line)).toHaveLength(2);
      expect(stripVTControlCharacters(line).startsWith("▏"), JSON.stringify(line)).toBe(true);
    }
  });

  it("keeps the rail on the surface for the edit tool's self-render block", () => {
    const component = editTool();
    component.setArgsComplete();
    component.updateResult({
      content: [{ type: "text", text: "Could not edit file" }],
      isError: true,
    });
    const surface = theme.getBgAnsi("toolErrorBg");
    const lines = component.render(40);

    expect(lines.length).toBeGreaterThan(2);
    expect(lines[0]).toBe("");
    for (const line of lines.slice(1)) {
      expect(line.startsWith(surface), JSON.stringify(line)).toBe(true);
      expect(line.split(surface), JSON.stringify(line)).toHaveLength(2);
      expect(stripVTControlCharacters(line).startsWith("▏"), JSON.stringify(line)).toBe(true);
      expect(visibleWidth(line)).toBeLessThanOrEqual(40);
    }
  });

  it.each([1, 7, 40])("keeps every rendered line within %i columns", (width) => {
    for (const outputPad of [0, 1, 2]) {
      const toolComponent = tool(outputPad);
      toolComponent.updateResult({
        content: [{ type: "text", text: "tool output" }],
        isError: false,
      });
      for (const component of [toolComponent, bash(outputPad), customMessage(outputPad)]) {
        const lines = component.render(width);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(
            visibleWidth(line),
            `${component.constructor.name}: ${JSON.stringify(line)}`,
          ).toBeLessThanOrEqual(width);
        }
      }
    }
    expect(renderFailure).not.toHaveBeenCalled();
  });

  it("preserves the dim !! command header after shell output arrives", () => {
    const component = new sdk.BashExecutionComponent("true", ui, true, 2);
    try {
      const before = component.render(40).find((line: string) => line.includes("$ true"));
      component.appendOutput("shell output");
      component.setComplete(0, false);
      const after = component.render(40).find((line: string) => line.includes("$ true"));

      expect(before).toContain(theme.getFgAnsi("dim"));
      expect(after).toContain(theme.getFgAnsi("dim"));
      expect(stripVTControlCharacters(after ?? "").indexOf("$ true")).toBe(3);
      expect(plainLines(component).some((line) => /^[─]+$/.test(line.trim()))).toBe(false);
      expect(renderFailure).not.toHaveBeenCalled();
    } finally {
      component.setComplete(0, false);
    }
  });

  it("passes recorded duration and padding through native tool render context", () => {
    const renderResult = vi.fn(
      (
        _result: unknown,
        _options: unknown,
        _theme: unknown,
        context: { durationMs: number | undefined; outputPad: number },
      ) =>
        new Text(
          context.durationMs === undefined ? "running" : `Took ${context.durationMs}ms`,
          0,
          0,
        ),
    );
    const component = tool(2, { renderResult });
    const result = { content: [{ type: "text", text: "output" }], isError: false, durationMs: 17 };
    component.updateResult(result, true);
    expect(renderResult).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ durationMs: undefined, outputPad: 2 }),
    );
    component.updateResult(result);
    expect(renderResult).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ durationMs: 17, outputPad: 2 }),
    );
    expect(plainLines(component).join("\n")).toContain("Took 17ms");

    const restored = tool(2, { renderResult });
    restored.updateResult(result);
    expect(plainLines(restored)).toEqual(plainLines(component));
    expect(renderFailure).not.toHaveBeenCalled();
  });
});
