/**
 * Completion Command — Generate shell completion scripts for bash, zsh, and fish.
 */

import type { Command, CommandContext } from '../router.js';
import { extractBoolFlag } from '../utils.js';

/** What follows a flag: nothing, or a value, which may be the name of a file or directory. */
type Flags = Record<string, 'none' | 'value' | 'file' | 'dir'>;

interface CommandWords {
  aliases?: string[];
  sub?: string[];
  flags?: Flags;
}

const CONNECTION: Flags = { url: 'value', token: 'value' };
const SERVER: Flags = { ...CONNECTION, json: 'none' };
const JSON_ONLY: Flags = { json: 'none' };
const RUNTIME: Flags = { port: 'value', host: 'value', config: 'file', 'log-level': 'value' };

/** The commands of cli.ts with their arguments. */
const COMMANDS: Record<string, CommandWords> = {
  start: { flags: { ...RUNTIME, 'dashboard-dist': 'dir', tls: 'none', version: 'none' } },
  health: { flags: { url: 'value', json: 'none' } },
  status: { flags: { ...SERVER, profile: 'none' } },
  config: {
    aliases: ['cfg'],
    sub: ['validate', 'get', 'set'],
    flags: { ...SERVER, config: 'file', 'check-secrets': 'none' },
  },
  init: {
    flags: {
      ...CONNECTION,
      'non-interactive': 'none',
      'env-only': 'none',
      vault: 'none',
      'vault-addr': 'value',
      'vault-token': 'value',
      'vault-mount': 'value',
      'vault-prefix': 'value',
    },
  },
  integration: {
    aliases: ['int'],
    sub: ['list', 'show', 'create', 'delete', 'start', 'stop'],
    flags: { ...SERVER, platform: 'value', name: 'value', config: 'value' },
  },
  role: {
    sub: ['list', 'create', 'delete', 'assign', 'revoke', 'assignments'],
    flags: {
      ...SERVER,
      name: 'value',
      description: 'value',
      permissions: 'value',
      inherit: 'value',
      user: 'value',
      role: 'value',
    },
  },
  extension: { sub: ['list', 'hooks', 'webhooks', 'discover', 'remove'], flags: SERVER },
  execute: {
    sub: ['run', 'sessions', 'history', 'approve', 'reject'],
    flags: { ...SERVER, runtime: 'value', code: 'value', session: 'value', limit: 'value' },
  },
  a2a: {
    sub: ['peers', 'add', 'remove', 'trust', 'discover', 'delegate', 'messages'],
    flags: {
      ...SERVER,
      'peer-url': 'value',
      name: 'value',
      level: 'value',
      peer: 'value',
      task: 'value',
      limit: 'value',
    },
  },
  edge: {
    sub: ['start', 'register', 'status'],
    flags: { ...RUNTIME, parent: 'value', token: 'value' },
  },
  agent: {
    sub: ['start', 'register', 'status'],
    flags: { ...RUNTIME, personality: 'value', parent: 'value', token: 'value' },
  },
  repl: { aliases: ['shell'], flags: CONNECTION },
  browser: {
    aliases: ['br'],
    sub: ['list', 'stats', 'config', 'session'],
    flags: { ...SERVER, limit: 'value' },
  },
  memory: {
    aliases: ['mem'],
    sub: [
      'search',
      'memories',
      'knowledge',
      'stats',
      'consolidate',
      'reindex',
      'activation',
      'audit',
      'schedule',
    ],
    flags: {
      ...SERVER,
      scope: 'value',
      cron: 'value',
      'personality-id': 'value',
      limit: 'value',
      local: 'none',
    },
  },
  scraper: { aliases: ['sc'], sub: ['config', 'tools', 'servers'], flags: SERVER },
  multimodal: {
    aliases: ['mm'],
    sub: ['config', 'jobs', 'vision-analyze', 'speak', 'transcribe', 'generate'],
    flags: { ...SERVER, limit: 'value', output: 'file' },
  },
  model: {
    sub: ['info', 'list', 'switch', 'default', 'pull', 'rm', 'personality-fallbacks'],
    flags: { ...SERVER, provider: 'value', 'personality-id': 'value' },
  },
  policy: { sub: ['get', 'set', 'dynamic-tools'], flags: { ...SERVER, 'personality-id': 'value' } },
  completion: { sub: ['bash', 'zsh', 'fish'] },
  plugin: { sub: ['list', 'info', 'add', 'remove'], flags: { ...JSON_ONLY, dir: 'dir' } },
  'mcp-server': { flags: { transport: 'value', host: 'value', port: 'value' } },
  migrate: { flags: { config: 'file' } },
  security: { aliases: ['sec'], sub: ['setup', 'teardown', 'update', 'status'], flags: JSON_ONLY },
  'mcp-quickbooks': { aliases: ['mcp-qbo'], sub: ['status', 'enable', 'disable'] },
  agnostic: {
    aliases: ['ag'],
    sub: ['start', 'stop', 'status', 'logs', 'pull'],
    flags: { ...JSON_ONLY, path: 'dir', follow: 'none', tail: 'value' },
  },
  tui: { aliases: ['dashboard'], flags: CONNECTION },
  agents: { sub: ['status', 'enable', 'disable'], flags: SERVER },
  training: {
    aliases: ['train'],
    sub: ['export', 'stats'],
    flags: {
      ...SERVER,
      format: 'value',
      out: 'file',
      from: 'value',
      to: 'value',
      limit: 'value',
      'personality-id': 'value',
    },
  },
  world: {
    aliases: ['w'],
    flags: { ...CONNECTION, fps: 'value', size: 'value', speed: 'value' },
  },
  crew: {
    aliases: ['team'],
    sub: ['list', 'show', 'import', 'export', 'run'],
    flags: { ...SERVER, out: 'file', timeout: 'value' },
  },
  chat: {
    flags: {
      ...SERVER,
      personality: 'value',
      strategy: 'value',
      'dry-run': 'none',
      output: 'file',
      copy: 'none',
      format: 'value',
    },
  },
  alias: { sub: ['create', 'list', 'delete'], flags: JSON_ONLY },
  license: { aliases: ['lic'], sub: ['status', 'set'], flags: SERVER },
  strategy: {
    aliases: ['strat'],
    sub: ['list', 'show', 'create', 'delete'],
    flags: {
      ...SERVER,
      name: 'value',
      slug: 'value',
      category: 'value',
      description: 'value',
      'prompt-prefix': 'value',
    },
  },
  risk: {
    aliases: ['rsk'],
    sub: ['departments', 'register', 'heatmap', 'summary', 'report'],
    flags: {
      ...SERVER,
      name: 'value',
      description: 'value',
      mission: 'value',
      department: 'value',
      title: 'value',
      category: 'value',
      severity: 'value',
      likelihood: 'value',
      impact: 'value',
      status: 'value',
      format: 'value',
      output: 'file',
      force: 'none',
      local: 'none',
    },
  },
  athi: {
    aliases: ['threat'],
    sub: ['list', 'show', 'create', 'matrix', 'summary'],
    flags: {
      ...SERVER,
      actor: 'value',
      status: 'value',
      title: 'value',
      techniques: 'value',
      harms: 'value',
      impacts: 'value',
      likelihood: 'value',
      severity: 'value',
    },
  },
  tee: { aliases: ['confidential'], sub: ['status', 'verify', 'hardware'], flags: SERVER },
  provider: {
    aliases: ['prov'],
    sub: ['list', 'add', 'validate', 'set-default', 'costs', 'rotate'],
    flags: {
      ...SERVER,
      provider: 'value',
      label: 'value',
      key: 'value',
      default: 'none',
      days: 'value',
    },
  },
  personality: {
    aliases: ['pers'],
    sub: [
      'list',
      'create',
      'export',
      'import',
      'distill',
      'diff',
      'drift',
      'history',
      'rollback',
      'tag',
    ],
    flags: {
      ...SERVER,
      format: 'value',
      output: 'file',
      'include-memory': 'none',
      diff: 'none',
      wizard: 'none',
    },
  },
  sandbox: {
    aliases: ['sbx'],
    sub: ['scan', 'quarantine', 'policy', 'config', 'threats', 'stats'],
    flags: { ...SERVER, type: 'value', source: 'value' },
  },
  sbom: {
    aliases: ['bom'],
    sub: ['generate', 'compliance', 'deps'],
    flags: {
      ...JSON_ONLY,
      dir: 'dir',
      output: 'file',
      'include-dev': 'none',
      framework: 'value',
      format: 'value',
    },
  },
  verify: {
    flags: { ...JSON_ONLY, sums: 'file', cosign: 'none', identity: 'value', issuer: 'value' },
  },
  workflow: {
    aliases: ['wf'],
    sub: ['list', 'show', 'run', 'runs', 'run-detail', 'cancel', 'export', 'import'],
    flags: { ...SERVER, input: 'value', out: 'file' },
  },
  dlp: {
    sub: ['classifications', 'scan', 'policies', 'egress', 'anomalies', 'watermark'],
    flags: { ...SERVER, destination: 'value' },
  },
  audit: {
    sub: ['reports', 'show', 'run', 'schedule', 'health', 'approve'],
    flags: { ...SERVER, scope: 'value' },
  },
  knowledge: {
    aliases: ['kb'],
    sub: ['list', 'ingest-url', 'ingest-file', 'ingest-text', 'delete'],
    flags: { ...SERVER, title: 'value' },
  },
  chaos: { sub: ['list', 'show', 'run', 'abort', 'results', 'status'], flags: SERVER },
  guardrail: {
    aliases: ['gr'],
    sub: ['filters', 'toggle', 'metrics', 'reset-metrics', 'test'],
    flags: { ...SERVER, direction: 'value' },
  },
  replay: {
    sub: ['list', 'show', 'summary', 'chain', 'diff', 'delete'],
    flags: { ...SERVER, limit: 'value' },
  },
  pac: {
    aliases: ['policy-as-code'],
    sub: ['bundles', 'show', 'sync', 'deploy', 'deployments', 'rollback', 'evaluate'],
    flags: { ...SERVER, input: 'value' },
  },
  iac: { sub: ['templates', 'show', 'sync', 'validate', 'deployments', 'repo'], flags: SERVER },
  alert: { sub: ['rules', 'show', 'test', 'delete'], flags: SERVER },
  skill: {
    aliases: ['marketplace'],
    sub: ['list', 'show', 'install', 'uninstall', 'sync'],
    flags: { ...SERVER, query: 'value', category: 'value' },
  },
  federated: {
    aliases: ['fl'],
    sub: ['sessions', 'show', 'pause', 'resume', 'cancel', 'participants', 'rounds'],
    flags: SERVER,
  },
  tenant: {
    sub: ['list', 'show', 'create', 'delete'],
    flags: { ...SERVER, slug: 'value', plan: 'value' },
  },
  'break-glass': { aliases: ['bg'], sub: ['rotate'], flags: { ...SERVER, key: 'value' } },
  help: {},
};

/** The names that start a command, its short forms included. */
export const COMMAND_NAMES: ReadonlySet<string> = new Set(
  Object.entries(COMMANDS).flatMap(([name, { aliases = [] }]) => [name, ...aliases])
);

const commandList = Object.keys(COMMANDS).join(' ');

/** One block for each command, with all its names, subcommands and flags. */
function forEachCommand(
  block: (names: string[], sub: string[], flags: [string, Flags[string]][]) => string
): string {
  return Object.entries(COMMANDS)
    .map(([name, { aliases = [], sub = [], flags = {} }]) =>
      block([name, ...aliases], sub, [...Object.entries(flags), ['help', 'none']])
    )
    .join('\n');
}

function bashScript(): string {
  const cases = forEachCommand((names, sub, flags) => {
    const flagWords = flags.map(([flag]) => `--${flag}`).join(' ');
    return `    ${names.join('|')})
      sub="${sub.join(' ')}"
      flags="${flagWords}"
      ;;`;
  });
  return `# SecureYeoman bash completion
# Source this file or add to ~/.bashrc:
#   source <(secureyeoman completion bash)

_secureyeoman_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}" sub flags

  if [[ $COMP_CWORD -eq 1 ]]; then
    COMPREPLY=($(compgen -W "${commandList}" -- "$cur"))
    return
  fi

  case "\${COMP_WORDS[1]}" in
${cases}
  esac
  [[ $COMP_CWORD -eq 2 ]] || sub=""
  COMPREPLY=($(compgen -W "$sub $flags" -- "$cur"))
}

# Without a match, bash completes file names.
complete -o default -F _secureyeoman_completions secureyeoman
`;
}

function zshScript(): string {
  const values = { none: '', value: ':value:', file: ':file:_files', dir: ':directory:_files -/' };
  const cases = forEachCommand((names, sub, flags) => {
    const specs = flags.map(([flag, value]) => `'--${flag}${values[value]}'`);
    if (sub.length > 0) specs.unshift(`'1: :(${sub.join(' ')})'`);
    return `        ${names.join('|')})
          _arguments ${specs.join(' ')} '*:file:_files'
          ;;`;
  });
  return `#compdef secureyeoman
# SecureYeoman zsh completion
# Add to ~/.zshrc:
#   autoload -Uz compinit && compinit
#   source <(secureyeoman completion zsh)

_secureyeoman() {
  local state

  # '*::' leaves the command and its arguments in $words.
  _arguments '1: :(${commandList})' '*:: :->args'

  case $state in
    args)
      case $words[1] in
${cases}
      esac
      ;;
  esac
}

if [[ $funcstack[1] == _secureyeoman ]]; then
  # Autoloaded from a directory in $fpath: this is the first completion.
  _secureyeoman "$@"
else
  compdef _secureyeoman secureyeoman
fi
`;
}

function fishScript(): string {
  const completions = forEachCommand((names, sub, flags) => {
    const [name] = names;
    const lines = [
      `complete -c secureyeoman -f -n '__secureyeoman_words 1' -a '${name}'`,
      ...flags.map(
        ([flag, value]) =>
          `complete -c secureyeoman -n '__secureyeoman_command ${names.join(' ')}' -l ${flag}` +
          { none: '', value: ' -x', file: ' -r', dir: " -x -a '(__fish_complete_directories)'" }[
            value
          ]
      ),
    ];
    if (sub.length > 0) {
      lines.push(
        `complete -c secureyeoman -f -n '__secureyeoman_command ${names.join(' ')}; and __secureyeoman_words 2' -a '${sub.join(' ')}'`
      );
    }
    return lines.join('\n');
  });
  return `# SecureYeoman fish completion
# Add to ~/.config/fish/completions/secureyeoman.fish
# or run: secureyeoman completion fish > ~/.config/fish/completions/secureyeoman.fish

# The number of words before the cursor
function __secureyeoman_words
  test (count (commandline -opc)) -eq $argv[1]
end

# Whether one of the arguments is the command
function __secureyeoman_command
  set -l words (commandline -opc)
  test (count $words) -ge 2; and contains -- $words[2] $argv
end

${completions}
`;
}

const USAGE = `
Usage: secureyeoman completion <shell>

Shells:
  bash    Bash completion script
  zsh     Zsh completion script
  fish    Fish completion script

Examples:
  # Bash — add to ~/.bashrc:
  source <(secureyeoman completion bash)

  # Zsh — add to ~/.zshrc (after compinit):
  source <(secureyeoman completion zsh)

  # Fish — install permanently:
  secureyeoman completion fish > ~/.config/fish/completions/secureyeoman.fish

  -h, --help    Show this help
`;

export const completionCommand: Command = {
  name: 'completion',
  description: 'Generate shell completion scripts',
  usage: 'secureyeoman completion <bash|zsh|fish>',

  async run(ctx: CommandContext): Promise<number> {
    let argv = ctx.argv;

    const helpResult = extractBoolFlag(argv, 'help', 'h');
    if (helpResult.value || argv.length === 0) {
      ctx.stdout.write(USAGE + '\n');
      return 0;
    }
    argv = helpResult.rest;

    const shell = argv[0];

    switch (shell) {
      case 'bash':
        ctx.stdout.write(bashScript());
        return 0;
      case 'zsh':
        ctx.stdout.write(zshScript());
        return 0;
      case 'fish':
        ctx.stdout.write(fishScript());
        return 0;
      default:
        ctx.stderr.write(`Unknown shell: ${shell ?? ''}. Supported: bash, zsh, fish\n`);
        return 1;
    }
  },
};
