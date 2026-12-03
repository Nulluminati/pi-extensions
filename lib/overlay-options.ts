/** Overlay options shared with the context, background-jobs and todos panels. */
/**
 * The fraction of terminal height that PANEL_OVERLAY_OPTIONS' maxHeight
 * resolves to. Panel body budgets derive from it, so the budget and the cap
 * cannot drift apart.
 */
export const PANEL_MAX_HEIGHT_FRACTION = 0.8;

/**
 * Overlay options for the context modal: 70% wide, up to 80% of terminal
 * height, centered — the same treatment as the background-jobs panel.
 */
export const PANEL_OVERLAY_OPTIONS = {
  width: "70%",
  maxHeight: `${Math.round(PANEL_MAX_HEIGHT_FRACTION * 100)}%`,
  anchor: "center",
} as const;
