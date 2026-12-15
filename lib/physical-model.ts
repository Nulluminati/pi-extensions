// --- Physical model display ---
//
// Physical model specs ("provider/model-id") come from worker records and
// routed responses. Validation and display formatting are shared so the worker
// widget and status-bar title show the same label.

/** Validate a physical "provider/model-id" spec. Virtual model ids are rejected. */
export function validatePhysicalModelSpec(value: unknown): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > 512 ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._:/+@-]+$/.test(value)
  )
    return undefined;
  if (value.startsWith("virtual-models/")) return undefined;
  return value;
}

/** Format a physical model spec as "Name (provider)" for display. */
export function formatPhysicalModelLabel(modelSpec: string | undefined): string | undefined {
  const valid = validatePhysicalModelSpec(modelSpec);
  if (!valid) return undefined;
  const slash = valid.indexOf("/");
  const provider = valid.slice(0, slash);
  const id = valid.slice(slash + 1);
  const name = id.startsWith("hf:") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return `${name} (${provider})`;
}
