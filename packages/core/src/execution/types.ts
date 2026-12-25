/**
 * Code Execution Types (Phase 6.4b)
 */

export type RuntimeType = 'node' | 'python' | 'shell';
export type ApprovalPolicy = 'none' | 'first-time' | 'always';

export interface ExecutionSession {
  id: string;
  runtime: RuntimeType;
  createdAt: number;
  lastActivity: number;
  status: 'active' | 'expired' | 'terminated';
}

export interface ExecutionRequest {
  runtime: RuntimeType;
  code: string;
  sessionId?: string;
  timeout?: number;
  /** Who asks for the run; an approval counts for this user only. */
  userId?: string;
  /** Ends the code, for example because the workflow that runs it is cancelled. */
  signal?: AbortSignal;
  /** Close the new session after the run: nobody goes on with it, and open ones are limited. */
  oneOff?: boolean;
}

export interface ExecutionResult {
  id: string;
  sessionId: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  duration: number;
  truncated: boolean;
}

export interface OutputChunk {
  stream: 'stdout' | 'stderr';
  data: string;
  timestamp: number;
  /** Only in the last chunk: how the program ended. */
  exitCode?: number;
}

export interface ApprovalRecord {
  id: string;
  /** What the approval is for: `runtime:<name>` or `code:<name>:<hash of the code>`. */
  requestId: string;
  status: 'pending' | 'approved' | 'rejected';
  requestedAt: number;
  resolvedAt?: number;
}
