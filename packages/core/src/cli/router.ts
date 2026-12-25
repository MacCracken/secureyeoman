/**
 * CLI Router — Zero-dependency command registry and dispatcher.
 */

export interface CommandContext {
  argv: string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface Command {
  name: string;
  aliases?: string[];
  description: string;
  usage: string;
  run(ctx: CommandContext): Promise<number>;
}

export interface ResolvedCommand {
  command: Command;
  rest: string[];
}

/**
 * A lazily-loaded command. Only the metadata (name, aliases, description,
 * usage) is required upfront; the real Command module is imported on demand
 * when the command is first invoked.
 */
export interface LazyCommand {
  name: string;
  aliases?: string[];
  description: string;
  usage: string;
  loader: () => Promise<Command>;
}

export interface Router {
  register(cmd: Command): void;
  registerLazy(lazy: LazyCommand): void;
  /** Undefined when the first argument is the name of no command. */
  resolve(argv: string[]): ResolvedCommand | undefined;
  getCommands(): Command[];
  printHelp(stderr: NodeJS.WritableStream): void;
}

export function createRouter(defaultCommand = 'start'): Router {
  const commands = new Map<string, Command>();
  const aliases = new Map<string, string>();

  function register(cmd: Command): void {
    commands.set(cmd.name, cmd);
    if (cmd.aliases) {
      for (const alias of cmd.aliases) {
        aliases.set(alias, cmd.name);
      }
    }
  }

  function registerLazy(lazy: LazyCommand): void {
    // Build a thin wrapper whose run() loads the real module on first call.
    const wrapper: Command = {
      name: lazy.name,
      aliases: lazy.aliases,
      description: lazy.description,
      usage: lazy.usage,
      async run(ctx) {
        const cmd = await lazy.loader();
        return cmd.run(ctx);
      },
    };
    register(wrapper);
  }

  function resolve(argv: string[]): ResolvedCommand | undefined {
    const sub = argv[2];

    // Help shortcut
    if (sub === '--help' || sub === '-h') {
      const helpCmd = commands.get('help');
      if (helpCmd) return { command: helpCmd, rest: [] };
    }

    // No subcommand or starts with '-' → default command, pass argv[2..] as rest.
    // --version is one of its flags.
    if (!sub || sub.startsWith('-')) {
      const cmd = commands.get(defaultCommand);
      if (!cmd) {
        throw new Error(`Default command "${defaultCommand}" not registered`);
      }
      return { command: cmd, rest: argv.slice(2) };
    }

    // Look up by name
    const byName = commands.get(sub);
    if (byName) {
      return { command: byName, rest: argv.slice(3) };
    }

    // Look up by alias
    const canonical = aliases.get(sub);
    if (canonical) {
      const cmd = commands.get(canonical)!;
      return { command: cmd, rest: argv.slice(3) };
    }

    // Not the default command: a mistyped name must not start a server.
    return undefined;
  }

  function getCommands(): Command[] {
    return Array.from(commands.values());
  }

  function printHelp(stream: NodeJS.WritableStream): void {
    const lines: string[] = [
      '',
      'SecureYeoman CLI',
      '',
      'Usage: secureyeoman <command> [options]',
      '',
      'Commands:',
    ];
    for (const cmd of commands.values()) {
      const aliasStr = cmd.aliases?.length ? ` (${cmd.aliases.join(', ')})` : '';
      lines.push(`  ${cmd.name.padEnd(16)}${cmd.description}${aliasStr}`);
    }
    lines.push('');
    lines.push('Run "secureyeoman <command> --help" for command-specific help.');
    lines.push('');
    stream.write(lines.join('\n'));
  }

  return { register, registerLazy, resolve, getCommands, printHelp };
}
