/**
 * Alias Command — Create, list, and delete CLI command aliases.
 *
 * Aliases are stored in ~/.config/secureyeoman/aliases.json and expand to
 * full CLI commands. Example:
 *   secureyeoman alias create wisdom "chat -p friday --strategy cot"
 *   secureyeoman wisdom "Analyze this document"
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Command, CommandContext } from '../router.js';
import { extractBoolFlag, colorContext, formatTable } from '../utils.js';
import { errorToString } from '../../utils/errors.js';
import { COMMAND_NAMES } from './completion.js';

const ALIASES_DIR = join(homedir(), '.config', 'secureyeoman');
const ALIASES_FILE = join(ALIASES_DIR, 'aliases.json');

const USAGE = `
Usage: secureyeoman alias <action> [options]

Actions:
  create <name> <command>       Create an alias
  list                          List all aliases
  delete <name>                 Delete an alias

Options:
  --json                        Output raw JSON (list)
  -h, --help                    Show this help

Examples:
  secureyeoman alias create wisdom "chat -p friday --strategy cot"
  secureyeoman alias list
  secureyeoman alias delete wisdom

After creating an alias, use it directly:
  secureyeoman wisdom "Analyze this document"
`;

export type AliasMap = Record<string, string>;

export function getAliasesPath(): string {
  return ALIASES_FILE;
}

/** Throws when the file is damaged: read as empty, the next change would drop all aliases in it. */
export function loadAliases(path?: string): AliasMap {
  const file = path ?? ALIASES_FILE;
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(`Cannot read the aliases in ${file}: ${errorToString(err)}`, { cause: err });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Cannot read the aliases in ${file}: not a JSON object`);
  }
  return parsed as AliasMap;
}

export function saveAliases(aliases: AliasMap, path?: string): void {
  const file = path ?? ALIASES_FILE;
  const dir = join(file, '..');
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(file, JSON.stringify(aliases, null, 2) + '\n', 'utf-8');
}

/**
 * Resolve an alias name to argv tokens. Returns null if the alias doesn't exist.
 */
export function resolveAlias(name: string, path?: string): string[] | null {
  let aliases: AliasMap;
  try {
    aliases = loadAliases(path);
  } catch {
    return null;
  }
  if (!Object.hasOwn(aliases, name)) return null;
  // Split the expansion into tokens, respecting quoted strings
  return aliases[name]!.match(/(?:[^\s"]+|"[^"]*")+/g)?.map((t) => t.replaceAll('"', '')) ?? [];
}

export const aliasCommand: Command = {
  name: 'alias',
  description: 'Create, list, and delete CLI command aliases',
  usage: 'secureyeoman alias <create|list|delete> [options]',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;
    const { green, red, dim, bold } = colorContext(ctx.stdout);

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const jsonResult = extractBoolFlag(argv, 'json');
    const action = argv[0];

    let aliases: AliasMap;
    try {
      aliases = loadAliases();
    } catch (err) {
      ctx.stderr.write(`${errorToString(err)}\n`);
      return 1;
    }

    switch (action) {
      case 'create': {
        const name = argv[1];
        const words = argv.slice(2);
        // One word is the whole command line; of several, those with spaces need quotes.
        const expansion =
          words.length === 1
            ? words[0]
            : words.map((word) => (/\s/.test(word) ? `"${word}"` : word)).join(' ');

        if (!name) {
          ctx.stderr.write('Missing alias name.\n');
          return 1;
        }
        if (!expansion) {
          ctx.stderr.write('Missing command expansion.\n');
          return 1;
        }
        if (name.startsWith('-')) {
          ctx.stderr.write('An alias name cannot start with "-".\n');
          return 1;
        }
        if (COMMAND_NAMES.has(name)) {
          ctx.stderr.write(
            `${red(`"${name}" is a reserved command name and cannot be used as an alias.`)}\n`
          );
          return 1;
        }

        aliases[name] = expansion;
        saveAliases(aliases);

        ctx.stdout.write(`${green('Created alias:')} ${bold(name)} → ${dim(expansion)}\n`);
        return 0;
      }

      case 'list': {
        if (jsonResult.value) {
          ctx.stdout.write(JSON.stringify(aliases, null, 2) + '\n');
          return 0;
        }
        const entries = Object.entries(aliases);
        if (entries.length === 0) {
          ctx.stdout.write('No aliases defined.\n');
          return 0;
        }

        const rows = entries.map(([name, cmd]) => ({ name, command: cmd }));
        ctx.stdout.write(formatTable(rows) + '\n');
        return 0;
      }

      case 'delete': {
        const name = argv[1];
        if (!name) {
          ctx.stderr.write('Missing alias name.\n');
          return 1;
        }

        if (!Object.hasOwn(aliases, name)) {
          ctx.stderr.write(`Alias "${name}" not found.\n`);
          return 1;
        }

        delete aliases[name];
        saveAliases(aliases);

        ctx.stdout.write(`${green('Deleted alias:')} ${bold(name)}\n`);
        return 0;
      }

      default:
        ctx.stderr.write(`Unknown action: ${String(action)}\n${USAGE}\n`);
        return 1;
    }
  },
};
