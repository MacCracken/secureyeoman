/**
 * Ollama Tools — MCP tools for managing local Ollama models.
 *
 * Tools:
 *   ollama_pull  — Pull (download) a model from the Ollama registry
 *   ollama_rm    — Remove a locally downloaded Ollama model
 *
 * Both tools proxy through the core API's Ollama lifecycle endpoints.
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CoreApiClient } from '../core-client.js';
import type { ToolMiddleware } from './index.js';
import { wrapToolHandler, jsonResponse, errorResponse, pathSegment } from './tool-utils.js';

/** A large model over a slow line; core sends no answer before the download ends. */
const PULL_TIMEOUT_MS = 6 * 60 * 60_000;
/** MCP clients give up on a call after 60 s unless told otherwise. */
const ANSWER_WITHIN_MS = 50_000;

/** Downloads that run or whose outcome no call has reported yet; all sessions share them. */
const pulls = new Map<string, Promise<PullOutcome>>();

interface PullOutcome {
  /** Why the download failed; undefined when it succeeded. */
  failure?: string;
}

async function pull(client: CoreApiClient, model: string): Promise<PullOutcome> {
  try {
    const stream = await client.post(
      '/api/v1/model/ollama/pull',
      { model },
      { timeoutMs: PULL_TIMEOUT_MS }
    );
    return pullOutcome(String(stream));
  } catch (err) {
    return { failure: err instanceof Error ? err.message : String(err) };
  }
}

/** Read the event stream of a finished pull: an error at any point, or success at the end. */
function pullOutcome(stream: string): PullOutcome {
  let status: string | undefined;
  for (const line of stream.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const progress = JSON.parse(line.slice('data:'.length)) as { status?: string; error?: string };
    if (progress.error) return { failure: progress.error };
    status = progress.status;
  }
  // Ollama ends with `success`; the TypeScript gateway adds `done`.
  if (status === 'success' || status === 'done') return {};
  return { failure: `the download ended early${status ? ` (last status: ${status})` : ''}` };
}

export function registerOllamaTools(
  server: McpServer,
  client: CoreApiClient,
  middleware: ToolMiddleware
): void {
  // ── ollama_pull ───────────────────────────────────────────────
  server.registerTool(
    'ollama_pull',
    {
      description:
        'Pull (download) an Ollama model from the registry. ' +
        'Large models take longer than one call: the answer then says that the download goes on, ' +
        'and calling the tool again with the same model tells how it ended. ' +
        'Example model names: "llama3:8b", "mistral:7b-instruct-q4_K_M", "phi3:mini".',
      inputSchema: {
        model: z
          .string()
          .min(1)
          .describe('Model name with optional tag (e.g. "llama3:8b", "llama3:8b-instruct-q4_K_M")'),
      },
    },
    wrapToolHandler('ollama_pull', middleware, async ({ model }) => {
      let running = pulls.get(model);
      if (!running) {
        running = pull(client, model);
        pulls.set(model, running);
      }
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        running,
        new Promise<null>((resolve) => {
          timer = setTimeout(resolve, ANSWER_WITHIN_MS, null);
        }),
      ]);
      clearTimeout(timer);
      if (!outcome) {
        return jsonResponse({
          success: false,
          status: 'downloading',
          model,
          message: 'The download is still running. Call ollama_pull again to learn how it ended.',
        });
      }
      pulls.delete(model);
      if (outcome.failure !== undefined) return errorResponse(`Pull failed: ${outcome.failure}`);
      return jsonResponse({ success: true, model });
    })
  );

  // ── ollama_rm ─────────────────────────────────────────────────
  server.registerTool(
    'ollama_rm',
    {
      description:
        'Remove a locally downloaded Ollama model to free disk space. ' +
        'Fails if the model is not found locally.',
      inputSchema: {
        model: z
          .string()
          .min(1)
          .describe('Model name to remove (e.g. "llama3:8b", "mistral:7b-instruct-q4_K_M")'),
      },
    },
    wrapToolHandler('ollama_rm', middleware, async (args) => {
      await client.delete(`/api/v1/model/ollama/${pathSegment(args.model)}`);
      return jsonResponse({ success: true, model: args.model });
    })
  );
}
