import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  darkenHex,
  parseWalSurface,
  startWalSurfaceMonitor,
  toBackgroundAnsi,
} from "../../extensions/tool-style/src/surface.ts";

describe("tool-style surface", () => {
  it("darkens RGB channels by the configured proportion", () => {
    expect(darkenHex("#282A36", 0.25)).toBe("#1e2029");
    expect(darkenHex("#0A0E14", 0.25)).toBe("#080b0f");
  });

  it("rejects invalid colors and darkening proportions", () => {
    expect(darkenHex("#xyzxyz", 0.25)).toBeUndefined();
    expect(darkenHex("#282a36", -0.1)).toBeUndefined();
    expect(darkenHex("#282a36", 1.1)).toBeUndefined();
  });

  it("reads the terminal background from pywal JSON", () => {
    const json = JSON.stringify({ special: { background: "#282A36" } });

    expect(parseWalSurface(json, 0.25)).toBe("#1e2029");
  });

  it("returns undefined for malformed or incomplete pywal JSON", () => {
    expect(parseWalSurface("not json", 0.25)).toBeUndefined();
    expect(parseWalSurface(JSON.stringify({ special: {} }), 0.25)).toBeUndefined();
  });

  it("converts a computed surface to a truecolor background sequence", () => {
    expect(toBackgroundAnsi("#1e2029")).toBe("\u001b[48;2;30;32;41m");
    expect(toBackgroundAnsi("invalid")).toBeUndefined();
  });

  it("clears the surface when the palette file is missing", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tool-style-surface-"));
    const path = join(directory, "colors.json");
    const changes: (string | undefined)[] = [];
    const errors: string[] = [];

    const stop = startWalSurfaceMonitor({
      path,
      onChange: (surface) => changes.push(surface),
      onError: (message) => errors.push(message),
    });

    try {
      await vi.waitFor(() => expect(changes.length).toBeGreaterThan(0), { timeout: 3000 });
      expect(changes.every((surface) => surface === undefined)).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("stays quiet while pywal rewrites the palette file without an atomic rename", async () => {
    const directory = await mkdtemp(join(tmpdir(), "tool-style-surface-"));
    const path = join(directory, "colors.json");
    const changes: (string | undefined)[] = [];
    const errors: string[] = [];
    const waitForPoll = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 1000));

    await writeFile(path, JSON.stringify({ special: { background: "#282A36" } }));
    const stop = startWalSurfaceMonitor({
      path,
      onChange: (surface) => changes.push(surface),
      onError: (message) => errors.push(message),
    });

    try {
      await vi.waitFor(() => expect(changes).toEqual(["#1e2029"]), { timeout: 3000 });

      await writeFile(path, "");
      await waitForPoll();
      expect(errors).toEqual([]);
      expect(changes).toEqual(["#1e2029"]);

      await writeFile(path, '{"special": {"background": "#0000');
      await waitForPoll();
      expect(errors).toEqual([]);
      expect(changes).toEqual(["#1e2029"]);

      await writeFile(path, JSON.stringify({ special: { background: "#0A0E14" } }));
      await vi.waitFor(() => expect(changes).toEqual(["#1e2029", "#080b0f"]), {
        timeout: 3000,
      });
    } finally {
      stop();
      await rm(directory, { recursive: true, force: true });
    }

    expect(errors).toEqual([]);
  });
});
