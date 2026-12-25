/**
 * Recharts 3 sorts tooltip rows and legend entries alphabetically by default.
 * This sorter keeps them in the order the series are declared.
 */
export function seriesOrder(dataKeys: readonly string[]) {
  return (item: { dataKey?: unknown }): number => dataKeys.indexOf(String(item.dataKey));
}
