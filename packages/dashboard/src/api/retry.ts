/**
 * Whether a failed query is tried again: twice, unless the server refused it. What is not allowed,
 * not there (4xx) or not implemented (501) stays so, and its message is shown without a wait.
 */
export function retryQuery(failures: number, error: Error): boolean {
  const { status } = error as { status?: unknown };
  const refused = typeof status === 'number' && ((status >= 400 && status < 500) || status === 501);
  return !refused && failures < 2;
}
