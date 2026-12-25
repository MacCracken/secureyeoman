import { useSearchParams } from 'react-router-dom';

/**
 * The open tab of a page, kept in its address (`?tab=`), so that a link, a reload and the way back
 * from another page show the tab that was meant. `fallback` is open when the address names none;
 * `aliases` are other names that links use. Choosing a tab replaces the entry in the history:
 * "back" leaves the page.
 */
export function useTabParam<T extends string>(
  tabs: readonly T[],
  fallback: T,
  aliases: Record<string, T> = {}
): [T, (tab: T) => void] {
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab') ?? '';
  const tab = tabs.find((t) => t === asked) ?? aliases[asked] ?? fallback;
  return [
    tab,
    (next) => {
      setParams(next === fallback ? {} : { tab: next }, { replace: true });
    },
  ];
}
