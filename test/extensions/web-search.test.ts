import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Check } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  decodeHtmlEntities,
  extractTitle,
  htmlToText,
} from "../../extensions/web-search/src/html.ts";
import { stripControlCharacters } from "../../extensions/web-search/src/sanitize.ts";
import webSearchExtension from "../../extensions/web-search/web-search.ts";
import { createMockCommandContext } from "../mocks/context-mocks.ts";
import { mockFn } from "../mocks/mock-types.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";
import { fakeTui, getCommandHandler, getEventHandler } from "../mocks/test-helpers.ts";

// ---------------------------------------------------------------------------
// Mock global fetch
// ---------------------------------------------------------------------------

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

vi.mock("node:fs/promises", () => ({
  mkdtemp: vi.fn(() => Promise.resolve("/tmp/pi-web-search-abc123")),
  writeFile: vi.fn(() => Promise.resolve(undefined)),
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const THEME = {
  fg: (_c: string, text: string) => text,
  bg: (_c: string, text: string) => text,
  bold: (text: string) => text,
  dim: (text: string) => text,
};

// biome-ignore lint/suspicious/noExplicitAny: test mock
function getRegisteredTool(mockPi: Record<string, unknown>, name: string): any {
  const calls = (mockPi as { registerTool: { mock: { calls: unknown[][] } } }).registerTool.mock
    .calls;
  for (const call of calls) {
    if ((call[0] as { name: string }).name === name) return call[0];
  }
  throw new Error(`Tool "${name}" not found`);
}

function braveSearchResponse(
  results: Array<{ title?: string; url?: string; description?: string }>,
) {
  return {
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        web: { results },
      }),
  };
}

function syntheticSearchResponse(
  results: Array<{ title?: string; url?: string; text?: string; published?: string }>,
) {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve({ results }),
  };
}

function searxngSearchResponse(results: Array<{ title?: string; url?: string; content?: string }>) {
  return {
    ok: true,
    status: 200,
    json: () =>
      Promise.resolve({
        query: "q",
        number_of_results: results.length,
        results,
      }),
  };
}

type FetchResponseOptions = {
  contentType?: string;
  contentLength?: number;
  ok?: boolean;
  status?: number;
  statusText?: string;
};

function fetchResponse(body: string, options: FetchResponseOptions = {}) {
  return fetchResponseFromBytes(new TextEncoder().encode(body), options);
}

/** A response whose body bytes are supplied directly, for charset tests. */
function fetchResponseFromBytes(bytes: Uint8Array, options: FetchResponseOptions = {}) {
  const headers = new Map<string, string>();
  if (options.contentType) headers.set("content-type", options.contentType);
  if (options.contentLength !== undefined)
    headers.set("content-length", String(options.contentLength));

  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    statusText: options.statusText ?? "OK",
    headers: {
      get: (name: string) => headers.get(name.toLowerCase()) ?? null,
    },
    arrayBuffer: () => Promise.resolve(bytes.slice().buffer),
  };
}

/**
 * A response delivered as a chunked byte stream. Chunked transfer encoding
 * carries no content-length header, so the only size guard is the read itself.
 * The fake body hands out queued chunks one read() at a time; cancel() marks
 * the connection released, which is what a mid-body abort must do.
 */
function chunkedResponse(chunks: Uint8Array[], options: FetchResponseOptions = {}) {
  let cancelled = false;
  const queue = [...chunks];
  const headers = new Map<string, string>();
  if (options.contentType) headers.set("content-type", options.contentType);
  if (options.contentLength !== undefined)
    headers.set("content-length", String(options.contentLength));

  return {
    response: {
      ok: options.ok ?? true,
      status: options.status ?? 200,
      statusText: options.statusText ?? "OK",
      headers: {
        get: (name: string) => headers.get(name.toLowerCase()) ?? null,
      },
      body: {
        getReader: () => ({
          read: async () => {
            const chunk = queue.shift();
            return chunk ? { done: false, value: chunk } : { done: true, value: undefined };
          },
          cancel: async () => {
            cancelled = true;
          },
        }),
      },
      // Present because every real Response has one, so the buffering behavior
      // this guard replaces stays reproducible in this suite.
      arrayBuffer: async () => {
        const merged = new Uint8Array(chunks.reduce((sum, c) => sum + c.byteLength, 0));
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return merged.buffer;
      },
    },
    wasCancelled: () => cancelled,
  };
}

/** Encode text as single-byte characters, as a latin-1 server sends it. */
function latin1Bytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) bytes[index] = text.charCodeAt(index);
  return bytes;
}

/** UTF-8 bytes with a leading byte-order mark. */
function utf8BomBytes(text: string): Uint8Array {
  return new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
}

/** UTF-16LE bytes with a leading byte-order mark, as such a page sends them. */
function utf16leBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes[0] = 0xff;
  bytes[1] = 0xfe;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    bytes[2 + index * 2] = code & 0xff;
    bytes[3 + index * 2] = code >> 8;
  }
  return bytes;
}

/** Configure a ctx whose synthetic key resolves through modelRegistry. */
function withSyntheticKey(
  mockCtx: ReturnType<typeof createMockCommandContext>,
  key: string | undefined,
) {
  mockCtx.modelRegistry.getApiKeyForProvider = vi.fn(() => Promise.resolve(key));
  return mockCtx;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("web-search-extension", () => {
  describe("file structure", () => {
    it("keeps one discoverable entrypoint and implementation modules under src", async () => {
      const { readdir: readActualDirectory } =
        await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      const extensionDir = resolve(import.meta.dirname, "../../extensions/web-search");
      const rootEntries = await readActualDirectory(extensionDir, { withFileTypes: true });
      const rootTypeScriptFiles = rootEntries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
        .map((entry) => entry.name);
      const sourceFiles = await readActualDirectory(resolve(extensionDir, "src"));

      expect(rootTypeScriptFiles).toEqual(["web-search.ts"]);
      expect(sourceFiles.filter((file) => file.endsWith(".ts"))).toHaveLength(10);
    });
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
    vi.stubEnv("BRAVE_API_KEY", "");
    vi.stubEnv("SYNTHETIC_API_KEY", "");
  });

  // --- Registration ---

  it("registers web_search and web_fetch tools", async () => {
    const mockPi = createMockPi();
    await webSearchExtension(mockPi);
    expect(mockPi.registerTool).toHaveBeenCalledTimes(2);

    const names = mockPi.registerTool.mock.calls.map(
      (call: unknown[]) => (call[0] as { name: string }).name,
    );
    expect(names).toContain("web_search");
    expect(names).toContain("web_fetch");
  });

  it("registers /websearch:select command and session lifecycle hooks", async () => {
    const mockPi = createMockPi();
    await webSearchExtension(mockPi);

    const commands = mockPi.registerCommand.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(commands).toContain("websearch:select");

    const events = mockPi.on.mock.calls.map((c: unknown[]) => c[0] as string);
    expect(events).toEqual(["session_start"]);
  });

  it("web_search description mentions configurable providers and /websearch:select", async () => {
    const mockPi = createMockPi();
    await webSearchExtension(mockPi);
    const tool = getRegisteredTool(mockPi, "web_search");
    expect(tool.description).toContain("configured search provider");
    expect(tool.description).toContain("/websearch:select");
  });

  describe("prompt guidance", () => {
    async function guidelines(name: string): Promise<string> {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      return (getRegisteredTool(mockPi, name).promptGuidelines as string[]).join("\n");
    }

    it("web_search targets current external information and source discovery", async () => {
      const text = await guidelines("web_search");
      expect(text).toMatch(/current/i);
      expect(text).toMatch(/discover|find sources/i);
      expect(text).toMatch(/cite sources/i);
    });

    it("web_fetch reads supplied or known URLs directly without a prior search", async () => {
      const text = await guidelines("web_fetch");
      expect(text).not.toMatch(/web_search first/i);
      expect(text).toMatch(/supplie[sd]/i);
      expect(text).toMatch(/directly/i);
      expect(text).toContain("raw=true");
    });
  });

  // --- web_search via brave (default provider) ---

  describe("web_search via brave", () => {
    async function setupWithBraveActive() {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      // Brave is no longer the default provider; activate it explicitly so
      // these tests target the brave backend regardless of the configured default.
      await getCommandHandler(mockPi, "websearch:select")("brave", createMockCommandContext());
      return { mockPi, tool: getRegisteredTool(mockPi, "web_search") };
    }

    it.each(["success", "empty", "missing-query", "unconfigured", "network-error"])(
      "returns schema-backed data for %s without changing text",
      async (scenario) => {
        if (scenario !== "unconfigured") vi.stubEnv("BRAVE_API_KEY", "test-key");
        const results =
          scenario === "success"
            ? [{ title: "Title", url: "https://example.com", description: "Snippet" }]
            : [];
        if (scenario === "network-error") mockFetch.mockRejectedValue(new Error("offline"));
        else mockFetch.mockResolvedValue(braveSearchResponse(results));
        const { tool } = await setupWithBraveActive();
        const query = scenario === "missing-query" ? "" : "test";
        const result = await tool.execute("data", { query }, undefined, undefined, {});
        const failed = ["missing-query", "unconfigured", "network-error"].includes(scenario);
        expect(tool.outputSchema).toBeDefined();
        expect(Check(tool.outputSchema, result.structuredContent)).toBe(true);
        expect(result.structuredContent).toEqual({
          query,
          backend: "brave",
          resultCount: results.length,
          results: results.map(({ title, url, description }) => ({
            title,
            url,
            snippet: description,
          })),
          ...(failed ? { error: result.content[0].text } : {}),
        });
        expect(result.isError).toBe(failed ? true : undefined);
        expect(result.terminate).toBeUndefined();
        if (scenario === "success") {
          expect(result.content).toEqual([
            { type: "text", text: "**Title**\nhttps://example.com\nSnippet" },
          ]);
        } else if (scenario === "empty") {
          expect(result.content).toEqual([{ type: "text", text: "No results found for: test" }]);
        } else if (scenario === "missing-query") {
          expect(result.content).toEqual([{ type: "text", text: "Error: query is required" }]);
        } else {
          expect(result.content[0].text).toMatch(/^Error: /);
          expect(result.content[0].text).toContain(
            scenario === "unconfigured" ? "BRAVE_API_KEY" : "offline",
          );
        }
      },
    );

    it("returns error when BRAVE_API_KEY is not set", async () => {
      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});
      expect(result.content[0].text).toContain("BRAVE_API_KEY");
      expect(result.details.resultCount).toBe(0);
      expect(result.details.backend).toBe("brave");
      expect(result.details.isError).toBe(true);
    });

    it("auth error mentions the /websearch:select switch", async () => {
      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});
      expect(result.content[0].text).toContain("/websearch:select");
    });

    it("returns error when query is empty", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "" }, undefined, undefined, {});
      expect(result.content[0].text).toContain("query is required");
    });

    it("searches and returns formatted results", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(
        braveSearchResponse([
          { title: "Result 1", url: "https://example.com/1", description: "Description 1" },
          { title: "Result 2", url: "https://example.com/2", description: "Description 2" },
        ]),
      );

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test query" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("**Result 1**");
      expect(result.content[0].text).toContain("https://example.com/1");
      expect(result.content[0].text).toContain("Description 1");
      expect(result.details.query).toBe("test query");
      expect(result.details.backend).toBe("brave");
      expect(result.details.resultCount).toBe(2);
      expect(result.details.results).toHaveLength(2);
    });

    it("sends correct headers to Brave API", async () => {
      vi.stubEnv("BRAVE_API_KEY", "my-secret-key");
      mockFetch.mockResolvedValue(braveSearchResponse([]));

      const { tool } = await setupWithBraveActive();
      await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const callArgs = mockFetch.mock.calls[0];
      const url = callArgs?.[0];
      const init = callArgs?.[1];
      expect(url).toContain("api.search.brave.com");
      expect(url).toContain("q=test");
      expect(init.headers["X-Subscription-Token"]).toBe("my-secret-key");
      expect(init.headers.Accept).toBe("application/json");
    });

    it("clamps max_results between 1 and 10", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(braveSearchResponse([]));

      const { tool } = await setupWithBraveActive();

      await tool.execute("id-1", { query: "test", max_results: 50 }, undefined, undefined, {});
      let calledUrl = String(mockFetch.mock.calls[0]?.[0] ?? "");
      expect(calledUrl).toContain("count=10");

      mockFetch.mockClear();

      await tool.execute("id-2", { query: "test", max_results: -5 }, undefined, undefined, {});
      calledUrl = String(mockFetch.mock.calls[0]?.[0] ?? "");
      expect(calledUrl).toContain("count=1");
    });

    it.each([
      { max_results: 0, count: "1" },
      { max_results: null, count: "5" },
      { max_results: Number.NaN, count: "5" },
    ])("sends count=$count for max_results $max_results", async ({ max_results, count }) => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(braveSearchResponse([]));

      const { tool } = await setupWithBraveActive();
      await tool.execute("id-1", { query: "test", max_results }, undefined, undefined, {});

      const calledUrl = new URL(String(mockFetch.mock.calls[0]?.[0]));
      expect(calledUrl.searchParams.get("count")).toBe(count);
    });

    it("slices results to max_results when Brave returns more than requested", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(
        braveSearchResponse(
          Array.from({ length: 7 }, (_, i) => ({
            title: `R${i}`,
            url: `https://x.io/${i}`,
            description: "d",
          })),
        ),
      );

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute(
        "id-1",
        { query: "q", max_results: 2 },
        undefined,
        undefined,
        {},
      );

      expect(result.details.resultCount).toBe(2);
    });

    it("defaults max_results to 5", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(braveSearchResponse([]));

      const { tool } = await setupWithBraveActive();
      await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      const calledUrl = String(mockFetch.mock.calls[0]?.[0] ?? "");
      expect(calledUrl).toContain("count=5");
    });

    it("calls onUpdate while searching", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(braveSearchResponse([]));

      const { tool } = await setupWithBraveActive();
      const onUpdate = vi.fn();
      await tool.execute("id-1", { query: "test" }, undefined, onUpdate, {});

      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          content: [{ type: "text", text: expect.stringContaining("Searching Brave Search for:") }],
          details: expect.objectContaining({ query: "test", backend: "brave" }),
        }),
      );
    });

    it("returns 'no results' message for empty response", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(braveSearchResponse([]));

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "obscure" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("No results found");
    });

    it("handles missing web.results gracefully", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({}),
      });

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("No results found");
      expect(result.details.resultCount).toBe(0);
    });

    it("handles API errors", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue({
        ok: false,
        status: 429,
        text: () => Promise.resolve("Rate limited"),
      });

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("429");
      expect(result.details.resultCount).toBe(0);
    });

    it("handles network errors", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockRejectedValue(new Error("Network failure"));

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("Network failure");
    });

    it("handles null/missing fields in Brave results", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(
        braveSearchResponse([{} as { title?: string; url?: string; description?: string }]),
      );

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(result.details.results[0].title).toBe("");
      expect(result.details.results[0].url).toBe("");
      expect(result.details.results[0].snippet).toBe("");
    });

    it("decodes HTML entities and strips tags in Brave titles and snippets", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(
        braveSearchResponse([
          {
            // Mirrors the real Brave payload: hex numeric entities (&#x27;),
            // named entities (&amp;), and stray emphasis tags (<strong>).
            title: "Tom &amp; Jerry&#x27;s <strong>show</strong>",
            url: "https://example.com/1",
            description: "It&#x27;s a &quot;great&quot; show &lt;3 &#65; <strong>now</strong>",
          },
        ]),
      );

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(result.details.results[0].title).toBe("Tom & Jerry's show");
      expect(result.details.results[0].snippet).toBe('It\'s a "great" show <3 A now');
      // Cleaned text also flows into the formatted output the LLM sees.
      expect(result.content[0].text).toContain("Tom & Jerry's show");
      expect(result.content[0].text).toContain('It\'s a "great" show <3 A now');
      expect(result.content[0].text).not.toContain("&#x27;");
      expect(result.content[0].text).not.toContain("<strong>");
    });

    it("keeps a literal less-than sign in Brave snippets", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(
        braveSearchResponse([
          {
            title: "Compare <strong>a</strong> < b",
            url: "https://example.com/1",
            description: "The condition a < b && c > d must hold.",
          },
        ]),
      );

      const { tool } = await setupWithBraveActive();
      const result = await tool.execute("id-1", { query: "test" }, undefined, undefined, {});

      expect(result.details.results[0].title).toBe("Compare a < b");
      expect(result.details.results[0].snippet).toBe("The condition a < b && c > d must hold.");
    });
  });

  // --- web_search via synthetic ---

  describe("web_search via synthetic", () => {
    async function setupWithSyntheticActive() {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-secret-key");

      // Switch active provider to synthetic via the command path.
      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("synthetic", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      return { mockPi, mockCtx, tool };
    }

    it("is configured when modelRegistry resolves a synthetic key", async () => {
      const { tool, mockCtx } = await setupWithSyntheticActive();
      mockFetch.mockResolvedValue(syntheticSearchResponse([]));

      await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const init = mockFetch.mock.calls[0]?.[1];
      expect(init.method).toBe("POST");
      expect(init.headers.Authorization).toBe("Bearer syn-secret-key");
      expect(init.headers["Content-Type"]).toBe("application/json");
      expect(JSON.parse(init.body)).toEqual({ query: "docs" });
    });

    it("also resolves the synthetic key from SYNTHETIC_API_KEY env", async () => {
      vi.stubEnv("SYNTHETIC_API_KEY", "env-syn-key");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      // No modelRegistry key, so env should be used.
      const mockCtx = createMockCommandContext();
      mockCtx.modelRegistry.getApiKeyForProvider = vi.fn(() => Promise.resolve(undefined));

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("synthetic", mockCtx);

      mockFetch.mockResolvedValue(syntheticSearchResponse([]));
      const tool = getRegisteredTool(mockPi, "web_search");
      await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);

      const init = mockFetch.mock.calls[0]?.[1];
      expect(init.headers.Authorization).toBe("Bearer env-syn-key");
    });

    it("formats synthetic results with title, url, and snippet", async () => {
      const { tool, mockCtx } = await setupWithSyntheticActive();
      mockFetch.mockResolvedValue(
        syntheticSearchResponse([
          {
            title: "curl Docs",
            url: "https://curl.se/docs/projdocs.html",
            text: "Project documentation for curl.",
            published: "2025-11-05T00:00:00.000Z",
          },
        ]),
      );

      const result = await tool.execute("id-1", { query: "curl" }, undefined, undefined, mockCtx);

      expect(result.details.backend).toBe("synthetic");
      expect(result.details.resultCount).toBe(1);
      expect(result.content[0].text).toContain("**curl Docs**");
      expect(result.content[0].text).toContain("https://curl.se/docs/projdocs.html");
      // Publish date is prefixed onto the snippet.
      expect(result.content[0].text).toContain("2025-11-05");
      expect(result.content[0].text).toContain("Project documentation for curl.");
    });

    it("caps long synthetic text excerpts with an ellipsis", async () => {
      const { tool, mockCtx } = await setupWithSyntheticActive();
      const longText = "x".repeat(1000);
      mockFetch.mockResolvedValue(
        syntheticSearchResponse([{ title: "T", url: "https://x.io", text: longText }]),
      );

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.details.results[0].snippet.endsWith("…")).toBe(true);
      expect(result.details.results[0].snippet.length).toBeLessThan(longText.length);
    });

    it("slices results to max_results", async () => {
      const { tool, mockCtx } = await setupWithSyntheticActive();
      mockFetch.mockResolvedValue(
        syntheticSearchResponse(
          Array.from({ length: 12 }, (_, i) => ({
            title: `R${i}`,
            url: `https://x.io/${i}`,
            text: "t",
          })),
        ),
      );

      const result = await tool.execute(
        "id-1",
        { query: "q", max_results: 3 },
        undefined,
        undefined,
        mockCtx,
      );

      expect(result.details.resultCount).toBe(3);
    });

    it("returns auth error when synthetic key is missing", async () => {
      vi.stubEnv("SYNTHETIC_API_KEY", "");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockCtx.modelRegistry.getApiKeyForProvider = vi.fn(() => Promise.resolve(undefined));

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("synthetic", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.details.isError).toBe(true);
      expect(result.content[0].text).toContain("Synthetic");
      expect(result.content[0].text).toContain("/websearch:select");
    });

    it("handles synthetic API errors", async () => {
      const { tool, mockCtx } = await setupWithSyntheticActive();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 401,
        text: () => Promise.resolve("Unauthorized"),
      });

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("401");
      expect(result.details.isError).toBe(true);
    });

    it("handles network errors", async () => {
      const { tool, mockCtx } = await setupWithSyntheticActive();
      mockFetch.mockRejectedValue(new Error("Connection refused"));

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("Connection refused");
    });
  });

  // --- web_search via searxng ---

  describe("web_search via searxng", () => {
    async function setupWithSearXngActive() {
      vi.stubEnv("SEARXNG_URL", "http://localhost:8080");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("searxng", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      return { mockPi, mockCtx, tool };
    }

    it("is configured when SEARXNG_URL is set", async () => {
      vi.stubEnv("SEARXNG_URL", "http://localhost:8080");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockFetch.mockResolvedValue(searxngSearchResponse([]));

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("searxng", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const url = String(mockFetch.mock.calls[0]?.[0] ?? "");
      expect(url).toContain("http://localhost:8080/search");
      expect(url).toContain("q=docs");
      expect(url).toContain("format=json");
    });

    it("sends GET request with format=json and slices to max_results", async () => {
      const { tool, mockCtx } = await setupWithSearXngActive();
      mockFetch.mockResolvedValue(
        searxngSearchResponse(
          Array.from({ length: 12 }, (_, i) => ({
            title: `R${i}`,
            url: `https://x.io/${i}`,
            content: `snippet ${i}`,
          })),
        ),
      );

      const result = await tool.execute(
        "id-1",
        { query: "q", max_results: 3 },
        undefined,
        undefined,
        mockCtx,
      );

      expect(result.details.backend).toBe("searxng");
      expect(result.details.resultCount).toBe(3);
      const init = mockFetch.mock.calls[0]?.[1];
      expect(init.method).toBe("GET");
    });

    it("normalizes a trailing slash in the instance URL", async () => {
      vi.stubEnv("SEARXNG_URL", "http://localhost:8080/");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockFetch.mockResolvedValue(searxngSearchResponse([]));

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("searxng", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);

      const url = String(mockFetch.mock.calls[0]?.[0] ?? "");
      expect(url).not.toContain("//search");
      expect(url).toContain("http://localhost:8080/search");
    });

    it("sends Bearer auth header when SEARXNG_API_KEY is set", async () => {
      vi.stubEnv("SEARXNG_URL", "http://localhost:8080");
      vi.stubEnv("SEARXNG_API_KEY", "my-token");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockFetch.mockResolvedValue(searxngSearchResponse([]));

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("searxng", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);

      const init = mockFetch.mock.calls[0]?.[1];
      expect(init.headers.Authorization).toBe("Bearer my-token");
    });

    it("does not send Authorization header when no API key is set", async () => {
      vi.stubEnv("SEARXNG_URL", "http://localhost:8080");
      vi.stubEnv("SEARXNG_API_KEY", "");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockFetch.mockResolvedValue(searxngSearchResponse([]));

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("searxng", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);

      const init = mockFetch.mock.calls[0]?.[1];
      expect(init.headers.Authorization).toBeUndefined();
    });

    it("formats searxng results with title, url, and content snippet", async () => {
      const { tool, mockCtx } = await setupWithSearXngActive();
      mockFetch.mockResolvedValue(
        searxngSearchResponse([
          {
            title: "Example Page",
            url: "https://example.com/page",
            content: "A snippet describing the page.",
          },
        ]),
      );

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("**Example Page**");
      expect(result.content[0].text).toContain("https://example.com/page");
      expect(result.content[0].text).toContain("A snippet describing the page.");
    });

    it("strips tags/decodes entities in searxng snippets", async () => {
      const { tool, mockCtx } = await setupWithSearXngActive();
      mockFetch.mockResolvedValue(
        searxngSearchResponse([
          {
            title: "Tom &amp; Jerry&#x27;s <b>show</b>",
            url: "https://example.com",
            content: "It&#x27;s &quot;great&quot;",
          },
        ]),
      );

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.details.results[0].title).toBe("Tom & Jerry's show");
      expect(result.details.results[0].snippet).toBe('It\'s "great"');
    });

    it("skips results without a url", async () => {
      const { tool, mockCtx } = await setupWithSearXngActive();
      mockFetch.mockResolvedValue(
        searxngSearchResponse([
          { title: "No url", content: "c" },
          { title: "Has url", url: "https://example.com", content: "c" },
        ]),
      );

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.details.resultCount).toBe(1);
      expect(result.details.results[0].url).toBe("https://example.com");
    });

    it("returns config error when SEARXNG_URL is not set", async () => {
      vi.stubEnv("SEARXNG_URL", "");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();

      const commandHandler = getCommandHandler(mockPi, "websearch:select");
      await commandHandler("searxng", mockCtx);

      const tool = getRegisteredTool(mockPi, "web_search");
      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.details.isError).toBe(true);
      expect(result.content[0].text).toContain("SEARXNG_URL");
      expect(result.content[0].text).toContain("/websearch:select");
    });

    it("handles searxng API errors (403 when json format disabled)", async () => {
      const { tool, mockCtx } = await setupWithSearXngActive();
      mockFetch.mockResolvedValue({
        ok: false,
        status: 403,
        text: () => Promise.resolve("Forbidden"),
      });

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("403");
      expect(result.details.isError).toBe(true);
    });

    it("handles network errors", async () => {
      const { tool, mockCtx } = await setupWithSearXngActive();
      mockFetch.mockRejectedValue(new Error("Connection refused"));

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("Connection refused");
    });
  });

  // --- /websearch:select command ---

  describe("/websearch:select command", () => {
    it("/websearch:select <id> sets the active provider and persists it", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("synthetic", mockCtx);

      expect(mockPi.appendEntry).toHaveBeenCalledWith("web-search-provider", {
        provider: "synthetic",
      });
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Synthetic"), "info");
    });

    it("/websearch:select select <id> accepts the select subcommand alias", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("select synthetic", mockCtx);

      expect(mockPi.appendEntry).toHaveBeenCalledWith("web-search-provider", {
        provider: "synthetic",
      });
      expect(mockCtx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Synthetic"), "info");
    });

    it("/websearch:select <id> warns when the provider is not configured", async () => {
      vi.stubEnv("SYNTHETIC_API_KEY", "");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockCtx.modelRegistry.getApiKeyForProvider = vi.fn(() => Promise.resolve(undefined));

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("synthetic", mockCtx);

      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining("not configured"),
        "warning",
      );
    });

    it("/websearch:select <unknown> notifies an error and lists available providers", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("google", mockCtx);

      expect(mockCtx.ui.notify).toHaveBeenCalledWith(
        expect.stringContaining('Unknown search provider "google"'),
        "error",
      );
      const notifyCall = mockCtx.ui.notify.mock.calls[0]?.[0] as string;
      expect(notifyCall).toContain("brave");
      expect(notifyCall).toContain("synthetic");
      expect(notifyCall).toContain("searxng");
      expect(mockPi.appendEntry).not.toHaveBeenCalled();
    });

    it("/websearch:select with no args opens the selector and applies the choice", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");
      vi.stubEnv("BRAVE_API_KEY", "brave-key");

      // Capture the factory so we can also assert the rendered list, and
      // resolve the selection to "synthetic".
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      let capturedFactory: ((tui: any, theme: any, kb: any, done: any) => any) | undefined;
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn((factory: any) => {
        capturedFactory = factory;
        return Promise.resolve("synthetic");
        // biome-ignore lint/suspicious/noExplicitAny: test mock
      }) as any;

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("", mockCtx);

      // Selector listed both providers with their labels.
      const factory = capturedFactory;
      expect(factory).toBeDefined();
      const component = factory?.(fakeTui(), THEME, null, vi.fn());
      const lines = component.render(80) as string[];
      expect(lines.some((l: string) => l.includes("Brave Search"))).toBe(true);
      expect(lines.some((l: string) => l.includes("Synthetic"))).toBe(true);

      // Choice was applied.
      expect(mockPi.appendEntry).toHaveBeenCalledWith("web-search-provider", {
        provider: "synthetic",
      });
    });

    it("selector marks unconfigured providers", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      // Brave configured, synthetic not.
      vi.stubEnv("BRAVE_API_KEY", "brave-key");
      mockCtx.modelRegistry.getApiKeyForProvider = vi.fn(() => Promise.resolve(undefined));

      // biome-ignore lint/suspicious/noExplicitAny: test mock
      let capturedFactory: ((tui: any, theme: any, kb: any, done: any) => any) | undefined;
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn((factory: any) => {
        capturedFactory = factory;
        return Promise.resolve(null);
        // biome-ignore lint/suspicious/noExplicitAny: test mock
      }) as any;

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("", mockCtx);

      const fg = vi.fn((_color: string, text: string) => text);
      const component = capturedFactory?.(fakeTui(), { ...THEME, fg }, null, vi.fn());
      const lines = component.render(80) as string[];
      expect(lines[0]).toContain("╭── Web Search ");
      expect(lines.join("\n")).not.toContain("Select Web Search Provider");
      expect(lines.some((l: string) => l.includes("not configured"))).toBe(true);
      expect(lines.some((l: string) => l.includes("active"))).toBe(false);
      expect(fg).toHaveBeenCalledWith("accent", "Synthetic (not configured)");
    });

    it("selector filters providers by description text", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      vi.stubEnv("BRAVE_API_KEY", "brave-key");
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      let capturedFactory: ((tui: any, theme: any, kb: any, done: any) => any) | undefined;
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn((factory: any) => {
        capturedFactory = factory;
        return Promise.resolve(null);
        // biome-ignore lint/suspicious/noExplicitAny: test mock
      }) as any;

      await getCommandHandler(mockPi, "websearch:select")("", mockCtx);

      const component = capturedFactory?.(fakeTui(), THEME, { matches: matchesPickerKey }, vi.fn());
      for (const character of "independent") component.handleInput(character);
      const rendered = component.render(80).join("\n");
      expect(rendered).toContain("Brave Search");
      expect(rendered).not.toContain("Synthetic");
    });

    it("uses the standard selector in RPC mode", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockCtx.mode = "rpc";
      mockCtx.ui.select = vi.fn(async (_title, options) => options[1]);

      await getCommandHandler(mockPi, "websearch:select")("", mockCtx);

      expect(mockCtx.ui.custom).not.toHaveBeenCalled();
      expect(mockCtx.ui.select).toHaveBeenCalledWith("Select Web Search Provider", [
        "synthetic",
        "brave",
        "searxng",
      ]);
      expect(mockPi.appendEntry).toHaveBeenCalledWith("web-search-provider", {
        provider: "brave",
      });
    });

    it("/websearch:select with no args cancelled does not change provider", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      // biome-ignore lint/suspicious/noExplicitAny: test mock
      mockCtx.ui.custom = mockFn(() => Promise.resolve(null)) as any;

      const handler = getCommandHandler(mockPi, "websearch:select");
      await handler("", mockCtx);

      expect(mockPi.appendEntry).not.toHaveBeenCalled();
    });
  });

  // --- session_start provider selection ---

  describe("session_start provider selection", () => {
    // The provider is not rendered anywhere in the UI; the observable is the
    // backend recorded in a web_search tool result.
    async function resolvedBackend(
      mockPi: ReturnType<typeof createMockPi>,
      mockCtx: ReturnType<typeof createMockCommandContext>,
    ) {
      const handler = getEventHandler(mockPi, "session_start");
      await handler({ type: "session_start", reason: "resume" }, mockCtx);
      const tool = getRegisteredTool(mockPi, "web_search");
      mockFetch.mockResolvedValue(syntheticSearchResponse([]));
      const result = await tool.execute("id-1", { query: "docs" }, undefined, undefined, mockCtx);
      return result.details.backend;
    }

    it("restores the persisted provider when present", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");
      mockCtx.sessionManager.getBranch = (() => [
        { type: "custom", customType: "web-search-provider", data: { provider: "synthetic" } },
        // biome-ignore lint/suspicious/noExplicitAny: test mock
      ]) as any;

      expect(await resolvedBackend(mockPi, mockCtx)).toBe("synthetic");
    });

    it("defaults to synthetic when both brave and synthetic are configured", async () => {
      vi.stubEnv("BRAVE_API_KEY", "brave-key");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");

      expect(await resolvedBackend(mockPi, mockCtx)).toBe("synthetic");
    });

    it("ignores a persisted unknown provider id", async () => {
      vi.stubEnv("BRAVE_API_KEY", "k");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      mockCtx.sessionManager.getBranch = (() => [
        { type: "custom", customType: "web-search-provider", data: { provider: "kagi" } },
        // biome-ignore lint/suspicious/noExplicitAny: test mock
      ]) as any;

      // Falls back to the first configured provider since kagi is not registered.
      expect(await resolvedBackend(mockPi, mockCtx)).toBe("brave");
    });

    it("falls back to brave when only brave is configured", async () => {
      vi.stubEnv("BRAVE_API_KEY", "k");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();

      expect(await resolvedBackend(mockPi, mockCtx)).toBe("brave");
    });

    it("falls back to synthetic when brave is unconfigured but synthetic is", async () => {
      vi.stubEnv("BRAVE_API_KEY", "");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");

      expect(await resolvedBackend(mockPi, mockCtx)).toBe("synthetic");
    });
  });

  // --- web_fetch (provider-independent) ---

  describe("web_fetch", () => {
    describe("timeout and cancellation cleanup", () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
      });

      it.each(["timeout", "caller abort"])(
        "stops a stalled body after headers on %s",
        async (cause) => {
          const bodyStarted = new Promise<void>((resolveBodyStarted) => {
            mockFetch.mockImplementation((_url: string, init: RequestInit) => {
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(new TextEncoder().encode("<html>partial body"));
                  init.signal?.addEventListener(
                    "abort",
                    () => controller.error(new DOMException("Body read aborted", "AbortError")),
                    { once: true },
                  );
                },
              });
              const response = new Response(stream, {
                headers: { "content-type": "text/html" },
              });
              // The body is read through the stream reader, so "body read
              // started" means the first getReader() call.
              const body = response.body;
              if (!body) throw new Error("Response has no body stream");
              const realGetReader = body.getReader.bind(body);
              vi.spyOn(body, "getReader").mockImplementation(() => {
                resolveBodyStarted();
                return realGetReader();
              });
              return Promise.resolve(response);
            });
          });
          const caller = new AbortController();
          const removeListener = vi.spyOn(caller.signal, "removeEventListener");
          const mockPi = createMockPi();
          await webSearchExtension(mockPi);
          const tool = getRegisteredTool(mockPi, "web_fetch");
          const pending = tool.execute(
            "stalled-body",
            { url: "https://example.com" },
            caller.signal,
            undefined,
            createMockCommandContext(),
          );
          await bodyStarted;
          const fetchSignal = mockFetch.mock.calls[0][1].signal as AbortSignal;
          expect(fetchSignal.aborted).toBe(false);

          if (cause === "timeout") {
            await vi.advanceTimersByTimeAsync(29_999);
            expect(fetchSignal.aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
          } else {
            caller.abort();
          }

          expect(fetchSignal.aborted).toBe(true);
          const result = await pending;
          expect(result).toEqual({
            content: [{ type: "text", text: "Error: Body read aborted" }],
            isError: true,
            details: { url: "https://example.com", isError: true },
          });
          expect(result.terminate).toBeUndefined();
          expect(vi.getTimerCount()).toBe(0);
          expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
        },
      );

      it.each(["success", "body failure", "HTTP error", "network error", "binary", "too large"])(
        "cleans up the timer and caller listener after %s",
        async (scenario) => {
          const caller = new AbortController();
          const removeListener = vi.spyOn(caller.signal, "removeEventListener");
          const readBody = vi.fn(async () => {
            expect(vi.getTimerCount()).toBe(1);
            expect(removeListener).not.toHaveBeenCalled();
            if (scenario === "body failure") throw new Error("Body failed");
            return new TextEncoder().encode("complete").buffer;
          });
          const response = {
            ...fetchResponse("", {
              contentType: scenario === "binary" ? "image/png" : "text/plain",
              ...(scenario === "too large" ? { contentLength: 2_000_000 } : {}),
              ...(scenario === "HTTP error"
                ? { ok: false, status: 503, statusText: "Service Unavailable" }
                : {}),
            }),
            arrayBuffer: readBody,
          };
          if (scenario === "network error") {
            mockFetch.mockRejectedValue(new Error("Network failed"));
          } else {
            mockFetch.mockResolvedValue(response);
          }
          const mockPi = createMockPi();
          await webSearchExtension(mockPi);
          const tool = getRegisteredTool(mockPi, "web_fetch");
          const result = await tool.execute(
            "cleanup",
            { url: "https://example.com" },
            caller.signal,
            undefined,
            createMockCommandContext(),
          );

          if (scenario === "success") {
            expect(result).toEqual({
              content: [
                {
                  type: "text",
                  text: "URL: https://example.com\nContent-Type: text/plain\n\ncomplete",
                },
              ],
              details: {
                url: "https://example.com",
                contentType: "text/plain",
                contentLength: undefined,
              },
            });
          } else {
            expect(result.isError).toBe(true);
            expect(result.details).toMatchObject({ url: "https://example.com", isError: true });
            expect(result.content).toEqual([
              { type: "text", text: expect.stringMatching(/^Error: /) },
            ]);
            if (scenario === "body failure") {
              expect(result.content[0].text).toBe("Error: Body failed");
            }
          }
          expect(result.terminate).toBeUndefined();
          expect(readBody).toHaveBeenCalledTimes(
            ["success", "body failure"].includes(scenario) ? 1 : 0,
          );
          expect(vi.getTimerCount()).toBe(0);
          expect(removeListener).toHaveBeenCalledWith("abort", expect.any(Function));
          const fetchSignal = mockFetch.mock.calls[0][1].signal as AbortSignal;
          caller.abort();
          expect(fetchSignal.aborted).toBe(false);
        },
      );
    });

    it("returns error when url is empty", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute("id-1", { url: "" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("url is required");
    });

    it("returns error for non-http(s) URLs", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");

      const result = await tool.execute(
        "id-1",
        { url: "ftp://example.com" },
        undefined,
        undefined,
        {},
      );
      expect(result.content[0].text).toContain("Invalid URL protocol");
    });

    it("fetches HTML and converts to text by default", async () => {
      const html =
        "<html><head><title>Test Page</title></head><body><p>Hello world</p></body></html>";
      mockFetch.mockResolvedValue(
        fetchResponse(html, { contentType: "text/html", contentLength: html.length }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("Hello world");
      expect(result.content[0].text).toContain("Title: Test Page");
      expect(result.content[0].text).toContain("Content-Type: text/html");
      expect(result.details.title).toBe("Test Page");
      expect(result.details.contentType).toBe("text/html");
    });

    it("returns raw HTML when raw=true", async () => {
      const html = "<html><body><p>Raw content</p></body></html>";
      mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "text/html" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com", raw: true },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("<p>Raw content</p>");
      expect(result.details.title).toBeUndefined();
    });

    it("fetches plain text URLs", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("Just plain text", { contentType: "text/plain", contentLength: 15 }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/readme.txt" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("Just plain text");
      expect(result.content[0].text).toContain("Content-Type: text/plain");
      expect(result.details.contentLength).toBe(15);
    });

    describe("charset decoding", () => {
      it("decodes a page served with a non-UTF-8 charset", async () => {
        const html = "<html><body><p>Café crème - naïve</p></body></html>";
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), {
            contentType: "text/html; charset=iso-8859-1",
            contentLength: html.length,
          }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("Café crème - naïve");
        expect(result.content[0].text).not.toContain("\uFFFD");
        expect(result.content[0].text).toContain("Content-Type: text/html; charset=iso-8859-1");
      });

      it("decodes a quoted charset parameter", async () => {
        // 0x93 and 0x94 are curly quotes in windows-1252 only.
        const bytes = new Uint8Array([0x93, 0x68, 0x69, 0x94]);
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(bytes, { contentType: 'text/plain; charset="windows-1252"' }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/notes.txt" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("\u201Chi\u201D");
      });

      it("decodes a raw HTML body with the declared charset", async () => {
        const html = "<p>Café crème</p>";
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html; charset=latin1" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com", raw: true },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("<p>Café crème</p>");
      });

      it("uses the page meta charset when the header names none", async () => {
        const html =
          '<html><head><meta charset="iso-8859-1"></head><body><p>naïve</p></body></html>';
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("Content-Type: text/html\n");
        expect(result.content[0].text).toContain("naïve");
      });

      it("reads a meta http-equiv content-type declaration", async () => {
        const html =
          '<html><head><meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">' +
          "</head><body><p>naïve</p></body></html>";
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("prefers the header charset over the page meta charset", async () => {
        const html = '<html><head><meta charset="utf-8"></head><body><p>naïve</p></body></html>';
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), {
            contentType: "text/html; charset=iso-8859-1",
          }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("decodes a multi-byte legacy encoding such as shift_jis", async () => {
        // 0x83 0x5C is ソ in shift_jis and reads as a backslash in latin-1, so
        // a wrong decode shows up immediately.
        const prefix = new TextEncoder().encode("<html><body><p>");
        const suffix = new TextEncoder().encode("</p></body></html>");
        const bytes = new Uint8Array([...prefix, 0x83, 0x5c, ...suffix]);
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(bytes, { contentType: "text/html; charset=shift_jis" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("ソ");
        expect(result.content[0].text).not.toContain("\uFFFD");
      });

      it("does not read a charset that a meta attribute value only mentions", async () => {
        // A refresh URL is not a declaration: the body stays on UTF-8.
        const html =
          '<html><head><meta http-equiv="refresh" content="0; url=/next?charset=iso-8859-1">' +
          "</head><body><p>naïve</p></body></html>";
        mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "text/html" }));

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
        expect(result.content[0].text).not.toContain("naÃ¯ve");
      });

      it("does not read a meta attribute whose name ends in charset", async () => {
        const html =
          '<html><head><meta data-charset="iso-8859-1"></head><body><p>naïve</p></body></html>';
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("na\uFFFDve");
      });

      it("reads a meta content attribute that names the charset alone", async () => {
        const html =
          '<html><head><meta http-equiv="Content-Type" content="charset=iso-8859-1">' +
          "</head><body><p>naïve</p></body></html>";
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("prefers a meta charset attribute over an http-equiv content value", async () => {
        const html =
          '<html><head><meta http-equiv="content-type" content="text/html; charset=utf-8" ' +
          'charset="iso-8859-1"></head><body><p>naïve</p></body></html>';
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("uses the last charset parameter when the header repeats it", async () => {
        mockFetch.mockResolvedValue(
          fetchResponse("naïve", { contentType: "text/html; charset=iso-8859-1; charset=utf-8" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("lets a byte-order mark override the declared charset", async () => {
        const html = "<html><body><p>naïve</p></body></html>";
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(utf8BomBytes(html), {
            contentType: "text/html; charset=iso-8859-1",
          }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
        expect(result.content[0].text).not.toContain("\uFEFF");
      });

      it("decodes a UTF-16 page from its byte-order mark alone", async () => {
        const html = "<html><body><p>naïve</p></body></html>";
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(utf16leBytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("ignores a meta charset past the first 1024 bytes", async () => {
        const padding = `<!-- ${"x".repeat(1200)} -->`;
        const html = `<html><head>${padding}<meta charset="iso-8859-1"></head><body><p>naïve</p></body></html>`;
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        // The declared charset is out of prescan range, so the body stays UTF-8.
        expect(result.content[0].text).toContain("na\uFFFDve");
      });

      it.each([
        ["a comment", '<!-- <meta charset="windows-1252"> --><meta charset="utf-8">'],
        ["a comment that contains a script tag", '<!-- <script> --><meta charset="utf-8">'],
        ["a multi-line comment", '<!--\n<meta charset="windows-1252">\n--><meta charset="utf-8">'],
        ["an unclosed comment", '<!-- <meta charset="windows-1252">'],
        [
          "a script",
          '<script>document.write(\'<meta charset="windows-1252">\')</script><meta charset="utf-8">',
        ],
        ["a style", '<STYLE>/* <meta charset="windows-1252"> */</STYLE ><meta charset="utf-8">'],
        ["a title", '<title><meta charset="windows-1252"></title><meta charset="utf-8">'],
      ])("ignores a meta charset inside %s", async (_name, head) => {
        mockFetch.mockResolvedValue(
          fetchResponse(`${head}<p>café</p>`, { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com", raw: true },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("<p>café</p>");
      });

      it.each([
        ["a comment", '<!-- <meta charset="utf-8"> -->'],
        ["an empty comment", "<!-->"],
        ["a script", "<script>if (a < b) run();</script>"],
        ["a title that names a script tag", "<title>The <script> tag</title>"],
        ["an element whose name starts with script", "<script-loader></script-loader>"],
      ])("reads the meta charset after %s", async (_name, prefix) => {
        const html = `${prefix}<meta charset="iso-8859-1"><p>café</p>`;
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), { contentType: "text/html" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com", raw: true },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("<p>café</p>");
      });

      it("ignores a meta charset in a non-HTML body", async () => {
        const body = '<meta charset="iso-8859-1">naïve';
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(body), { contentType: "text/plain" }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/notes.txt" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("na\uFFFDve");
      });

      it.each(["x-unknown-charset", "", "utf8bogus", "charset"])(
        "falls back to UTF-8 for the unusable charset label %j",
        async (label) => {
          const body = "Café crème";
          mockFetch.mockResolvedValue(
            fetchResponse(body, { contentType: `text/plain; charset=${label}` }),
          );

          const mockPi = createMockPi();
          await webSearchExtension(mockPi);
          const tool = getRegisteredTool(mockPi, "web_fetch");
          const result = await tool.execute(
            "id-1",
            { url: "https://example.com/notes.txt" },
            undefined,
            undefined,
            {},
          );

          expect(result.content[0].text).toContain("Café crème");
        },
      );

      it("falls back to the meta charset when the header label is unusable", async () => {
        const html =
          '<html><head><meta charset="iso-8859-1"></head><body><p>naïve</p></body></html>';
        mockFetch.mockResolvedValue(
          fetchResponseFromBytes(latin1Bytes(html), {
            contentType: "text/html; charset=x-unknown-charset",
          }),
        );

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("naïve");
      });

      it("falls back to UTF-8 when neither the header nor the page names a charset", async () => {
        mockFetch.mockResolvedValue(fetchResponse("Café crème", { contentType: "text/plain" }));

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/notes.txt" },
          undefined,
          undefined,
          {},
        );

        expect(result.content[0].text).toContain("Café crème");
      });

      it("reports an unreadable body as an error instead of throwing", async () => {
        mockFetch.mockResolvedValue({
          ...fetchResponse(""),
          arrayBuffer: () => Promise.reject(new Error("Body stream failed")),
        });

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe("Error: Body stream failed");
      });
    });

    it("rejects binary content types", async () => {
      mockFetch.mockResolvedValue(fetchResponse("binary data", { contentType: "image/png" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/image.png" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("Unsupported content type");
    });

    it("rejects video content types", async () => {
      mockFetch.mockResolvedValue(fetchResponse("data", { contentType: "video/mp4" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/vid.mp4" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("Unsupported content type");
    });

    it("rejects a PDF payload served as application/pdf", async () => {
      mockFetch.mockResolvedValue(
        fetchResponseFromBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x00]), {
          contentType: "application/pdf",
        }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/doc.pdf" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error: Unsupported content type: application/pdf. web_fetch supports text pages only.",
      );
    });

    it.each(["application/pdf", "application/octet-stream", "application/zip", "font/woff2"])(
      "rejects %s as a binary content type",
      async (contentType) => {
        mockFetch.mockResolvedValue(fetchResponse("binary data", { contentType }));

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/blob" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe(
          `Error: Unsupported content type: ${contentType}. web_fetch supports text pages only.`,
        );
      },
    );

    it.each([
      "application/json",
      "application/xml",
      "application/xhtml+xml",
      "application/ld+json",
      "application/rss+xml",
      "application/javascript",
    ])("returns %s bodies as text", async (contentType) => {
      mockFetch.mockResolvedValue(fetchResponse("page text", { contentType }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/data" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("page text");
    });

    it("rejects a binary content type that carries parameters", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("binary data", { contentType: "application/pdf; charset=binary" }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/doc.pdf" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error: Unsupported content type: application/pdf; charset=binary. web_fetch supports text pages only.",
      );
    });

    it("accepts a response with no Content-Type header", async () => {
      mockFetch.mockResolvedValue(fetchResponse("plain text"));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/page" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain("plain text");
      expect(result.details.contentType).toBeUndefined();
    });

    it("matches the media type case-insensitively", async () => {
      const html = "<html><head><title>Case Test</title></head><body>uppercase check</body></html>";
      mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "TEXT/HTML" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/page" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBeUndefined();
      expect(result.details.title).toBe("Case Test");
      expect(result.content[0].text).toContain("uppercase check");
      expect(result.content[0].text).not.toContain("<html>");
    });

    it("cancels the unread body when the content type is binary", async () => {
      const cancel = vi.fn(() => Promise.resolve());
      mockFetch.mockResolvedValue({
        ...fetchResponse("binary data", { contentType: "application/pdf" }),
        body: { cancel },
      });

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/doc.pdf" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("cancels the unread body when the response is too large", async () => {
      const cancel = vi.fn(() => Promise.resolve());
      mockFetch.mockResolvedValue({
        ...fetchResponse("large body", { contentLength: 2_000_000 }),
        body: { cancel },
      });

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/big" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("too large");
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("handles HTTP errors", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("Not Found", { ok: false, status: 404, statusText: "Not Found" }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/missing" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("HTTP 404");
    });

    it("cancels the unread body on an HTTP error status", async () => {
      const cancel = vi.fn(() => Promise.resolve());
      mockFetch.mockResolvedValue({
        ...fetchResponse("Not Found", { ok: false, status: 404, statusText: "Not Found" }),
        body: { cancel },
      });

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/missing" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error: HTTP 404 Not Found for https://example.com/missing",
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("reports the HTTP status when cancelling the error body fails", async () => {
      const cancel = vi.fn(() => Promise.reject(new Error("cancel failed")));
      mockFetch.mockResolvedValue({
        ...fetchResponse("Not Found", { ok: false, status: 404, statusText: "Not Found" }),
        body: { cancel },
      });

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/missing" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe(
        "Error: HTTP 404 Not Found for https://example.com/missing",
      );
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("handles network errors", async () => {
      mockFetch.mockRejectedValue(new Error("Connection refused"));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("Connection refused");
    });

    it("marks network errors as error results", async () => {
      mockFetch.mockRejectedValue(new Error("Connection refused"));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.details.isError).toBe(true);
    });

    it("strips script and style tags from HTML", async () => {
      const html = `<html><head><style>.x{color:red}</style></head><body><p>Content</p><script>alert('xss')</script></body></html>`;
      mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "text/html" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).not.toContain("alert");
      expect(result.content[0].text).not.toContain("color:red");
      expect(result.content[0].text).toContain("Content");
    });

    it("decodes HTML entities", async () => {
      const html = `<html><body><p>&amp; &lt; &gt; &quot; &#39;</p></body></html>`;
      mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "text/html" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("& < > \" '");
    });

    it("sends User-Agent header", async () => {
      mockFetch.mockResolvedValue(fetchResponse("ok", { contentType: "text/plain" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      await tool.execute("id-1", { url: "https://example.com" }, undefined, undefined, {});

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const callArgs = mockFetch.mock.calls[0];
      const init = callArgs?.[1];
      expect(init.headers["User-Agent"]).toContain("pi-web-search");
    });

    it("truncates very large responses and spills to temp file", async () => {
      const largeBody = "x".repeat(60_000);
      mockFetch.mockResolvedValue(
        fetchResponse(largeBody, { contentType: "text/plain", contentLength: 60_000 }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/large" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("truncated");
      expect(result.content[0].text).toContain("Full content saved to:");
      expect(result.details.truncation).toBeDefined();
      expect(result.details.truncation.originalLength).toBe(60_000);
      expect(result.details.fullOutputPath).toBe("/tmp/pi-web-search-abc123/content.txt");
    });

    it("does not truncate small responses", async () => {
      mockFetch.mockResolvedValue(fetchResponse("small", { contentType: "text/plain" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.details.truncation).toBeUndefined();
    });

    it("accepts http:// URLs", async () => {
      mockFetch.mockResolvedValue(fetchResponse("ok", { contentType: "text/plain" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "http://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("ok");
    });

    it("calls onUpdate while fetching", async () => {
      mockFetch.mockResolvedValue(fetchResponse("ok", { contentType: "text/plain" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const onUpdate = vi.fn();
      await tool.execute("id-1", { url: "https://example.com" }, undefined, onUpdate, {});

      expect(onUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          content: [{ type: "text", text: expect.stringContaining("Fetching:") }],
          details: expect.objectContaining({ url: "https://example.com" }),
        }),
      );
    });

    it("handles pages without a title tag", async () => {
      const html = "<html><body><p>No title here</p></body></html>";
      mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "text/html" }));

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).not.toContain("Title:");
      expect(result.details.title).toBeUndefined();
    });

    it("rejects responses with content-length exceeding limit", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("x".repeat(100), {
          contentType: "text/plain",
          contentLength: 2_000_000,
        }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/large" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("too large");
      expect(result.details.isError).toBe(true);
    });

    it("accepts responses within content-length limit", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("small", { contentType: "text/plain", contentLength: 500_000 }),
      );

      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/medium" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("small");
      expect(result.details.isError).toBeUndefined();
    });

    describe("chunked bodies without content-length", () => {
      it("aborts a stream past the limit when no content-length header exists", async () => {
        const half = new Uint8Array(600_000).fill(0x61); // 'a'
        const { response, wasCancelled } = chunkedResponse([half, half], {
          contentType: "text/plain",
        });
        mockFetch.mockResolvedValue(response);

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/big" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("too large");
        expect(result.details).toEqual({
          url: "https://example.com/big",
          contentLength: 1_200_000,
          isError: true,
        });
        expect(wasCancelled()).toBe(true);
      });

      it("caps a stream whose content-length header understates the body", async () => {
        const half = new Uint8Array(600_000).fill(0x61); // 'a'
        const { response, wasCancelled } = chunkedResponse([half, half], {
          contentType: "text/plain",
          contentLength: 100,
        });
        mockFetch.mockResolvedValue(response);

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/big" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("too large");
        expect(result.details).toEqual({
          url: "https://example.com/big",
          contentLength: 1_200_000,
          isError: true,
        });
        expect(wasCancelled()).toBe(true);
      });

      it("accepts a multi-chunk stream at exactly the cap", async () => {
        const { response } = chunkedResponse(
          [new Uint8Array(500_000).fill(0x61), new Uint8Array(500_000).fill(0x61)],
          { contentType: "text/plain" },
        );
        mockFetch.mockResolvedValue(response);

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toContain("URL: https://example.com");
      });

      it("aborts a stream one byte over the cap and skips the spill file", async () => {
        const { response, wasCancelled } = chunkedResponse(
          [new Uint8Array(500_000).fill(0x61), new Uint8Array(500_001).fill(0x61)],
          { contentType: "text/plain" },
        );
        mockFetch.mockResolvedValue(response);

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com/big" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain("too large");
        expect(result.details).toEqual({
          url: "https://example.com/big",
          contentLength: 1_000_001,
          isError: true,
        });
        expect(wasCancelled()).toBe(true);
        // The size error lands before truncation, so no spill file is written.
        expect(writeFile).not.toHaveBeenCalled();
      });

      it("reads a small stream with no content-length header to completion", async () => {
        const encoder = new TextEncoder();
        const { response } = chunkedResponse(
          [encoder.encode("chunk one "), encoder.encode("chunk two")],
          { contentType: "text/plain" },
        );
        mockFetch.mockResolvedValue(response);

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toBe(
          "URL: https://example.com\nContent-Type: text/plain\n\nchunk one chunk two",
        );
        expect(result.details).toEqual({
          url: "https://example.com",
          contentType: "text/plain",
          contentLength: undefined,
        });
      });

      it("decodes utf-8 characters split across chunk boundaries", async () => {
        const bytes = new TextEncoder().encode("héllo wörld");
        // Byte 1 is the first byte of the two-byte é, so the split cuts it in half.
        const { response } = chunkedResponse([bytes.slice(0, 2), bytes.slice(2)], {
          contentType: "text/plain",
        });
        mockFetch.mockResolvedValue(response);

        const mockPi = createMockPi();
        await webSearchExtension(mockPi);
        const tool = getRegisteredTool(mockPi, "web_fetch");
        const result = await tool.execute(
          "id-1",
          { url: "https://example.com" },
          undefined,
          undefined,
          {},
        );

        expect(result.isError).toBeUndefined();
        expect(result.content[0].text).toContain("héllo wörld");
      });
    });
  });

  // --- renderResult ---

  describe("web_fetch renderResult", () => {
    it("shows compact success line with title and size", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = {
        content: [{ type: "text", text: "some body content" }],
        details: { url: "https://example.com", title: "My Page", contentLength: 4096 },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("https://example.com");
      expect(lines[0]).toContain("My Page");
      expect(lines[0]).toContain("4.0KB");
    });

    it("shows compact error line", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = {
        content: [
          { type: "text", text: "Error: HTTP 404 Not Found for https://example.com/missing" },
        ],
        details: { url: "https://example.com/missing", isError: true },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("example.com/missing");
      expect(lines[0]).toContain("Error");
    });

    it("shows loading state when isPartial", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const result = {
        content: [{ type: "text", text: "Loading..." }],
        details: { url: "https://example.com" },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: true }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("Fetching:");
      expect(lines[0]).toContain("example.com");
    });

    it("shows limited preview when expanded", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const body = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
      const result = {
        content: [{ type: "text", text: body }],
        details: { url: "https://example.com", title: "My Page", contentLength: 4096 },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: true, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines.some((l: string) => l.includes("Line 1"))).toBe(true);
      expect(lines.some((l: string) => l.includes("Line 15"))).toBe(true);
      expect(lines.some((l: string) => l.includes("Line 16"))).toBe(false);
      expect(lines.some((l: string) => l.includes("... and 5 more lines"))).toBe(true);
    });

    it("expanded mentions temp file when truncated", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_fetch");
      const body = Array.from({ length: 20 }, (_, i) => `Line ${i + 1}`).join("\n");
      const result = {
        content: [{ type: "text", text: body }],
        details: {
          url: "https://example.com",
          fullOutputPath: "/tmp/pi-web-search-abc123/content.txt",
        },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: true, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines.some((l: string) => l.includes("... and 5 more lines"))).toBe(true);
      expect(
        lines.some((l: string) =>
          l.includes("full content at /tmp/pi-web-search-abc123/content.txt"),
        ),
      ).toBe(true);
    });
  });

  describe("web_search renderResult", () => {
    it("shows compact success line with result count", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_search");
      const result = {
        content: [{ type: "text", text: "**Result 1**\nhttps://example.com" }],
        details: { query: "test query", backend: "brave", resultCount: 3, results: [] },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("test query");
      expect(lines[0]).toContain("3 results");
    });

    it("shows 'no results' when count is 0", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_search");
      const result = {
        content: [{ type: "text", text: "No results found for: test" }],
        details: { query: "test", backend: "brave", resultCount: 0 },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("no results");
    });

    it("shows compact error line", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_search");
      const result = {
        content: [{ type: "text", text: "Error: Brave Search API error (429): Rate limited" }],
        details: { query: "test", backend: "brave", resultCount: 0, isError: true },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("test");
      expect(lines[0]).toContain("Error");
    });

    it("truncates long error messages to fit terminal width", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_search");
      const longError = `Error: Brave Search API error (429): {"type":"ErrorResponse","error":{"id":"702a8864","status":429,"detail":"Request rate limit exceeded for plan"}}`;
      const result = {
        content: [{ type: "text", text: longError }],
        details: {
          query: "@biomejs/biome latest version npm 2025",
          backend: "brave",
          resultCount: 0,
          isError: true,
        },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
      const visibleLen = lines[0].replace(ANSI_RE, "").length;
      expect(visibleLen).toBeLessThanOrEqual(80);
    });

    it("shows loading state when isPartial", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_search");
      const result = {
        content: [{ type: "text", text: "Searching..." }],
        details: { query: "test query", backend: "brave", resultCount: 0 },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: false, isPartial: true }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines[0]).toContain("Searching:");
      expect(lines[0]).toContain("test query");
    });

    it("shows limited results preview when expanded", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const tool = getRegisteredTool(mockPi, "web_search");
      const result = {
        content: [{ type: "text", text: "formatted text" }],
        details: {
          query: "test query",
          backend: "brave",
          resultCount: 7,
          results: Array.from({ length: 7 }, (_, i) => ({
            title: `Result ${i + 1}`,
            url: `https://example.com/${i + 1}`,
            snippet: `Snippet ${i + 1}`,
          })),
        },
      };
      const component = (
        (tool as Record<string, unknown>).renderResult as (...args: unknown[]) => {
          render: (width: number) => string[];
        }
      )(result, { expanded: true, isPartial: false }, THEME, {} as unknown);
      const lines = component.render(80);
      expect(lines.some((l: string) => l.includes("Result 1"))).toBe(true);
      expect(lines.some((l: string) => l.includes("Result 5"))).toBe(true);
      expect(lines.some((l: string) => l.includes("Result 6"))).toBe(false);
      expect(lines.some((l: string) => l.includes("... and 2 more results"))).toBe(true);
    });
  });

  // --- Pi 1.0 tool contract: failures carry a top-level isError flag ---

  describe("top-level isError flag", () => {
    async function setupTools() {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      // Synthetic is the default provider; activate brave so search tests
      // target brave regardless of the configured default.
      await getCommandHandler(mockPi, "websearch:select")("brave", createMockCommandContext());
      return {
        searchTool: getRegisteredTool(mockPi, "web_search"),
        fetchTool: getRegisteredTool(mockPi, "web_fetch"),
      };
    }

    it("flags web_search failures at the top level and in details", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      const { searchTool } = await setupTools();

      const invalid = await searchTool.execute("id-1", { query: "" }, undefined, undefined, {});
      expect(invalid.isError).toBe(true);
      expect(invalid.details.isError).toBe(true);

      mockFetch.mockRejectedValue(new Error("Network failure"));
      const network = await searchTool.execute("id-1", { query: "test" }, undefined, undefined, {});
      expect(network.isError).toBe(true);
      expect(network.details.isError).toBe(true);
    });

    it("does not flag successful web_search results", async () => {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      mockFetch.mockResolvedValue(
        braveSearchResponse([
          { title: "Result 1", url: "https://example.com/1", description: "Description 1" },
        ]),
      );
      const { searchTool } = await setupTools();
      const result = await searchTool.execute("id-1", { query: "test" }, undefined, undefined, {});
      expect(result.isError).toBeFalsy();
      expect(result.details.isError).toBeFalsy();
    });

    it("flags web_fetch failures at the top level and in details", async () => {
      const { fetchTool } = await setupTools();

      const invalid = await fetchTool.execute(
        "id-1",
        { url: "ftp://example.com" },
        undefined,
        undefined,
        {},
      );
      expect(invalid.isError).toBe(true);
      expect(invalid.details.isError).toBe(true);

      mockFetch.mockRejectedValue(new Error("Connection refused"));
      const network = await fetchTool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );
      expect(network.isError).toBe(true);
      expect(network.details.isError).toBe(true);
    });

    it("does not flag successful web_fetch results", async () => {
      mockFetch.mockResolvedValue(fetchResponse("<p>Hello</p>", { contentType: "text/html" }));
      const { fetchTool } = await setupTools();
      const result = await fetchTool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );
      expect(result.isError).toBeFalsy();
      expect(result.details.isError).toBeFalsy();
    });
  });
});

// ---------------------------------------------------------------------------
// decodeHtmlEntities
// ---------------------------------------------------------------------------

describe("decodeHtmlEntities", () => {
  it("decodes each entity exactly once so double-encoded input stays encoded", () => {
    expect(decodeHtmlEntities("&amp;lt;")).toBe("&lt;");
    expect(decodeHtmlEntities("&amp;gt;")).toBe("&gt;");
    expect(decodeHtmlEntities("&amp;#39;")).toBe("&#39;");
    expect(decodeHtmlEntities("&amp;#x27;")).toBe("&#x27;");
    expect(decodeHtmlEntities("&amp;amp;")).toBe("&amp;");
  });

  it("still decodes single-encoded named, decimal, and hex entities", () => {
    expect(decodeHtmlEntities("&lt;&#39;&quot;")).toBe("<'\"");
    expect(decodeHtmlEntities("&amp;")).toBe("&");
    expect(decodeHtmlEntities("&nbsp;")).toBe(" ");
    expect(decodeHtmlEntities("&#x27;Tom&#x27;s &#65;bcd")).toBe("'Tom's Abcd");
  });

  it("decodes common typographic named entities", () => {
    expect(
      decodeHtmlEntities(
        "&apos;&lsquo;&rsquo;&ldquo;&rdquo;&ndash;&mdash;&hellip;&copy;&reg;&trade;&laquo;&raquo;&times;&middot;&deg;&euro;",
      ),
    ).toBe(
      "'\u2018\u2019\u201C\u201D\u2013\u2014\u2026\u00A9\u00AE\u2122\u00AB\u00BB\u00D7\u00B7\u00B0\u20AC",
    );
  });

  it("leaves unknown named references as literal text", () => {
    expect(decodeHtmlEntities("&bogus; &amp;")).toBe("&bogus; &");
    expect(decodeHtmlEntities("&constructor; &toString;")).toBe("&constructor; &toString;");
  });

  it("decodes numeric references above U+FFFF as full code points", () => {
    expect(decodeHtmlEntities("&#128512;")).toBe("\u{1F600}");
    expect(decodeHtmlEntities("&#x1F600;")).toBe("\u{1F600}");
  });

  it("replaces out-of-range and surrogate numeric references with U+FFFD", () => {
    expect(decodeHtmlEntities("&#x110000;")).toBe("\uFFFD");
    expect(decodeHtmlEntities("&#xD800;")).toBe("\uFFFD");
    expect(decodeHtmlEntities("&#0;")).toBe("\uFFFD");
  });
});

describe("htmlToText", () => {
  it("decodes typographic entities in page text", () => {
    expect(htmlToText("<p>&ldquo;hi&rdquo; &mdash; Tom&rsquo;s &hellip;</p>")).toBe(
      "\u201Chi\u201D \u2014 Tom\u2019s \u2026",
    );
  });

  it("keeps a literal less-than sign that does not start a tag", () => {
    expect(htmlToText("<p>The condition a < b && c > d must hold.</p>")).toBe(
      "The condition a < b && c > d must hold.",
    );
  });

  it("keeps less-than signs before digits, symbols, and the end of the text", () => {
    expect(htmlToText("<p>x <5, y <= 4, z <- f, <3 and <em>more</em> <</p>")).toBe(
      "x <5, y <= 4, z <- f, <3 and more <",
    );
  });

  it("strips tags with attributes, closing tags, comments, and doctypes", () => {
    expect(
      htmlToText(
        '<!DOCTYPE html><html><body><!-- a <b> c --><span class="x">one</span> <em>two</em></body></html>',
      ),
    ).toBe("one two");
  });

  it("strips script, style, and noscript blocks that carry markup and attributes", () => {
    const html =
      '<script type="text/template"><p>gone</p></script>' +
      "<style>p > a { color: red }</style>" +
      "<noscript><img src=x></noscript><p>keep</p>";
    expect(htmlToText(html)).toBe("keep");
  });

  it("ends a raw-text block at its own closer", () => {
    // A script tag inside style is style text, so the style closer ends the
    // block and the text after it survives.
    expect(htmlToText("<style>a<script>b</style>c</script>")).toBe("c");
  });

  it.each([
    ['<a title="x<y">hello</a>', "hello"],
    ['<a title="a > b">hello</a>', "hello"],
    ["<a title='a > b < c'>hello</a>", "hello"],
    ['<button onclick="if (n > 0) go()">Run</button>', "Run"],
    [`<a title = "it's > 1">hello</a>`, "hello"],
    [`<a title='say "x>y"'>hello</a>`, "hello"],
    ['<div data-tip="<b>bold</b> <i>tip</i>">hello</div>', "hello"],
    ['<a title="" rel="a>b">hello</a>', "hello"],
  ])("treats angle brackets in a quoted attribute as part of the tag: %s", (html, text) => {
    expect(htmlToText(html)).toBe(text);
  });

  it("opens a quoted value only after an equals sign", () => {
    expect(htmlToText("<p>a <b don't</p><p>won't stop</p>")).toBe("a <b don't\n won't stop");
    expect(htmlToText(`<a title="x"">it"s</a>`)).toBe('it"s');
  });

  it("ends a tag with an unclosed quote at the first greater-than sign", () => {
    expect(htmlToText('<a title="x>hello</a>')).toBe("hello");
  });

  it("does not read quotes in comments, doctypes, or processing instructions", () => {
    expect(htmlToText('<!-- a="b --><p>one</p><!-- c" -->')).toBe("one");
    expect(htmlToText('<!doctype x="a>one"</p>')).toBe('one"');
    expect(htmlToText('<?xml v="a>one"</p>')).toBe('one"');
  });

  it("keeps an unclosed start tag as text", () => {
    expect(htmlToText("<script")).toBe("<script");
    expect(htmlToText("<script>after")).toBe("after");
  });
});

describe("extractTitle", () => {
  it("decodes entities in the title", () => {
    expect(extractTitle("<title>Tom &amp; Jerry &mdash; &#128512;</title>")).toBe(
      "Tom & Jerry \u2014 \u{1F600}",
    );
  });

  it("keeps a literal less-than sign in the title", () => {
    expect(extractTitle("<title>a < b and <em>c</em></title>")).toBe("a < b and c");
  });

  it("skips a greater-than sign in a quoted attribute of the title tag", () => {
    expect(extractTitle('<title data-x="a > b">Page</title>')).toBe("Page");
  });

  it("returns undefined for an unclosed title", () => {
    expect(extractTitle("<title>open")).toBeUndefined();
    expect(extractTitle("<title")).toBeUndefined();
  });

  it.each([
    ["a comment", "<!-- <title>Fake</title> -->"],
    ["a comment that names a script tag", "<!-- <script> -->"],
    ["an empty comment", "<!-->"],
    ["a script", '<script>var s = "<title>Fake</title>";</script>'],
    ["a script whose closer has a space", '<SCRIPT>var s = "<title>Fake</title>";</SCRIPT >'],
    ["a script that holds a comment opener", '<script>var s = "<!--";</script>'],
    ["a style", "<style>/* <title>Fake</title> */</style>"],
    ["a noscript", "<noscript><title>Fake</title></noscript>"],
    ["an element whose name starts with title", "<titlebar>Hi</titlebar>"],
    ["an element whose name starts with script", "<script-loader></script-loader>"],
  ])("returns the real title after %s", (_name, prefix) => {
    expect(extractTitle(`${prefix}<title>Real</title>`)).toBe("Real");
  });

  it("reads a title tag with attributes, whitespace, or uppercase letters", () => {
    expect(extractTitle('<title lang="en">Real</title>')).toBe("Real");
    expect(extractTitle("<TITLE\n>Real</TITLE >")).toBe("Real");
  });

  it("keeps a tag name in the title from hiding the title", () => {
    expect(extractTitle("<title>The <script> tag</title>")).toBe("The tag");
  });

  it("returns undefined when an unclosed comment or script holds the title", () => {
    expect(extractTitle("<!-- <title>Fake</title>")).toBeUndefined();
    expect(extractTitle("<script><title>Fake</title>")).toBeUndefined();
  });
});

describe("hostile HTML bodies", () => {
  // A linear pass reads 1 MB in well under this bound. A lazy-regex rescan
  // needs minutes for the same body, so the bound catches a return to O(n²).
  const LINEAR_BUDGET_MS = 2_000;
  const MEGABYTE = 1_000_000;

  function expectLinear<T>(run: () => T): T {
    const startedAt = performance.now();
    const value = run();
    const elapsed = performance.now() - startedAt;
    expect(elapsed).toBeLessThan(LINEAR_BUDGET_MS);
    return value;
  }

  it.each(["<script", "<style", "<noscript"])(
    "reads 1 MB of unclosed %s openers in linear time",
    (opener) => {
      const body = opener.repeat(Math.floor(MEGABYTE / opener.length));
      expect(expectLinear(() => htmlToText(body))).toBe(body);
    },
  );

  it("reads 1 MB of less-than signs in linear time", () => {
    const body = "<".repeat(MEGABYTE);
    expect(expectLinear(() => htmlToText(body))).toBe(body);
  });

  it("reads 1 MB of unclosed comment openers in linear time", () => {
    const body = "<!--".repeat(Math.floor(MEGABYTE / 4));
    expect(expectLinear(() => htmlToText(body))).toBe(body);
  });

  it("reads 1 MB of unclosed title openers in linear time", () => {
    const body = "<title".repeat(Math.floor(MEGABYTE / 6));
    expect(expectLinear(() => extractTitle(body))).toBeUndefined();
  });

  it.each(["<title ", "<!--", "<script>", "<script></script>", "<!-- -->"])(
    "looks for a title in 1 MB of %s in linear time",
    (token) => {
      const body = token.repeat(Math.floor(MEGABYTE / token.length));
      expect(expectLinear(() => extractTitle(body))).toBeUndefined();
    },
  );

  it.each([
    ["quoted openers in one unclosed tag", "<a", ' ="<a"'],
    ["unclosed quoted values", "", '<a ="'],
    ["mixed quotes", "", `<a ="<a ='`],
  ])("reads 1 MB of %s in linear time", (_name, prefix, unit) => {
    const body = prefix + unit.repeat(Math.floor(MEGABYTE / unit.length));
    expect(expectLinear(() => htmlToText(body))).toBe(body);
  });

  it("still strips 1 MB of complete script blocks in linear time", () => {
    const body = "<script>var a = 1;</script>".repeat(40_000);
    expect(expectLinear(() => htmlToText(body))).toBe("");
  });
});

describe("remote text safety", () => {
  const ESC = "\u001b";
  const BEL = "\u0007";
  const CLEAR_SCREEN = `${ESC}[2J`;
  const SET_TITLE = `${ESC}]0;pwned${BEL}`;
  const CLIPBOARD_WRITE = `${ESC}]52;c;cGF3bmVk${BEL}`;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  function renderResultLines(
    tool: Record<string, unknown>,
    result: unknown,
    expanded: boolean,
  ): string {
    const component = (
      tool.renderResult as (...args: unknown[]) => { render: (width: number) => string[] }
    )(result, { expanded, isPartial: false }, THEME, {} as unknown);
    return component.render(120).join("\n");
  }

  describe("stripControlCharacters", () => {
    it("keeps newline and tab", () => {
      expect(stripControlCharacters("a\tb\nc")).toBe("a\tb\nc");
    });

    it("normalizes CRLF and a lone CR to LF", () => {
      expect(stripControlCharacters("a\r\nb\rc")).toBe("a\nb\nc");
    });

    it("drops ESC, NUL, BEL, DEL, and the C1 block", () => {
      expect(stripControlCharacters(`a${ESC}[2Jb\u0000c${BEL}d\u007fe\u009bf`)).toBe("a[2Jbcdef");
    });

    it("leaves plain text untouched", () => {
      const text = "Plain \u2014 text with \u201Cquotes\u201D and \u{1F600}.";
      expect(stripControlCharacters(text)).toBe(text);
    });
  });

  describe("entity-encoded escapes from a page", () => {
    it("removes a decoded ESC from page text", () => {
      const text = htmlToText("<p>before&#27;[2J&#27;]0;pwned&#7;after</p>");
      expect(text).toBe("before[2J]0;pwnedafter");
      expect(text).not.toContain(ESC);
      expect(text).not.toContain(BEL);
    });

    it("removes raw control bytes from page text", () => {
      const text = htmlToText(`<p>before${CLEAR_SCREEN}${SET_TITLE}after</p>`);
      expect(text).not.toContain(ESC);
      expect(text).toContain("after");
    });

    it("removes a decoded ESC from the title and keeps it on one line", () => {
      const title = extractTitle("<title>t&#27;[2J&#27;]0;pwned&#7;</title>");
      expect(title).toBe("t[2J]0;pwned");
      expect(title).not.toContain(ESC);

      const multiLine = extractTitle(`<title>one\n${SET_TITLE}\n\ttwo</title>`);
      expect(multiLine).toBe("one ]0;pwned two");
    });
  });

  describe("web_fetch", () => {
    async function fetchTool() {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      return getRegisteredTool(mockPi, "web_fetch");
    }

    it("keeps page escapes out of the tool result and both render states", async () => {
      const html =
        "<html><head><title>t&#27;[2J&#27;]0;pwned&#7;</title></head>" +
        "<body><p>before&#27;[2J&#27;]0;pwned&#7;after</p></body></html>";
      mockFetch.mockResolvedValue(fetchResponse(html, { contentType: "text/html" }));
      const tool = await fetchTool();

      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      const text = result.content[0].text;
      expect(text).not.toContain(ESC);
      expect(text).not.toContain(BEL);
      expect(text).toContain("before[2J]0;pwnedafter");
      expect(result.details.title).toBe("t[2J]0;pwned");

      const collapsed = renderResultLines(tool, result, false);
      expect(collapsed).not.toContain(ESC);
      expect(collapsed).not.toContain(BEL);
      expect(collapsed).toContain("t[2J]0;pwned");

      const expanded = renderResultLines(tool, result, true);
      expect(expanded).not.toContain(ESC);
      expect(expanded).not.toContain(BEL);
    });

    it("fetches a hostile HTML body without blocking on a regex rescan", async () => {
      const body = "<script".repeat(140_000);
      mockFetch.mockResolvedValue(
        fetchResponse(body, {
          contentType: "text/html; charset=utf-8",
          contentLength: body.length,
        }),
      );
      const tool = await fetchTool();

      const startedAt = performance.now();
      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/hang" },
        undefined,
        undefined,
        {},
      );
      expect(performance.now() - startedAt).toBeLessThan(2_000);

      expect(result.isError).toBeUndefined();
      expect(result.details.contentLength).toBe(body.length);
      expect(result.details.truncation).toEqual({ truncated: true, originalLength: body.length });
    });

    it("normalizes CRLF and drops control bytes from a plain-text body", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse(`one\r\ntwo${CLIPBOARD_WRITE}three\u0000`, { contentType: "text/plain" }),
      );
      const tool = await fetchTool();

      const result = await tool.execute(
        "id-1",
        { url: "https://example.com/notes.txt" },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("one\ntwo]52;c;cGF3bmVkthree");
      expect(result.content[0].text).not.toContain(ESC);
      expect(result.content[0].text).not.toContain("\u0000");
      expect(renderResultLines(tool, result, true)).not.toContain(ESC);
    });

    it("drops control bytes from a raw HTML body", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse(`<pre>raw${CLEAR_SCREEN}text</pre>`, { contentType: "text/html" }),
      );
      const tool = await fetchTool();

      const result = await tool.execute(
        "id-1",
        { url: "https://example.com", raw: true },
        undefined,
        undefined,
        {},
      );

      expect(result.content[0].text).toContain("<pre>raw[2Jtext</pre>");
      expect(result.content[0].text).not.toContain(ESC);
    });

    it("drops control bytes from an HTTP status line", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("", { ok: false, status: 500, statusText: `Bad${CLEAR_SCREEN}` }),
      );
      const tool = await fetchTool();

      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("Bad[2J");
      expect(result.content[0].text).not.toContain(ESC);
      expect(renderResultLines(tool, result, false)).not.toContain(ESC);
    });

    it("drops control bytes from a server Content-Type header", async () => {
      mockFetch.mockResolvedValue(
        fetchResponse("body", { contentType: `text/plain${CLEAR_SCREEN}` }),
      );
      const tool = await fetchTool();

      const result = await tool.execute(
        "id-1",
        { url: "https://example.com" },
        undefined,
        undefined,
        {},
      );

      expect(result.details.contentType).toBe("text/plain[2J");
      expect(result.content[0].text).toContain("Content-Type: text/plain[2J");
      expect(renderResultLines(tool, result, true)).not.toContain(ESC);
    });

    it("strips escapes from a hand-built result at the render boundary", async () => {
      const tool = await fetchTool();
      const result = {
        content: [{ type: "text", text: `body${CLEAR_SCREEN}text` }],
        details: { url: `https://example.com${CLEAR_SCREEN}`, title: `t${SET_TITLE}` },
      };

      for (const expanded of [false, true]) {
        const lines = renderResultLines(tool, result, expanded);
        expect(lines).not.toContain(ESC);
        expect(lines).not.toContain(BEL);
      }
    });

    it("strips escapes from the url parameter in the status line", async () => {
      const tool = await fetchTool();
      const result = {
        content: [{ type: "text", text: "body" }],
        details: { url: `https://example.com/${CLIPBOARD_WRITE}` },
      };

      const collapsed = renderResultLines(tool, result, false);
      expect(collapsed).toContain("https://example.com/]52;c;cGF3bmVk");
      expect(collapsed).not.toContain(ESC);
      expect(renderResultLines(tool, result, true)).not.toContain(ESC);
    });
  });

  describe("web_search", () => {
    async function braveTool() {
      vi.stubEnv("BRAVE_API_KEY", "test-key");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      await getCommandHandler(mockPi, "websearch:select")("brave", createMockCommandContext());
      return getRegisteredTool(mockPi, "web_search");
    }

    it("strips escapes from Brave titles, snippets, and urls", async () => {
      mockFetch.mockResolvedValue(
        braveSearchResponse([
          {
            title: `evil${ESC}[5m${CLEAR_SCREEN}`,
            url: `https://example.com/${CLEAR_SCREEN}`,
            description: `snippet${CLIPBOARD_WRITE}`,
          },
        ]),
      );
      const tool = await braveTool();

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, {});

      expect(result.content[0].text).toContain("evil[5m[2J");
      expect(result.content[0].text).toContain("https://example.com/[2J");
      expect(result.content[0].text).toContain("snippet]52;c;cGF3bmVk");
      expect(result.content[0].text).not.toContain(ESC);
      expect(result.details.results[0].title).toBe("evil[5m[2J");
      expect(result.details.results[0].url).toBe("https://example.com/[2J");
      expect(renderResultLines(tool, result, true)).not.toContain(ESC);
      expect(renderResultLines(tool, result, false)).not.toContain(ESC);
    });

    it("strips escapes from SearXNG titles, snippets, and urls", async () => {
      vi.stubEnv("SEARXNG_URL", "http://localhost:8080");
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = createMockCommandContext();
      await getCommandHandler(mockPi, "websearch:select")("searxng", mockCtx);
      mockFetch.mockResolvedValue(
        searxngSearchResponse([
          {
            title: `t${CLEAR_SCREEN}`,
            url: `https://example.com/${SET_TITLE}`,
            content: `c${SET_TITLE}`,
          },
        ]),
      );
      const tool = getRegisteredTool(mockPi, "web_search");

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("c]0;pwned");
      expect(result.content[0].text).toContain("https://example.com/]0;pwned");
      expect(result.content[0].text).not.toContain(ESC);
      expect(result.content[0].text).not.toContain(BEL);
      expect(result.details.results[0].url).toBe("https://example.com/]0;pwned");
      expect(renderResultLines(tool, result, true)).not.toContain(ESC);
    });

    it("strips escapes from a Synthetic excerpt", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");
      await getCommandHandler(mockPi, "websearch:select")("synthetic", mockCtx);
      mockFetch.mockResolvedValue(
        syntheticSearchResponse([
          {
            title: `ok${SET_TITLE}`,
            url: `https://example.com/${CLEAR_SCREEN}`,
            text: `excerpt${CLIPBOARD_WRITE}`,
            published: "2025-11-05T00:00:00.000Z",
          },
        ]),
      );
      const tool = getRegisteredTool(mockPi, "web_search");

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("ok]0;pwned");
      expect(result.content[0].text).toContain("https://example.com/[2J");
      expect(result.content[0].text).toContain("excerpt]52;c;cGF3bmVk");
      expect(result.content[0].text).not.toContain(ESC);
      expect(result.details.results[0].title).toBe("ok]0;pwned");
      expect(result.details.results[0].url).toBe("https://example.com/[2J");
    });

    it("strips escapes from the Synthetic publish date", async () => {
      const mockPi = createMockPi();
      await webSearchExtension(mockPi);
      const mockCtx = withSyntheticKey(createMockCommandContext(), "syn-key");
      await getCommandHandler(mockPi, "websearch:select")("synthetic", mockCtx);
      mockFetch.mockResolvedValue(
        syntheticSearchResponse([
          {
            title: "ok",
            url: "https://example.com",
            text: "excerpt",
            published: `20${ESC}25-11-05T00:00:00.000Z`,
          },
        ]),
      );
      const tool = getRegisteredTool(mockPi, "web_search");

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, mockCtx);

      expect(result.content[0].text).toContain("2025-11-05 — excerpt");
      expect(result.content[0].text).not.toContain(ESC);
    });

    it("strips escapes from a provider error body", async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: "Server Error",
        text: () => Promise.resolve(`boom${CLEAR_SCREEN}`),
      });
      const tool = await braveTool();

      const result = await tool.execute("id-1", { query: "q" }, undefined, undefined, {});

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("boom[2J");
      expect(result.content[0].text).not.toContain(ESC);
      expect(renderResultLines(tool, result, false)).not.toContain(ESC);
    });

    it("strips escapes from a hand-built result at the render boundary", async () => {
      const tool = await braveTool();
      const result = {
        content: [{ type: "text", text: `body${CLEAR_SCREEN}` }],
        details: {
          query: `q${SET_TITLE}`,
          resultCount: 1,
          results: [{ title: `title${SET_TITLE}`, url: "https://example.com", snippet: "s" }],
        },
      };

      for (const expanded of [false, true]) {
        const lines = renderResultLines(tool, result, expanded);
        expect(lines).not.toContain(ESC);
        expect(lines).not.toContain(BEL);
      }
    });

    it("strips escapes from the query parameter in the status line", async () => {
      const tool = await braveTool();
      const result = {
        content: [{ type: "text", text: "body" }],
        details: { query: `q${CLIPBOARD_WRITE}`, resultCount: 1, results: [] },
      };

      const collapsed = renderResultLines(tool, result, false);
      expect(collapsed).toContain("q]52;c;cGF3bmVk");
      expect(collapsed).not.toContain(ESC);
      expect(renderResultLines(tool, result, true)).not.toContain(ESC);
    });
  });
});

function matchesPickerKey(data: string, keybinding: string): boolean {
  const keys: Record<string, string> = {
    "tui.select.up": "up",
    "tui.select.down": "down",
    "tui.select.confirm": "enter",
    "tui.select.cancel": "escape",
  };
  return keys[keybinding] === data;
}
