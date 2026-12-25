/**
 * A figure for display. The server sends null for what it does not measure, which is not the same
 * as 0.
 */
export function figure(
  value: number | null | undefined,
  show: (value: number) => string = (v) => v.toLocaleString()
): string {
  return value == null ? 'not available' : show(value);
}

/** Whether a figure is above a limit. One that is not known is not. */
export function above(value: number | null | undefined, limit: number): boolean {
  return value != null && value > limit;
}
