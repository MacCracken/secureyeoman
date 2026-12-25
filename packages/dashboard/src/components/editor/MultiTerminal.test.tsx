// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MultiTerminal } from './MultiTerminal';
import { executeTerminalCommand } from '../../api/client';

vi.mock('../../api/client', () => ({ executeTerminalCommand: vi.fn() }));

type Result = Awaited<ReturnType<typeof executeTerminalCommand>>;

describe('MultiTerminal', () => {
  let finish: (output: string) => Promise<void>;
  let fail: (message: string) => Promise<void>;

  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    vi.mocked(executeTerminalCommand).mockImplementation(
      () =>
        new Promise<Result>((resolve, reject) => {
          finish = (output) =>
            act(async () => {
              resolve({ output, error: '', exitCode: 0, cwd: '/tmp' });
            });
          fail = (message) =>
            act(async () => {
              reject(new Error(message));
            });
        })
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MultiTerminal outputRef={{ current: '' }} />
      </QueryClientProvider>
    );
  });

  const input = () => screen.getByPlaceholderText('command...');

  it('shows the output of a command in the terminal it was typed in', async () => {
    await userEvent.type(input(), 'make{Enter}');
    expect(input()).toBeDisabled();
    await userEvent.click(screen.getByTitle('New terminal'));
    await userEvent.type(input(), 'ls -l');
    await finish('built');

    expect(input()).toHaveValue('ls -l');
    expect(screen.queryByText('built')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('Terminal 1'));
    expect(screen.getByText('built')).toBeInTheDocument();
    expect(input()).toBeEnabled();
  });

  it('shows a failure there too', async () => {
    await userEvent.type(input(), 'make{Enter}');
    await userEvent.click(screen.getByTitle('New terminal'));
    await fail('HTTP 500');
    expect(screen.queryByText('Error: HTTP 500')).not.toBeInTheDocument();

    await userEvent.click(screen.getByText('Terminal 1'));
    expect(screen.getByText('Error: HTTP 500')).toBeInTheDocument();
    expect(input()).toBeEnabled();
  });
});
