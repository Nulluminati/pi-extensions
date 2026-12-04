import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxToolCall,
  type ToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import backgroundJobsExtension from "../../extensions/background-jobs/background-jobs.ts";
import todosExtension from "../../extensions/todos/todos.ts";
import { TODOS_ENTRY_TYPE, type TodoItem } from "../../lib/todos.ts";
import { createPiSession, type PiSession } from "../harness/pi-session.ts";

let harness: PiSession | undefined;

afterEach(async () => {
  await harness?.dispose();
  harness = undefined;
});

function callTool(name: string, args: ToolCall["arguments"]): AssistantMessage {
  return fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
}

function toolResults(session: PiSession["session"]) {
  return session.messages.filter((message) => message.role === "toolResult");
}

function processIsGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe("todos in a real Pi session", () => {
  it("adds items through the tool and persists them as a session entry", async () => {
    harness = await createPiSession({
      extensions: [todosExtension],
      responses: [
        callTool("todo", { action: "add", items: ["write tests", "ship"] }),
        fauxAssistantMessage("done"),
      ],
    });

    await harness.session.prompt("plan the work");

    expect(toolResults(harness.session)).toMatchObject([
      {
        toolName: "todo",
        isError: false,
        content: [{ type: "text", text: "Added 2 item(s):\n1. ☐ write tests\n2. ☐ ship" }],
      },
    ]);
    const persisted = harness.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === TODOS_ENTRY_TYPE);
    expect(persisted.at(-1)).toMatchObject({
      data: {
        items: [
          { text: "write tests", completed: false },
          { text: "ship", completed: false },
        ],
      },
    });
  });

  it("restores persisted items on session_start", async () => {
    harness = await createPiSession({
      extensions: [todosExtension],
      setup: (sessionManager) => {
        sessionManager.appendCustomEntry(TODOS_ENTRY_TYPE, {
          items: [{ text: "carried over", completed: true }],
        });
      },
      responses: [callTool("todo", { action: "list" }), fauxAssistantMessage("done")],
    });

    await harness.session.prompt("what is left?");

    expect(toolResults(harness.session)).toMatchObject([
      { toolName: "todo", content: [{ type: "text", text: "1. ☑ carried over" }] },
    ]);
  });

  it.each([
    ["todos:clear", [{ text: "keep me", completed: false }], []],
    [
      "todos:clear-completed",
      [
        { text: "keep me", completed: false },
        { text: "done already", completed: true },
      ],
      [{ text: "keep me", completed: false }],
    ],
  ] as Array<[string, TodoItem[], TodoItem[]]>)(
    "runs /%s from a prompt in rpc mode, where there is no UI",
    async (command, startItems, expectedItems) => {
      harness = await createPiSession({
        extensions: [todosExtension],
        mode: "rpc",
        setup: (sessionManager) => {
          if (startItems.length > 0) {
            sessionManager.appendCustomEntry(TODOS_ENTRY_TYPE, { items: startItems });
          }
        },
      });

      await harness.session.prompt(`/${command}`);

      const persisted = harness.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === TODOS_ENTRY_TYPE);
      expect(persisted.at(-1)).toMatchObject({ data: { items: expectedItems } });
      // The command runs without a model turn, so the list must change through
      // the command handler alone.
      expect(harness.requests).toHaveLength(0);
    },
  );

  it.each([
    [
      { action: "check" },
      "No item numbers provided for action check. Provide ids matching the list returned by this tool.",
    ],
    [{ action: "add", items: [] }, "No items to add: provide at least one non-empty item."],
    // An unknown action never reaches execute in a real session: Pi's schema
    // validation rejects it first, with its own recoverable error.
  ])("keeps the turn alive after the recoverable error for %j", async (args, text) => {
    harness = await createPiSession({
      extensions: [todosExtension],
      responses: [callTool("todo", args), fauxAssistantMessage("I will correct that call.")],
    });

    await harness.session.prompt("track the work");

    // The error must reach the model, so it needs a second request to recover.
    expect(harness.requests).toHaveLength(2);
    expect(toolResults(harness.session)).toMatchObject([
      { toolName: "todo", isError: true, content: [{ type: "text", text }] },
    ]);
    expect(harness.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I will correct that call." }],
    });
  });
});

describe("background-jobs in a real Pi session", () => {
  it("stops running jobs on session_shutdown", async () => {
    harness = await createPiSession({
      extensions: [backgroundJobsExtension],
      mode: "rpc",
      responses: [
        callTool("background", { command: "sleep 30", label: "sleeper" }),
        fauxAssistantMessage("started"),
      ],
    });
    await harness.session.prompt("start a long job");
    const [started] = toolResults(harness.session);
    const pid = (started?.details as { pid?: number } | undefined)?.pid;
    if (pid === undefined) throw new Error("background tool returned no pid");
    expect(processIsGone(pid)).toBe(false);

    await harness.shutdown();

    await expect.poll(() => processIsGone(pid), { timeout: 5_000 }).toBe(true);
  });

  it("keeps the turn alive after an unknown job id so the model can recover", async () => {
    harness = await createPiSession({
      extensions: [backgroundJobsExtension],
      mode: "rpc",
      responses: [
        callTool("jobs", { action: "status", jobId: 99 }),
        fauxAssistantMessage("I will list the jobs first."),
      ],
    });

    await harness.session.prompt("check job 99");

    // The error must reach the model, so it needs a second request to recover.
    expect(harness.requests).toHaveLength(2);
    expect(toolResults(harness.session)).toMatchObject([
      { toolName: "jobs", isError: true, content: [{ type: "text", text: "No job #99." }] },
    ]);
    expect(harness.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I will list the jobs first." }],
    });
  });

  it("keeps the turn alive after an invalid wake pattern", async () => {
    harness = await createPiSession({
      extensions: [backgroundJobsExtension],
      mode: "rpc",
      responses: [
        callTool("background", { command: "npm test", wake_on_pattern: "([bad" }),
        fauxAssistantMessage("I will fix the pattern."),
      ],
    });

    await harness.session.prompt("start the tests");

    expect(harness.requests).toHaveLength(2);
    const [result] = toolResults(harness.session);
    expect(result).toMatchObject({ toolName: "background", isError: true });
    expect((result?.content[0] as { text?: string } | undefined)?.text).toContain(
      "Invalid wake_on_pattern",
    );
    expect(harness.session.messages.at(-1)).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "I will fix the pattern." }],
    });
  });
});
