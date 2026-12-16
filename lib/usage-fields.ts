/** Read only object-shaped telemetry fields from untrusted JSONL values. */
export function usageFields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
