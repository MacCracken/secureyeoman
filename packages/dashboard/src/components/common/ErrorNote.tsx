/** The message of a failed request; nothing without an error. */
export function ErrorNote({
  error,
  prefix,
  className = '',
}: {
  error: Error | string | null | undefined;
  /** What failed, e.g. "Could not load the peers". */
  prefix?: string;
  className?: string;
}) {
  if (!error) return null;
  const message = typeof error === 'string' ? error : error.message;
  return (
    <p role="alert" className={`text-sm text-destructive wrap-break-word ${className}`}>
      {prefix ? `${prefix}: ${message}` : message}
    </p>
  );
}
