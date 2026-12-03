/**
 * The /todos panel: a framed overlay listing every item, the same treatment
 * as the context view (70% width, centered, up to 80% of terminal height).
 * Keys: esc/enter/q close, c clears completed items.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { PANEL_OVERLAY_OPTIONS } from "../../../lib/overlay-options.ts";
import { getTodoItems, removeCompletedTodoItems, type TodoItem } from "../../../lib/todos.ts";
import { type ModalFrameOptions, renderModalFrame } from "../../../lib/tui-frame.ts";
import { formatStyledKeyHints } from "../../../lib/ui-format.ts";
import { buildProgressLabel, itemLine, type WidgetTheme } from "./widget.ts";

const PANEL_TITLE = "Todos";
const EMPTY_LINE = "No items yet.";

/** The overlay caps the panel at this fraction of the terminal height. */
const MAX_HEIGHT_FRACTION = 0.8;
/**
 * Frame rows outside the body: top border + bottom border.
 */
const FRAME_BORDER_ROWS = 2;
/**
 * Frame padding rows: 1 above the body + 1 below.
 */
const FRAME_PADDING_ROWS = 2;

/**
 * Body rows that fit the overlay's maxHeight (80% of terminal rows), minus
 * the frame's border and padding rows, so the bottom border and key hints
 * are never clipped. pi-tui slices overlays from the top when they exceed
 * maxHeight, so the body must be budgeted here rather than trusted to fit.
 */
function bodyRowBudget(rows: number): number {
  const budget = Math.max(6, Math.floor(rows * MAX_HEIGHT_FRACTION));
  return Math.max(1, budget - (FRAME_BORDER_ROWS + FRAME_PADDING_ROWS));
}

function buildPanelLines(theme: WidgetTheme, items: TodoItem[], bodyBudget?: number): string[] {
  if (items.length === 0) return [theme.fg("dim", EMPTY_LINE)];
  const hints = formatStyledKeyHints(theme, [
    ["esc", "close"],
    ["enter", "close"],
    ["c", "clear done"],
  ]);
  const itemLines = items.map((item, index) => itemLine(theme, item, `${index + 1}. `));
  if (bodyBudget === undefined || itemLines.length + 2 <= bodyBudget) {
    return [...itemLines, "", hints];
  }
  // Window that leaves room for the indicator, the blank row and the hints,
  // so the list collapses instead of pushing the hints past the overlay cap.
  const visibleCount = Math.max(1, bodyBudget - 3);
  return [
    ...itemLines.slice(0, visibleCount),
    theme.fg("dim", `↓ ${items.length - visibleCount} more`),
    "",
    hints,
  ];
}

/** Opens the todos panel overlay. Resolves when the user closes it. */
export function showTodosPanel(pi: ExtensionAPI, ctx: ExtensionCommandContext): Promise<void> {
  return ctx.ui.custom<void>(
    (tui, theme: WidgetTheme, keybindings, done) => {
      return {
        render(width: number) {
          const items = getTodoItems(pi);
          const options: ModalFrameOptions = { title: PANEL_TITLE };
          if (items.length > 0) options.titleRight = buildProgressLabel(items);
          const rows = tui?.terminal?.rows ?? 0;
          const bodyBudget = rows > 0 ? bodyRowBudget(rows) : undefined;
          return renderModalFrame(theme, width, buildPanelLines(theme, items, bodyBudget), options);
        },
        invalidate() {},
        handleInput(data: string) {
          if (
            keybindings.matches(data, "tui.select.cancel") ||
            data === "\r" ||
            data.toLowerCase() === "q"
          ) {
            done();
            return;
          }
          if (data.toLowerCase() === "c") {
            removeCompletedTodoItems(pi);
          }
          tui.requestRender();
        },
      };
    },
    { overlay: true, overlayOptions: PANEL_OVERLAY_OPTIONS },
  );
}
