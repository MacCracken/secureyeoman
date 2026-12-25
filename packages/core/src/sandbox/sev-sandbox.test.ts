import { describe, expect, it, vi } from 'vitest';
import { SevSandbox } from './sev-sandbox.js';

describe('SevSandbox', () => {
  it('is not available, so that the automatic choice passes it over', () => {
    const sandbox = new SevSandbox();
    expect(sandbox.isAvailable()).toBe(false);
    expect(sandbox.getCapabilities().sev).toBe(false);
  });

  it('refuses the task and says what is missing instead of running it unprotected', async () => {
    const task = vi.fn(async () => 'ran on the host');
    const sandbox: { run: (fn: typeof task) => Promise<{ success: boolean; error?: Error }> } =
      new SevSandbox();
    const result = await sandbox.run(task);
    expect(task).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error?.message).toMatch(/was not run: SEV.*missing/);
  });
});
