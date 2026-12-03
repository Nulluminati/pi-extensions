/**
 * Shared todo-list store for Pi extensions.
 *
 * Owns per-instance todo state (keyed by the ExtensionAPI), persists it as a
 * "todos-state" session entry, and publishes every change on the pi.events
 * bus as "todos:changed". The todos extension registers the `todo` tool, the
 * widget, and the /todos commands; other extensions (for example plan) read
 * or replace the list through this module without depending on that
 * extension, so plan keeps working when todos is not loaded.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TODOS_ENTRY_TYPE = "todos-state";
export const TODOS_CHANGED_EVENT = "todos:changed";

export interface TodoItem {
  text: string;
  completed: boolean;
}

interface TodosStore {
  items: TodoItem[];
}

const stores = new WeakMap<ExtensionAPI, TodosStore>();

function getStore(pi: ExtensionAPI): TodosStore {
  let store = stores.get(pi);
  if (!store) {
    store = { items: [] };
    stores.set(pi, store);
  }
  return store;
}

function isValidItem(value: unknown): value is TodoItem {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as TodoItem).text === "string" &&
    typeof (value as TodoItem).completed === "boolean"
  );
}

/**
 * Detached copy of a todo list. The store and `getTodoItems` hand out live
 * references, so anything that keeps a list (a session snapshot, an event
 * payload, a tool result) must copy it first. A later change to the store then
 * cannot rewrite what the reader holds.
 */
export function snapshotTodoItems(items: TodoItem[]): TodoItem[] {
  return items.map((item) => ({ ...item }));
}

/**
 * Appends a snapshot of the list as a session entry. The entry keeps its data
 * object by reference, so persist a copy.
 */
function persist(pi: ExtensionAPI, items: TodoItem[]): void {
  pi.appendEntry(TODOS_ENTRY_TYPE, { items: snapshotTodoItems(items) });
}

/** Publishes a detached copy, so a subscriber can keep the payload. */
function publish(pi: ExtensionAPI, items: TodoItem[]): void {
  pi.events.emit(TODOS_CHANGED_EVENT, { items: snapshotTodoItems(items) });
}

/**
 * Current todo list (ordered as displayed). The array is live: the next
 * mutation can change it. Copy it with `snapshotTodoItems` to keep it.
 */
export function getTodoItems(pi: ExtensionAPI): TodoItem[] {
  return getStore(pi).items;
}

/** Replaces the whole list (used by plan when a plan is approved). */
export function setTodoItems(pi: ExtensionAPI, texts: string[]): void {
  const store = getStore(pi);
  store.items = texts
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .map((text) => ({ text, completed: false }));
  persist(pi, store.items);
  publish(pi, store.items);
}

/** Appends items; returns how many were added. */
export function addTodoItems(pi: ExtensionAPI, texts: string[]): number {
  const store = getStore(pi);
  const added = texts
    .map((text) => text.trim())
    .filter((text) => text.length > 0)
    .map((text) => ({ text, completed: false }));
  store.items.push(...added);
  if (added.length > 0) {
    persist(pi, store.items);
    publish(pi, store.items);
  }
  return added.length;
}

/**
 * Outcome of a mark request, split by what happened to each requested id.
 * `changed` counts items whose state flipped, `alreadyInState` counts ids that
 * exist but were already in the requested state, and `unknownIds` lists ids
 * with no item at that position (sorted ascending).
 */
export interface MarkTodoItemsResult {
  changed: number;
  alreadyInState: number;
  unknownIds: number[];
}

/**
 * Marks items complete or incomplete by 1-based index (matching the displayed
 * list). Each requested id is counted once and lands in exactly one outcome.
 * Persists and publishes only when something changed.
 */
export function markTodoItems(
  pi: ExtensionAPI,
  indices: number[],
  completed: boolean,
): MarkTodoItemsResult {
  const store = getStore(pi);
  const targets = new Set<number>();
  const unknown = new Set<number>();
  let alreadyInState = 0;
  for (const index of new Set(indices)) {
    const item = store.items[index - 1];
    if (!item) {
      unknown.add(index);
    } else if (item.completed !== completed) {
      targets.add(index - 1);
    } else {
      alreadyInState += 1;
    }
  }
  if (targets.size > 0) {
    // Replace the changed items instead of editing them. Never mutate an item
    // after it leaves the store: event payloads and tool results may still
    // reference it.
    store.items = store.items.map((item, position) =>
      targets.has(position) ? { ...item, completed } : item,
    );
    persist(pi, store.items);
    publish(pi, store.items);
  }
  return { changed: targets.size, alreadyInState, unknownIds: [...unknown].sort((a, b) => a - b) };
}

/** Clears the list. */
export function clearTodoItems(pi: ExtensionAPI): void {
  const store = getStore(pi);
  if (store.items.length === 0) return;
  store.items = [];
  persist(pi, store.items);
  publish(pi, store.items);
}

/** Removes completed items, keeping open ones. Returns how many were removed. */
export function removeCompletedTodoItems(pi: ExtensionAPI): number {
  const store = getStore(pi);
  const remaining = store.items.filter((item) => !item.completed);
  const removed = store.items.length - remaining.length;
  if (removed === 0) return 0;
  store.items = remaining;
  persist(pi, store.items);
  publish(pi, store.items);
  return removed;
}

/**
 * Rebuilds the store from session entries (the last persisted snapshot wins,
 * matching how pi appends entries over time). Call from session_start and
 * session_tree handlers; idempotent, safe to call from several extensions.
 */
export function reconstructTodos(pi: ExtensionAPI, entries: unknown[]): TodoItem[] {
  const store = getStore(pi);
  store.items = [];
  for (const entry of entries as Array<{ type?: string; customType?: string; data?: unknown }>) {
    if (entry?.type !== "custom" || entry.customType !== TODOS_ENTRY_TYPE) continue;
    const data = entry.data as { items?: unknown } | undefined;
    if (Array.isArray(data?.items)) {
      store.items = data.items.filter(isValidItem).map((item) => ({ ...item }));
    }
  }
  return store.items;
}
