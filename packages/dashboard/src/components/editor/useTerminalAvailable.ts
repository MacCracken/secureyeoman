import { useQuery } from '@tanstack/react-query';
import { fetchTerminalHealth } from '../../api/client';

export const NO_SANDBOX = 'Not available: this server has no sandbox to run commands in.';

/** False once the server has said that it cannot run commands. */
export function useTerminalAvailable(): boolean {
  const { data } = useQuery({
    queryKey: ['terminal-health'],
    queryFn: fetchTerminalHealth,
    staleTime: 60_000,
  });
  return data?.sandboxAvailable !== false;
}
