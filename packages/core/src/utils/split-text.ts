/**
 * Split a text into parts of at most `max` characters, where a reader expects a
 * break: at an empty line, a line end or a space, in this order.
 */
export function splitText(text: string, max?: number): string[] {
  if (!max || text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const window = rest.slice(0, max);
    const late = (at: number) => (at < max / 2 ? 0 : at);
    let cut =
      late(window.lastIndexOf('\n\n')) ||
      late(window.lastIndexOf('\n')) ||
      late(window.lastIndexOf(' '));
    if (!cut) {
      cut = max;
      // Not between the two halves of an emoji
      if (/[\uD800-\uDBFF]/.test(rest.charAt(cut - 1))) cut -= 1;
    }
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts.filter(Boolean);
}
