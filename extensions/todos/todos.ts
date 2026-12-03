/**
 * Todo List Extension
 *
 * A persistent todo list the LLM manages with the `todo` tool and the user
 * inspects with /todos. The list renders as a ☐/☑ widget above the editor and
 * survives reloads. State lives in lib/todos.ts (shared store + persistence +
 * todos:changed events), so extensions like plan can populate or read the
 * list without depending on this extension.
 */

// --- Imports ---

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  addTodoItems,
  clearTodoItems,
  getTodoItems,
  markTodoItems,
  reconstructTodos,
  removeCompletedTodoItems,
  snapshotTodoItems,
  TODOS_CHANGED_EVENT,
} from "../../lib/todos.ts";
import { setStripWidget, WIDGET_PRIORITY_TODOS } from "../../lib/widget-strip.ts";
import { showTodosPanel } from "./src/panel.ts";
import { createTodosWidget } from "./src/widget.ts";

// --- Constants ---

const WIDGET_KEY = "todos";

// --- Extension ---

export default async function todosExtension(pi: ExtensionAPI) {
  // Session-scoped UI context for widget updates triggered by the event bus
  // (including mutations made by other extensions via lib/todos.ts).
  let uiCtx: ExtensionContext | undefined;

  function updateWidget(ctx: ExtensionContext | undefined) {
    if (!ctx?.hasUI) return;
    setStripWidget(ctx.ui, "aboveEditor", {
      key: WIDGET_KEY,
      priority: WIDGET_PRIORITY_TODOS,
      factory: getTodoItems(pi).length > 0 ? createTodosWidget(pi) : undefined,
    });
  }

  pi.events.on(TODOS_CHANGED_EVENT, () => {
    updateWidget(uiCtx);
  });

  // --- Tool ---

  pi.registerTool({
    name: "todo",
    label: "Todo",
    description:
      "Maintain a todo list shown as a widget above the editor. Actions: add new items, check or uncheck items by 1-based number (matching the list returned by this tool), list current items, or clear the list.",
    promptSnippet: "Track multi-step work with a visible todo list",
    promptGuidelines: [
      "Use todo with action add to create a checklist for multi-step tasks so progress stays visible in the UI.",
      "Use todo with action check to mark items complete as you finish them; item numbers are 1-based and match the list returned by this tool.",
    ],
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["add", "check", "uncheck", "clear", "list"],
          description: "Operation to perform",
        },
        items: {
          type: "array",
          items: { type: "string", description: "Text of a new todo item" },
          description: "Items to add (required for action add)",
        },
        ids: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "1-based item numbers to check or uncheck (required for check/uncheck)",
        },
      },
      required: ["action"],
    } as const,

    outputSchema: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "integer", minimum: 1 },
              text: { type: "string" },
              completed: { type: "boolean" },
            },
            required: ["id", "text", "completed"],
          },
        },
        error: { type: "string" },
      },
      required: ["items"],
    },

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const data = (error?: string) => ({
        items: getTodoItems(pi).map((item, index) => ({ id: index + 1, ...item })),
        ...(error ? { error } : {}),
      });
      const action = typeof params.action === "string" ? params.action : "";
      const listText = () =>
        getTodoItems(pi)
          .map((item, index) => `${index + 1}. ${item.completed ? "☑" : "☐"} ${item.text}`)
          .join("\n");

      if (action === "add") {
        const texts = Array.isArray(params.items)
          ? params.items.filter((text: unknown): text is string => typeof text === "string")
          : [];
        const added = addTodoItems(pi, texts);
        if (added === 0) {
          return {
            content: [
              { type: "text", text: "No items to add: provide at least one non-empty item." },
            ],
            details: { error: "no_items" },
            structuredContent: data("no_items"),
            isError: true,
          };
        }
        return {
          content: [{ type: "text", text: `Added ${added} item(s):\n${listText()}` }],
          details: { items: snapshotTodoItems(getTodoItems(pi)) },
          structuredContent: data(),
        };
      }

      if (action === "check" || action === "uncheck") {
        const ids = Array.isArray(params.ids)
          ? params.ids.filter((id: unknown): id is number => typeof id === "number")
          : [];
        if (ids.length === 0) {
          return {
            content: [
              {
                type: "text",
                text: `No item numbers provided for action ${action}. Provide ids matching the list returned by this tool.`,
              },
            ],
            details: { error: "no_ids" },
            structuredContent: data("no_ids"),
            isError: true,
          };
        }
        const result = markTodoItems(pi, ids, action === "check");
        const stateWord = action === "check" ? "complete" : "open";
        // One clause per outcome group, joined with semicolons, so an id that
        // was not marked never reads as part of the marked count.
        let head: string;
        let unknownClause = "";
        if (result.changed > 0) {
          const clauses = [`Marked ${result.changed} item(s)`];
          if (result.alreadyInState > 0) {
            const verb = result.alreadyInState === 1 ? "was" : "were";
            clauses.push(`${result.alreadyInState} ${verb} already ${stateWord}`);
          }
          if (result.unknownIds.length > 0) {
            clauses.push(`no item at ${result.unknownIds.join(", ")}`);
          }
          head = clauses.join("; ");
        } else if (result.alreadyInState > 0) {
          if (result.unknownIds.length > 0) {
            unknownClause = `; no item at ${result.unknownIds.join(", ")}`;
          }
          head = `No change: ${result.alreadyInState} item(s) already ${stateWord}`;
        } else {
          head = "No items matched the given numbers";
        }
        const text = `${head}${unknownClause}:\n${listText()}`;
        return {
          content: [{ type: "text", text }],
          details: { items: snapshotTodoItems(getTodoItems(pi)) },
          structuredContent: data(),
        };
      }

      if (action === "clear") {
        clearTodoItems(pi);
        return {
          content: [{ type: "text", text: "Todo list cleared." }],
          details: { items: [] },
          structuredContent: data(),
        };
      }

      if (action === "list") {
        const items = snapshotTodoItems(getTodoItems(pi));
        return {
          content: [
            {
              type: "text",
              text: items.length === 0 ? "Todo list is empty." : listText(),
            },
          ],
          details: { items },
          structuredContent: data(),
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `Unknown todo action: ${action}. Use add, check, uncheck, clear, or list.`,
          },
        ],
        details: { error: "unknown_action" },
        structuredContent: data("unknown_action"),
        isError: true,
      };
    },
  });

  // --- Commands ---

  pi.registerCommand("todos", {
    description: "Show the current todo list in a panel",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      if (!ctx.hasUI) return;
      await showTodosPanel(pi, ctx);
    },
  });

  pi.registerCommand("todos:clear", {
    description: "Clear the todo list",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      // Pi dispatches commands in every run mode, and only the panel needs a
      // UI. Mutate first; notify only when a UI can show the message.
      clearTodoItems(pi);
      if (ctx.hasUI) ctx.ui.notify("Todo list cleared.", "info");
    },
  });

  pi.registerCommand("todos:clear-completed", {
    description: "Remove completed items, keeping open ones",
    handler: async (_args, ctx: ExtensionCommandContext) => {
      const removed = removeCompletedTodoItems(pi);
      if (!ctx.hasUI) return;
      ctx.ui.notify(
        removed > 0 ? `Removed ${removed} completed item(s).` : "No completed items to remove.",
        "info",
      );
    },
  });

  // --- Lifecycle ---

  pi.on("session_start", async (_event, ctx) => {
    uiCtx = ctx;
    reconstructTodos(pi, ctx.sessionManager.getBranch());
    updateWidget(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    uiCtx = ctx;
    reconstructTodos(pi, ctx.sessionManager.getBranch());
    updateWidget(ctx);
  });

  pi.on("session_shutdown", async () => {
    uiCtx = undefined;
  });
}
