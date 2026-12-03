/**
 * The /todos panel: a framed overlay listing the items, collapsed to a
 * "↓ N more" row when they exceed the overlay height, with the same
 * treatment as the context view (70% width, centered, up to 80% of terminal
 * height). Keys: esc/enter/q close, c clears completed items.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { PANEL_MAX_HEIGHT_FRACTION, PANEL_OVERLAY_OPTIONS } from "../../../lib/overlay-options.ts";
import { getTodoItems, removeCompletedTodoItems, type TodoItem } from "../../../lib/todos.ts";
import { type ModalFrameOptions, renderModalFrame } from "../../../lib/tui-frame.ts";
import { formatStyledKeyHints } from "../../../lib/ui-format.ts";
import { buildProgressLabel, itemLine, type WidgetTheme } from "./widget.ts";

const PANEL_TITLE = "Todos";
const EMPTY_LINE = "No items yet.";

/**
 * Frame rows outside the body: top border + bottom border.
 */
const FRAME_BORDER_ROWS = 2;

interface PanelLayout {
  /** Body rows the overlay cap leaves after the frame chrome. */
  bodyRows: number;
  /** Frame padding rows; tight caps drop them to keep the frame closed. */
  paddingY: number;
}

/**
 * Body rows and padding that fit the overlay's maxHeight (a fraction of the
 * terminal rows), so the bottom border and key hints are never clipped.
 * pi-tui slices overlays from the top when they exceed maxHeight, so the
 * body must be budgeted here rather than trusted to fit. Caps that cannot
 * hold the padding rows plus an item, the indicator and the hints trade the
 * padding for content.
 */
function panelLayout(rows: number): PanelLayout {
  const cap = Math.floor(rows * PANEL_MAX_HEIGHT_FRACTION);
  const paddingY = cap >= 7 ? 1 : 0;
  return { bodyRows: Math.max(0, cap - (FRAME_BORDER_ROWS + paddingY * 2)), paddingY };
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
  // The list overflows the budget: collapse it, reserving the hints row and,
  // while the budget allows, the indicator and the blank row around it, so
  // the body never exceeds the budget.
  if (bodyBudget <= 0) return [];
  const showBlank = bodyBudget >= 4;
  const showIndicator = bodyBudget >= 3;
  const visibleCount = Math.max(0, bodyBudget - 1 - (showIndicator ? 1 : 0) - (showBlank ? 1 : 0));
  const lines = itemLines.slice(0, visibleCount);
  if (showIndicator) lines.push(theme.fg("dim", `↓ ${items.length - visibleCount} more`));
  if (showBlank) lines.push("");
  lines.push(hints);
  return lines;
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
          const layout = rows > 0 ? panelLayout(rows) : undefined;
          if (layout) options.paddingY = layout.paddingY;
          return renderModalFrame(
            theme,
            width,
            buildPanelLines(theme, items, layout?.bodyRows),
            options,
          );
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
