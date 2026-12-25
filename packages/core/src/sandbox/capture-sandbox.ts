/**
 * Capture Sandbox Types
 *
 * Specialized sandbox configuration for screen capture processes.
 * Provides strict isolation with minimal privileges needed for capture.
 *
 * @see ADR 014: Screen Capture Security Architecture
 * @see ADR 017: Sandboxed Execution
 * @see NEXT_STEP_05: Sandboxing
 */

import { homedir } from 'node:os';
import * as path from 'node:path';
import type { CaptureScope } from '../body/types.js';

export interface CaptureSandboxConfig {
  maxMemory: number;
  maxCpuPercent: number;
  maxDuration: number;
  allowedPaths: string[];
  writePaths: string[];
  blockedPaths: string[];
  allowNetwork: boolean;
  allowedHosts?: string[];
  syscallPolicy: 'strict' | 'minimal' | 'capture-only';
  displayAccess: 'none' | 'capture-only' | 'full';
  isolateProcesses: boolean;
  maxProcesses: number;
}

export const DEFAULT_CAPTURE_SANDBOX: CaptureSandboxConfig = {
  maxMemory: 512,
  maxCpuPercent: 50,
  maxDuration: 300,
  allowedPaths: [
    '/usr/lib',
    '/usr/lib64',
    '/System/Library',
    '/Library',
    '/lib',
    '/lib64',
    '/usr/share',
  ],
  writePaths: ['/tmp/capture-*', '/var/tmp/capture-*'],
  blockedPaths: [
    '/etc/passwd',
    '/etc/shadow',
    '/etc/group',
    '~/.ssh',
    '~/.gnupg',
    '~/.aws',
    '~/.kube',
  ],
  allowNetwork: false,
  syscallPolicy: 'capture-only',
  displayAccess: 'capture-only',
  isolateProcesses: true,
  maxProcesses: 4,
};

export interface CaptureSandboxOptions {
  config?: Partial<CaptureSandboxConfig>;
  scope?: CaptureScope;
}

export interface CaptureSandboxResult<T> {
  success: boolean;
  result?: T;
  error?: Error;
  resourceUsage?: {
    memoryPeakMb: number;
    cpuTimeMs: number;
  };
  violations: CaptureSandboxViolation[];
}

export interface CaptureSandboxViolation {
  type: 'filesystem' | 'network' | 'resource' | 'syscall' | 'time';
  description: string;
  path?: string;
  timestamp: number;
  severity: 'low' | 'medium' | 'high' | 'critical';
}

/** The path without "~" and "..", which would lead a comparison of the text astray. */
function normalize(p: string): string {
  return path.resolve(p === '~' || p.startsWith('~/') ? homedir() + p.slice(1) : p);
}

/** Whether a path is an entry of the configuration or lies below it; a final * matches any rest. */
function matches(filePath: string, entry: string): boolean {
  const allowed = normalize(entry);
  if (allowed.endsWith('*')) return filePath.startsWith(allowed.slice(0, -1));
  return (
    filePath === allowed || filePath.startsWith(allowed.endsWith('/') ? allowed : `${allowed}/`)
  );
}

/** Checks a path against the lists of the configuration; null when a capture may use it. */
export function checkCapturePath(
  config: CaptureSandboxConfig,
  requested: string,
  mode: 'read' | 'write' | 'exec'
): CaptureSandboxViolation | null {
  const filePath = normalize(requested);
  const violation = (description: string, severity: CaptureSandboxViolation['severity']) => ({
    type: 'filesystem' as const,
    description: `${description}: ${requested}`,
    path: requested,
    timestamp: Date.now(),
    severity,
  });

  if (config.blockedPaths.some((entry) => matches(filePath, entry))) {
    return violation('Access to blocked path', 'high');
  }
  if (mode === 'write') {
    return config.writePaths.some((entry) => matches(filePath, entry))
      ? null
      : violation('Write to non-temp path', 'medium');
  }
  return config.allowedPaths.some((entry) => matches(filePath, entry))
    ? null
    : violation('Read of non-allowed path', 'low');
}

/** A function given to a capture sandbox runs in the gateway process; its result has to say so. */
export function unconfinedCapture(): CaptureSandboxViolation {
  return {
    type: 'syscall',
    description: 'The capture ran inside the gateway process without isolation',
    timestamp: Date.now(),
    severity: 'high',
  };
}

export interface CaptureProcessHandle {
  pid: number;
  startTime: number;
  sandboxed: boolean;
}

export type CaptureSandboxEventType =
  | 'sandbox.initializing'
  | 'sandbox.ready'
  | 'sandbox.violation'
  | 'sandbox.timeout'
  | 'sandbox.terminated'
  | 'capture.started'
  | 'capture.completed'
  | 'capture.failed';

export interface CaptureSandboxEvent {
  type: CaptureSandboxEventType;
  timestamp: number;
  pid?: number;
  details?: Record<string, unknown>;
}
