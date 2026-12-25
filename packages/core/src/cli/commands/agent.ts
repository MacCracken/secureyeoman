/**
 * Agent Command — Start SecureYeoman in agent mode (Tier 2.5).
 *
 * Runs a streamlined runtime with soul + AI + delegation capabilities.
 * No brain/RAG, no training, no dashboard, no marketplace.
 *
 * Usage:
 *   secureyeoman agent start                     # Start agent runtime
 *   secureyeoman agent start --personality FRIDAY # Specific personality
 *   secureyeoman agent register --parent URL      # Register with parent SY
 *   secureyeoman agent status                     # Show agent info
 */

import type { Command, CommandContext } from '../router.js';
import { extractFlag, extractBoolFlag, colorContext } from '../utils.js';
import { VERSION } from '../../version.js';

const DEFAULT_PORT = 8099;

function printHelp(stream: NodeJS.WritableStream): void {
  stream.write(`
Usage: secureyeoman agent <subcommand> [options]

Run SecureYeoman in agent mode — streamlined AI agent runtime (Tier 2.5).

Subcommands:
  start              Start the agent runtime
  register           Register a running agent with a parent SecureYeoman instance
  status             Show agent node capabilities and info

Start options:
  -p, --port <n>              Port for agent endpoints (default: 8099)
  -H, --host <addr>           Bind address (default: 0.0.0.0)
  -c, --config <path>         Config file path
  -l, --log-level <level>     Log level: trace|debug|info|warn|error
  --personality <name>        Personality to load at boot (e.g. FRIDAY)

Register options:
  --parent <url>              Parent SY instance URL (required)
  --token <token>             Registration token for auth with parent. Other users of this
                              machine can read it in the process list: better use
                              SECUREYEOMAN_AGENT_TOKEN
  -p, --port, -H, --host      As given to "start" of the agent

Environment Variables:
  SECUREYEOMAN_AGENT_TAGS     Comma-separated capability tags
  SECUREYEOMAN_PARENT_URL     Default parent URL for registration
  SECUREYEOMAN_AGENT_TOKEN    Token of the agent at the parent
  SECUREYEOMAN_AGENT_URL      Where a parent on another machine reaches this agent
  SECUREYEOMAN_AGENT_API_TOKEN  Token that callers of the agent send. Without it and without a
                              parent the agent only starts with --host 127.0.0.1
\n`);
}

function printBanner(
  stream: NodeJS.WritableStream,
  host: string,
  port: number,
  personality?: string
): void {
  const versionLabel = `v${VERSION}`.padEnd(13);
  stream.write(`
  ╔═══════════════════════════════════════════╗
  ║     SecureYeoman Agent ${versionLabel}        ║
  ║   AI Agent Runtime (Tier 2.5)            ║
  ╚═══════════════════════════════════════════╝

  Health:      http://${host}:${port}/health
  Chat:        http://${host}:${port}/api/v1/agent/chat
  A2A:         http://${host}:${port}/api/v1/a2a/receive
  Personality: ${personality ?? '(auto)'}
\n`);
}

/** The --port flag, or undefined for one that is no port. */
function parsePort(value: string | undefined): number | undefined {
  const port = Number(value ?? DEFAULT_PORT);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined;
}

/** Why it failed: fetch hides the reason, which can be a mere code, in the cause of its error. */
function reasonOf(err: unknown): string {
  const { message, code } = ((err as Error).cause ?? err) as Partial<NodeJS.ErrnoException>;
  return message || code || String(err);
}

async function runStart(ctx: CommandContext): Promise<number> {
  let argv = ctx.argv;

  const portResult = extractFlag(argv, 'port', 'p');
  argv = portResult.rest;
  const hostResult = extractFlag(argv, 'host', 'H');
  argv = hostResult.rest;
  const configResult = extractFlag(argv, 'config', 'c');
  argv = configResult.rest;
  const logLevelResult = extractFlag(argv, 'log-level', 'l');
  argv = logLevelResult.rest;
  const personalityResult = extractFlag(argv, 'personality');

  const port = parsePort(portResult.value);
  if (!port) {
    ctx.stderr.write('--port must be a number from 1 to 65535\n');
    return 1;
  }
  const host = hostResult.value ?? '0.0.0.0';
  const configPath = configResult.value;
  const logLevel = logLevelResult.value;
  const personality = personalityResult.value;

  const overrides: Record<string, unknown> = {
    gateway: { port, host, allowRemoteAccess: true },
    ...(logLevel ? { logging: { level: logLevel } } : {}),
    a2a: { enabled: true },
  };

  const { AgentRuntime } = await import('../../agent/agent-runtime.js');
  const runtime = new AgentRuntime({ config: { configPath, overrides }, port, host, personality });

  try {
    await runtime.initialize();

    printBanner(ctx.stdout, host, port, personality);

    // Auto-register with parent if configured
    const parentUrl = process.env.SECUREYEOMAN_PARENT_URL;
    const regToken = process.env.SECUREYEOMAN_AGENT_TOKEN;

    if (parentUrl) {
      try {
        const { peerId } = await runtime.registerWithParent(parentUrl, regToken);
        ctx.stdout.write(`  Registered with parent: ${parentUrl} (peer: ${peerId})\n\n`);
      } catch (err) {
        ctx.stderr.write(
          `  Warning: Failed to register with parent ${parentUrl}: ${reasonOf(err)}\n\n`
        );
      }
    }
  } catch (error) {
    ctx.stderr.write(`Failed to start agent runtime: ${reasonOf(error)}\n`);
    // What had started already would keep the process alive.
    await runtime.shutdown();
    return 1;
  }

  // Block until shutdown signal
  return new Promise<number>((resolve) => {
    const shutdown = async (signal: string) => {
      ctx.stdout.write(`\nReceived ${signal}, shutting down...\n`);
      try {
        await runtime.shutdown();
        ctx.stdout.write('Agent shutdown complete.\n');
        resolve(0);
      } catch (err) {
        ctx.stderr.write(`Error during shutdown: ${String(err)}\n`);
        resolve(1);
      }
    };

    process.on('SIGINT', () => void shutdown('SIGINT'));
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
  });
}

async function runRegister(ctx: CommandContext): Promise<number> {
  let argv = ctx.argv;

  const parentResult = extractFlag(argv, 'parent');
  argv = parentResult.rest;
  const tokenResult = extractFlag(argv, 'token');
  argv = tokenResult.rest;
  const portResult = extractFlag(argv, 'port', 'p');
  argv = portResult.rest;
  const hostResult = extractFlag(argv, 'host', 'H');

  const parentUrl = parentResult.value || process.env.SECUREYEOMAN_PARENT_URL;
  const token =
    tokenResult.value || process.env.SECUREYEOMAN_AGENT_TOKEN || process.env.SECUREYEOMAN_TOKEN;
  const port = parsePort(portResult.value);

  if (!parentUrl) {
    ctx.stderr.write('Error: --parent <url> is required (or set SECUREYEOMAN_PARENT_URL)\n');
    return 1;
  }
  if (!port) {
    ctx.stderr.write('--port must be a number from 1 to 65535\n');
    return 1;
  }

  const { AgentRuntime } = await import('../../agent/agent-runtime.js');
  // Not initialized: the port belongs to the running agent.
  const runtime = new AgentRuntime({ port, host: hostResult.value });

  try {
    const { peerId } = await runtime.registerWithParent(parentUrl, token);
    const c = colorContext(ctx.stdout);
    ctx.stdout.write(`${c.green('✓')} Registered with ${parentUrl}\n`);
    ctx.stdout.write(`  Peer ID: ${peerId}\n`);
    return 0;
  } catch (err) {
    ctx.stderr.write(`Registration failed: ${reasonOf(err)}\n`);
    return 1;
  }
}

async function runStatus(ctx: CommandContext): Promise<number> {
  const { AgentRuntime } = await import('../../agent/agent-runtime.js');
  const runtime = new AgentRuntime();
  const caps = runtime.getCapabilities();
  const c = colorContext(ctx.stdout);

  ctx.stdout.write(`\n${c.bold('SecureYeoman Agent Node')}\n\n`);
  ctx.stdout.write(`  Node ID:      ${caps.nodeId}\n`);
  ctx.stdout.write(`  Hostname:     ${caps.hostname}\n`);
  ctx.stdout.write(`  Arch:         ${caps.arch}\n`);
  ctx.stdout.write(`  Platform:     ${caps.platform}\n`);
  ctx.stdout.write(`  Memory:       ${caps.totalMemoryMb} MB\n`);
  ctx.stdout.write(`  CPU Cores:    ${caps.cpuCores}\n`);
  ctx.stdout.write(`  GPU:          ${caps.hasGpu ? c.green('detected') : c.dim('none')}\n`);
  ctx.stdout.write(`  Mode:         ${c.bold('agent')}\n`);
  ctx.stdout.write(`  Personality:  ${caps.personality ?? c.dim('none')}\n`);
  ctx.stdout.write(`  AI Provider:  ${caps.aiProvider ?? c.dim('none')}\n`);
  ctx.stdout.write(
    `  Tags:         ${caps.tags.length > 0 ? caps.tags.join(', ') : c.dim('none')}\n`
  );
  ctx.stdout.write(`  Version:      ${VERSION}\n\n`);

  return 0;
}

export const agentCommand: Command = {
  name: 'agent',
  description: 'Agent mode — streamlined AI agent runtime (Tier 2.5)',
  usage: 'secureyeoman agent <start|register|status> [options]',

  async run(ctx: CommandContext): Promise<number> {
    const sub = ctx.argv[0];

    const helpResult = extractBoolFlag(ctx.argv, 'help', 'h');
    if (helpResult.value || !sub) {
      printHelp(ctx.stdout);
      return 0;
    }

    switch (sub) {
      case 'start':
        return runStart({ ...ctx, argv: ctx.argv.slice(1) });
      case 'register':
        return runRegister({ ...ctx, argv: ctx.argv.slice(1) });
      case 'status':
        return runStatus({ ...ctx, argv: ctx.argv.slice(1) });
      default:
        ctx.stderr.write(`Unknown agent subcommand: ${sub}\n`);
        printHelp(ctx.stderr);
        return 1;
    }
  },
};
