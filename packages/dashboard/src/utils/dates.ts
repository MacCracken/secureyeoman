/** The day of an ISO time in the user's time zone, as a date input takes it (YYYY-MM-DD). */
export function localDay(iso: string): string {
  const at = new Date(iso);
  const pad = (n: number, digits = 2) => String(n).padStart(digits, '0');
  // Four digits for every year: while 2026 is typed, the input goes through 0002, 0020 and 0202,
  // and it is emptied if it is given back anything else
  return `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** The first moment of a day from a date input. Parsing the day alone would give midnight UTC. */
export function startOfDay(day: string): string {
  return new Date(`${day}T00:00:00`).toISOString();
}

/** The last moment of a day from a date input, so that a range up to it holds the whole day. */
export function endOfDay(day: string): string {
  return new Date(`${day}T23:59:59.999`).toISOString();
}
