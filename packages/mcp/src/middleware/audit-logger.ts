/**
 * Audit Logger Middleware — logs every tool call to core's audit API.
 *
 * Tool arguments are redacted before logging to prevent secrets (API keys,
 * tokens, passwords) from appearing in audit records.
 */

import type { CoreApiClient } from '../core-client.js';
import { createSecretRedactor } from './secret-redactor.js';

export interface AuditLoggerMiddleware {
  log(entry: AuditEntry): Promise<void>;
  wrap<T>(toolName: string, args: Record<string, unknown>, fn: () => Promise<T>): Promise<T>;
}

export interface AuditEntry {
  event: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  metadata?: Record<string, unknown>;
}

export function createAuditLogger(client: CoreApiClient): AuditLoggerMiddleware {
  const redactor = createSecretRedactor();

  return {
    async log(entry: AuditEntry): Promise<void> {
      try {
        await client.post('/api/v1/audit', entry);
      } catch (err) {
        // Best effort: the tool call goes on, but a record that core did not take
        // must not vanish. Arguments stay out of the service log.
        const { toolName, success, duration } = entry.metadata ?? {};
        const reason = (err instanceof Error ? err.message : String(err)).slice(0, 200);
        process.stderr.write(
          `[secureyeoman-mcp] Audit record NOT stored: ${JSON.stringify({ event: entry.event, toolName, success, duration, reason })}\n`
        );
      }
    },

    async wrap<T>(
      toolName: string,
      args: Record<string, unknown>,
      fn: () => Promise<T>
    ): Promise<T> {
      // Redact secrets from args before they reach the audit log
      const safeArgs = redactor.redact(args) as Record<string, unknown>;
      const start = Date.now();
      try {
        const result = await fn();
        const duration = Date.now() - start;
        // Tools report most failures in their result instead of throwing.
        const success = (result as { isError?: boolean } | null | undefined)?.isError !== true;
        await this.log({
          event: 'mcp_tool_call',
          level: success ? 'info' : 'error',
          message: success ? `MCP tool call: ${toolName}` : `MCP tool call failed: ${toolName}`,
          metadata: { toolName, args: safeArgs, duration, success },
        });
        return result;
      } catch (err) {
        const duration = Date.now() - start;
        await this.log({
          event: 'mcp_tool_call',
          level: 'error',
          message: `MCP tool call failed: ${toolName}`,
          metadata: {
            toolName,
            args: safeArgs,
            duration,
            success: false,
            error: redactor.redact(err instanceof Error ? err.message : String(err)),
          },
        });
        throw err;
      }
    },
  };
}
