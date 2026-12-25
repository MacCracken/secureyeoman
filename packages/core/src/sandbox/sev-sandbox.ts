/**
 * SevSandbox — reserved for AMD SEV-SNP virtual machines. It refuses every task.
 *
 * Such a machine needs a kernel and an image that are made for an encrypted guest and that run
 * the task. SecureYeoman has neither, so there is nothing to boot: the class is here to say so
 * instead of running the task somewhere else under the name of SEV.
 */

import { refused } from './task-process.js';
import type { Sandbox, SandboxCapabilities, SandboxResult } from './types.js';

export const SEV_MISSING =
  'a guest kernel and image for the task runner, which SecureYeoman does not include';

export class SevSandbox implements Sandbox {
  isAvailable(): boolean {
    return false;
  }

  getCapabilities(): SandboxCapabilities {
    return {
      landlock: false,
      seccomp: false,
      namespaces: false,
      rlimits: false,
      platform: process.platform === 'linux' ? 'linux' : 'other',
      sev: false,
    };
  }

  run<T>(): Promise<SandboxResult<T>> {
    return Promise.resolve(refused('SEV-SNP', `missing: ${SEV_MISSING}`));
  }
}
