import type { ReactNode } from 'react';
import { Terminal } from 'lucide-react';
import { NO_SANDBOX, useTerminalAvailable } from './useTerminalAvailable';

/** What works by running commands on the server, or the reason why it is not there. */
export function TerminalGated({ children }: { children: ReactNode }) {
  if (useTerminalAvailable()) return <>{children}</>;
  return (
    <div className="flex flex-col items-center justify-center h-full p-4 text-center">
      <Terminal className="w-6 h-6 text-muted-foreground mb-2" />
      <p className="text-xs text-muted-foreground">{NO_SANDBOX}</p>
    </div>
  );
}
