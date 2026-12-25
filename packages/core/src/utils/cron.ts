/** When a cron expression is due, by the clock of the server. */

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of the month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of the week', min: 0, max: 7 },
];

/** One part of a field: `*`, `5`, `1-5`, and each of them with a step, for example every 15th. */
const PART = /^(?:\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/;

function parseField(text: string, { name, min, max }: (typeof FIELDS)[number]): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = PART.exec(part);
    const step = Number(match?.[3] ?? 1);
    const from = Number(match?.[1] ?? min);
    // `10/15` counts from 10 up to the end
    const to = Number(match?.[2] ?? (match?.[1] && !match[3] ? from : max));
    if (!match || step < 1 || from < min || to > max || from > to) {
      throw new Error(`"${part}" is no ${name} from ${min} to ${max}`);
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

/**
 * Whether the minute of a time is one that the expression names. Throws if it is not made of
 * `minute hour day-of-month month day-of-week` in numbers.
 */
export function parseCron(expression: string): (time: Date) => boolean {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== FIELDS.length) {
    throw new Error(`"${expression}" does not have the five fields of a cron expression`);
  }
  const [minutes, hours, days, months, weekdays] = fields.map((field, i) =>
    parseField(field, FIELDS[i]!)
  ) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  if (weekdays.has(7)) weekdays.add(0); // Sunday has two numbers
  // As cron has it: with both given, one of the two days is enough
  const eitherDay = !fields[2]!.startsWith('*') && !fields[4]!.startsWith('*');

  return (time) => {
    const day = days.has(time.getDate());
    const weekday = weekdays.has(time.getDay());
    return (
      minutes.has(time.getMinutes()) &&
      hours.has(time.getHours()) &&
      months.has(time.getMonth() + 1) &&
      (eitherDay ? day || weekday : day && weekday)
    );
  };
}
