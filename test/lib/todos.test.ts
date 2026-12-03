import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addTodoItems,
  clearTodoItems,
  getTodoItems,
  markTodoItems,
  reconstructTodos,
  removeCompletedTodoItems,
  setTodoItems,
  snapshotTodoItems,
  TODOS_ENTRY_TYPE,
} from "../../lib/todos.ts";
import { createMockPi } from "../mocks/pi-mocks.ts";

describe("todos store", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("setTodoItems replaces the list, persists, and publishes", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["  one  ", "", "two"]);

    expect(getTodoItems(mockPi)).toEqual([
      { text: "one", completed: false },
      { text: "two", completed: false },
    ]);
    expect(mockPi.appendEntry).toHaveBeenCalledWith("todos-state", {
      items: [
        { text: "one", completed: false },
        { text: "two", completed: false },
      ],
    });
    expect(mockPi.events.emit).toHaveBeenCalledWith("todos:changed", {
      items: [
        { text: "one", completed: false },
        { text: "two", completed: false },
      ],
    });
  });

  it("addTodoItems appends and returns the added count", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one"]);
    mockPi.appendEntry.mockClear();

    expect(addTodoItems(mockPi, ["two", "", "three"])).toBe(2);
    expect(getTodoItems(mockPi).map((item) => item.text)).toEqual(["one", "two", "three"]);
    expect(mockPi.appendEntry).toHaveBeenCalledWith("todos-state", {
      items: [
        { text: "one", completed: false },
        { text: "two", completed: false },
        { text: "three", completed: false },
      ],
    });
    expect(mockPi.events.emit).toHaveBeenCalledWith("todos:changed", expect.any(Object));
  });

  it("addTodoItems with only empty text does not persist or publish", () => {
    const mockPi = createMockPi();
    expect(addTodoItems(mockPi, ["  "])).toBe(0);
    expect(mockPi.appendEntry).not.toHaveBeenCalled();
    expect(mockPi.events.emit).not.toHaveBeenCalled();
  });

  it("markTodoItems reports changed, already-in-state, and unknown ids separately", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one", "two", "three"]);
    mockPi.appendEntry.mockClear();

    expect(markTodoItems(mockPi, [1, 3], true)).toEqual({
      changed: 2,
      alreadyInState: 0,
      unknownIds: [],
    });
    expect(getTodoItems(mockPi).map((item) => item.completed)).toEqual([true, false, true]);

    // Unchecking
    expect(markTodoItems(mockPi, [1], false)).toEqual({
      changed: 1,
      alreadyInState: 0,
      unknownIds: [],
    });
    expect(getTodoItems(mockPi)[0]?.completed).toBe(false);

    // An id already in the requested state is matched, not unknown
    expect(markTodoItems(mockPi, [2], true)).toEqual({
      changed: 1,
      alreadyInState: 0,
      unknownIds: [],
    });
    expect(markTodoItems(mockPi, [2], true)).toEqual({
      changed: 0,
      alreadyInState: 1,
      unknownIds: [],
    });

    // Duplicate ids count once, including for already-in-state
    expect(markTodoItems(mockPi, [2, 2], true)).toEqual({
      changed: 0,
      alreadyInState: 1,
      unknownIds: [],
    });

    // Out-of-range ids are reported
    expect(markTodoItems(mockPi, [99], true)).toEqual({
      changed: 0,
      alreadyInState: 0,
      unknownIds: [99],
    });
  });

  it("markTodoItems splits mixed ids into changed, already-in-state, and unknown", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one", "two", "three"]);
    markTodoItems(mockPi, [1], true);
    mockPi.appendEntry.mockClear();
    mockPi.events.emit.mockClear();

    expect(markTodoItems(mockPi, [1, 2, 99, 99], true)).toEqual({
      changed: 1,
      alreadyInState: 1,
      unknownIds: [99],
    });
    expect(getTodoItems(mockPi).map((item) => item.completed)).toEqual([true, true, false]);
    expect(mockPi.appendEntry).toHaveBeenCalledTimes(1);
    expect(mockPi.events.emit).toHaveBeenCalledTimes(1);
  });

  it("snapshotTodoItems returns a detached copy of the list", () => {
    const items = [{ text: "a", completed: false }];
    const snapshot = snapshotTodoItems(items);

    items.push({ text: "b", completed: false });
    const first = items[0];
    if (first) first.completed = true;

    expect(snapshot).toEqual([{ text: "a", completed: false }]);
  });

  it("markTodoItems does not persist when nothing changed", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one"]);
    markTodoItems(mockPi, [1], true); // make item 1 complete
    mockPi.appendEntry.mockClear();
    mockPi.events.emit.mockClear();

    markTodoItems(mockPi, [5], true); // unknown id
    markTodoItems(mockPi, [1], true); // already in the requested state
    expect(mockPi.appendEntry).not.toHaveBeenCalled();
    expect(mockPi.events.emit).not.toHaveBeenCalled();
  });

  it("clearTodoItems empties the list and publishes once", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one", "two"]);
    mockPi.appendEntry.mockClear();
    mockPi.events.emit.mockClear();

    clearTodoItems(mockPi);
    expect(getTodoItems(mockPi)).toEqual([]);
    expect(mockPi.appendEntry).toHaveBeenCalledWith("todos-state", { items: [] });
    expect(mockPi.events.emit).toHaveBeenCalledWith("todos:changed", { items: [] });

    // Clearing an empty list is a no-op
    mockPi.appendEntry.mockClear();
    clearTodoItems(mockPi);
    expect(mockPi.appendEntry).not.toHaveBeenCalled();
  });

  it("removeCompletedTodoItems keeps open items and returns the removed count", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one", "two", "three"]);
    markTodoItems(mockPi, [1, 3], true);
    mockPi.appendEntry.mockClear();
    mockPi.events.emit.mockClear();

    expect(removeCompletedTodoItems(mockPi)).toBe(2);
    expect(getTodoItems(mockPi)).toEqual([{ text: "two", completed: false }]);
    expect(mockPi.appendEntry).toHaveBeenCalledWith("todos-state", {
      items: [{ text: "two", completed: false }],
    });
    expect(mockPi.events.emit).toHaveBeenCalledWith("todos:changed", {
      items: [{ text: "two", completed: false }],
    });
  });

  it("removeCompletedTodoItems with nothing completed is a no-op", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one"]);
    mockPi.appendEntry.mockClear();
    mockPi.events.emit.mockClear();

    expect(removeCompletedTodoItems(mockPi)).toBe(0);
    expect(getTodoItems(mockPi)).toHaveLength(1);
    expect(mockPi.appendEntry).not.toHaveBeenCalled();
    expect(mockPi.events.emit).not.toHaveBeenCalled();
  });

  it("reconstructTodos restores the last persisted snapshot", () => {
    const mockPi = createMockPi();
    reconstructTodos(mockPi, [
      {
        type: "custom",
        customType: "todos-state",
        data: { items: [{ text: "stale", completed: false }] },
      },
      {
        type: "custom",
        customType: "todos-state",
        data: {
          items: [{ text: "current", completed: true }, { text: "junk" }],
        },
      },
    ]);

    // Invalid items are filtered; the last snapshot wins.
    expect(getTodoItems(mockPi)).toEqual([{ text: "current", completed: true }]);
  });

  it("reconstructTodos with no entries leaves the store empty", () => {
    const mockPi = createMockPi();
    setTodoItems(mockPi, ["one"]);
    reconstructTodos(mockPi, [{ type: "message", message: { role: "user", content: "hi" } }]);
    expect(getTodoItems(mockPi)).toEqual([]);
  });
});

/**
 * The store persists through pi.appendEntry, which hands the data to
 * SessionManager.appendCustomEntry. That method keeps the data object by
 * reference, so a snapshot stays correct only if the store never mutates an
 * object graph that it has already persisted.
 */
describe("todos store persisted through the real SessionManager", () => {
  let scratchDir: string;
  let sessionManager: SessionManager;
  let mockPi: ReturnType<typeof createMockPi>;

  beforeEach(async () => {
    vi.resetAllMocks();
    scratchDir = await mkdtemp(join(tmpdir(), "pi-todos-snapshots-"));
    sessionManager = SessionManager.create(scratchDir, scratchDir);
    // A session file is written only after the first user message.
    sessionManager.appendMessage({ role: "user", content: "plan the work", timestamp: 0 });
    mockPi = createMockPi();
    mockPi.appendEntry = vi.fn((customType: string, data?: unknown) => {
      sessionManager.appendCustomEntry(customType, data);
    });
  });

  afterEach(async () => {
    await rm(scratchDir, { recursive: true, force: true });
  });

  function todoSnapshots(): unknown[] {
    return sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === TODOS_ENTRY_TYPE)
      .map((entry) => (entry as { data?: { items?: unknown } }).data?.items);
  }

  const openPair = [
    { text: "a", completed: false },
    { text: "b", completed: false },
  ];

  it("publishes a detached copy, so a subscriber can keep the payload", () => {
    addTodoItems(mockPi, ["a"]);
    const firstPayload = mockPi.events.emit.mock.calls[0]?.[1] as unknown as {
      items: unknown;
    };

    addTodoItems(mockPi, ["b"]);
    markTodoItems(mockPi, [1], true);

    expect(firstPayload.items).toEqual([{ text: "a", completed: false }]);
  });

  it("keeps an appended snapshot unchanged when later items are added", () => {
    addTodoItems(mockPi, ["a"]);
    addTodoItems(mockPi, ["b"]);

    expect(todoSnapshots()).toEqual([[{ text: "a", completed: false }], openPair]);
  });

  it("keeps an appended snapshot unchanged when an item is marked complete", () => {
    addTodoItems(mockPi, ["a", "b"]);
    markTodoItems(mockPi, [1], true);

    expect(todoSnapshots()).toEqual([openPair, [{ text: "a", completed: true }, openPair[1]]]);
  });

  it("restores the snapshot at the session-tree leaf, not the newest list", () => {
    addTodoItems(mockPi, ["a", "b"]);
    const afterAddId = sessionManager.getLeafId();
    if (!afterAddId) throw new Error("add did not persist a snapshot");
    markTodoItems(mockPi, [1], true);

    // Tree navigation moves the leaf back to the snapshot taken right after add.
    sessionManager.branch(afterAddId);

    expect(reconstructTodos(mockPi, sessionManager.getBranch())).toEqual(openPair);
    expect(getTodoItems(mockPi)).toEqual(openPair);
  });

  it("writes the snapshot of the fork point into the branched session file", async () => {
    addTodoItems(mockPi, ["a", "b"]);
    const afterAddId = sessionManager.getLeafId();
    if (!afterAddId) throw new Error("add did not persist a snapshot");
    markTodoItems(mockPi, [1], true);

    const forkedPath = sessionManager.createBranchedSession(afterAddId);
    if (!forkedPath) throw new Error("session did not create a branched file");

    const forkedSnapshots = (await readFile(forkedPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type?: string; customType?: string; data?: unknown })
      .filter((entry) => entry.type === "custom" && entry.customType === TODOS_ENTRY_TYPE)
      .map((entry) => (entry.data as { items?: unknown }).items);

    expect(forkedSnapshots).toEqual([openPair]);
  });

  it("reconstructTodos returns a copy, so later edits do not rewrite branch entries", () => {
    addTodoItems(mockPi, ["a"]);
    const restored = reconstructTodos(mockPi, sessionManager.getBranch());
    markTodoItems(mockPi, [1], true);

    expect(restored).toEqual([{ text: "a", completed: false }]);
    expect(todoSnapshots()).toEqual([
      [{ text: "a", completed: false }],
      [{ text: "a", completed: true }],
    ]);
  });
});
