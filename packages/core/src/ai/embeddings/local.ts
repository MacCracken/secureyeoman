/**
 * Local Embedding Provider
 *
 * Runs sentence-transformers via a Python child process.
 * Uses JSON-line stdin/stdout protocol for embedding requests.
 */

import { spawn, type ChildProcess } from 'child_process';
import { BaseEmbeddingProvider, type EmbeddingProviderConfig } from './base.js';
import type { SecureLogger } from '../../logging/logger.js';

export interface LocalEmbeddingConfig extends EmbeddingProviderConfig {
  model?: string;
  pythonPath?: string;
}

const LOAD_TIMEOUT_MS = 60_000;

const PYTHON_SCRIPT = `
import sys, json
from sentence_transformers import SentenceTransformer

model_name = sys.argv[1] if len(sys.argv) > 1 else 'all-MiniLM-L6-v2'
model = SentenceTransformer(model_name)
sys.stderr.write(f"Loaded {model_name}\\n")
sys.stderr.flush()

for line in sys.stdin:
    try:
        req = json.loads(line.strip())
        texts = req.get("texts", [])
        embeddings = model.encode(texts).tolist()
        resp = json.dumps({"embeddings": embeddings})
        sys.stdout.write(resp + "\\n")
        sys.stdout.flush()
    except Exception as e:
        err = json.dumps({"error": str(e)})
        sys.stdout.write(err + "\\n")
        sys.stdout.flush()
`;

export class LocalEmbeddingProvider extends BaseEmbeddingProvider {
  readonly name = 'local';
  private readonly model: string;
  private readonly pythonPath: string;
  private process: ChildProcess | null = null;
  private responseQueue: {
    resolve: (value: number[][]) => void;
    reject: (err: Error) => void;
  }[] = [];
  private buffer = '';
  /** The last the process wrote to stderr, which says why it ended. */
  private lastWords = '';

  constructor(config: LocalEmbeddingConfig = {}, logger?: SecureLogger) {
    super(config, logger);
    this.model = config.model ?? 'all-MiniLM-L6-v2';
    this.pythonPath = config.pythonPath ?? 'python3';
  }

  dimensions(): number {
    return 384;
  }

  protected async doEmbed(texts: string[]): Promise<number[][]> {
    await this.ensureProcess();

    // Bound queue to prevent memory exhaustion under high concurrency
    if (this.responseQueue.length >= 100) {
      throw new Error('Local embedding request queue full (100 pending)');
    }
    return new Promise((resolve, reject) => {
      this.responseQueue.push({ resolve, reject });
      const request = JSON.stringify({ texts }) + '\n';
      if (!this.process?.stdin) {
        reject(new Error('Embedding process stdin not available'));
        return;
      }
      this.process.stdin.write(request);
    });
  }

  private async ensureProcess(): Promise<void> {
    if (this.process && !this.process.killed) return;

    // Clean up old process listeners if it exited but reference lingered
    if (this.process) {
      this.process.stdout?.removeAllListeners();
      this.process.stderr?.removeAllListeners();
      this.process.removeAllListeners();
    }

    const child = spawn(this.pythonPath, ['-c', PYTHON_SCRIPT, this.model], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.process = child;

    child.stdout.on('data', (data: Buffer) => {
      this.buffer += data.toString();
      const lines = this.buffer.split('\n');
      this.buffer = lines.pop()!;

      for (const line of lines) {
        if (!line.trim()) continue;
        const handler = this.responseQueue.shift();
        if (!handler) continue;

        try {
          const resp = JSON.parse(line);
          if (resp.error) {
            handler.reject(new Error(`Embedding error: ${resp.error}`));
          } else {
            handler.resolve(resp.embeddings);
          }
        } catch {
          handler.reject(new Error(`Failed to parse embedding response: ${line}`));
        }
      }
    });

    child.stderr.on('data', (data: Buffer) => {
      this.lastWords = data.toString().trim().split('\n').at(-1) ?? '';
      this.logger?.debug({ message: data.toString().trim() }, 'Local embedding process stderr');
    });

    // Writing to a process that has ended is an error of the pipe; 'close' says more
    child.stdin.on('error', () => {});

    const ended = new Promise<never>((_, reject) => {
      const end = (reason: string) => {
        const err = new Error(reason);
        reject(err);
        // After close() the requests may be those of the next process
        if (this.process === child) this.forgetProcess(err);
      };
      // Not 'exit', which can come before the last of stderr and stdout is read
      child.on('close', (code) => {
        this.logger?.warn({ code }, 'Local embedding process exited');
        end(`Embedding process exited with code ${code}: ${this.lastWords}`);
      });
      // Without a listener this error, say of a missing python3, ends the gateway
      child.on('error', (err) => {
        end(`The local embedding provider cannot run ${this.pythonPath}: ${err.message}`);
      });
    });
    ended.catch(() => {});

    // Wait for the model to load
    let onData: (data: Buffer) => void;
    let timer: ReturnType<typeof setTimeout>;
    const loaded = new Promise<void>((resolve) => {
      onData = (data) => {
        if (data.toString().includes('Loaded')) resolve();
      };
      child.stderr.on('data', onData);
      timer = setTimeout(resolve, LOAD_TIMEOUT_MS);
    });
    await Promise.race([loaded, ended]).finally(() => {
      clearTimeout(timer);
      child.stderr.off('data', onData);
    });
  }

  private forgetProcess(reason: Error): void {
    this.process = null;
    this.buffer = '';
    for (const handler of this.responseQueue) handler.reject(reason);
    this.responseQueue = [];
  }

  async close(): Promise<void> {
    if (this.process && !this.process.killed) {
      this.process.kill();
      this.forgetProcess(new Error('The local embedding provider was closed'));
    }
  }
}
