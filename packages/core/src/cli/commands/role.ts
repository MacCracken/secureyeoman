/**
 * CLI Command — role management (list, create, delete, assign, revoke, assignments).
 */

import type { RoleDefinition } from '@secureyeoman/shared';
import type { Command, CommandContext } from '../router.js';
import {
  extractFlag,
  extractBoolFlag,
  extractCommonFlags,
  formatTable,
  apiCall,
  apiErrorMessage,
} from '../utils.js';

const USAGE = `
Usage: secureyeoman role <action> [options]

Actions:
  list                List roles (default)
  create              Create a role (--name, --permissions, --description, --inherit)
  delete <roleId>     Delete a role
  assign              Give a user a role (--user, --role)
  revoke              Take the role from a user (--user)
  assignments         List which user has which role

Options:
  --name <name>            Name of the new role
  --permissions <list>     Comma-separated resource:action pairs, such as chat:read,chat:write
  --description <text>     Description of the new role
  --inherit <ids>          Comma-separated IDs of roles whose permissions the new role gets too
  --user <userId>          User ID
  --role <roleId>          Role ID
  --url <url>              Server URL (default: http://127.0.0.1:18789)
  --token <token>          Auth token (default: SECUREYEOMAN_TOKEN)
  --json                   Output raw JSON
  -h, --help               Show this help
`;

export const roleCommand: Command = {
  name: 'role',
  description: 'Manage RBAC roles and user assignments',
  usage: 'secureyeoman role <list|create|delete|assign|revoke|assignments> [options]',

  async run(ctx: CommandContext): Promise<number> {
    const help = extractBoolFlag(ctx.argv, 'help', 'h');
    if (help.value) {
      ctx.stdout.write(`${USAGE}\n`);
      return 0;
    }
    try {
      return await runAction(ctx, help.rest);
    } catch (err) {
      ctx.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  },
};

/** One entry per resource with all its actions, as the server stores them. */
function parsePermissions(list: string): RoleDefinition['permissions'] {
  const actions = new Map<string, string[]>();
  for (const pair of list
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const [resource = '', action = '*'] = pair.split(':');
    actions.set(resource, [...(actions.get(resource) ?? []), action]);
  }
  return [...actions].map(([resource, list]) => ({ resource, actions: list }));
}

async function runAction({ stdout, stderr }: CommandContext, argv: string[]): Promise<number> {
  const { baseUrl: url, token, json: jsonFlag, rest } = extractCommonFlags(argv);
  const action = rest[0] ?? 'list';
  const restArgs = rest.slice(1);

  /** Prints the answer as JSON with --json, otherwise `text`. */
  const done = (data: unknown, text: string): number => {
    stdout.write(jsonFlag ? JSON.stringify(data, null, 2) + '\n' : text);
    return 0;
  };
  const failed = (result: { status: number; data: unknown }): number => {
    stderr.write(`Error: ${apiErrorMessage(result)}\n`);
    return 1;
  };

  switch (action) {
    case 'list': {
      const result = await apiCall(url, '/api/v1/auth/roles', { token });
      if (!result.ok) return failed(result);
      // sy-core once marked its own roles with isSystem. Older gateways list the actions of a
      // permission together, the other servers one by one.
      const { roles } = result.data as {
        roles: {
          id: string;
          name: string;
          isBuiltin?: boolean;
          isSystem?: boolean;
          permissions: { resource: string; action?: string; actions?: string[] }[];
        }[];
      };
      const rows = roles.map((r) => ({
        id: r.id,
        name: r.name,
        builtin: r.isBuiltin || r.isSystem ? 'yes' : 'no',
        permissions: r.permissions
          .flatMap((p) => (p.actions ?? [p.action]).map((a) => `${p.resource}:${a}`))
          .join(', '),
      }));
      return done(roles, formatTable(rows, ['id', 'name', 'builtin', 'permissions']) + '\n');
    }

    case 'create': {
      const { value: name, rest: r1 } = extractFlag(restArgs, 'name');
      const { value: permsRaw, rest: r2 } = extractFlag(r1, 'permissions');
      const { value: description, rest: r3 } = extractFlag(r2, 'description');
      const { value: inheritRaw } = extractFlag(r3, 'inherit');

      if (!name) {
        stderr.write('Error: --name is required\n');
        return 1;
      }
      if (!permsRaw) {
        stderr.write('Error: --permissions is required (comma-separated resource:action)\n');
        return 1;
      }

      const inheritFrom = inheritRaw
        ?.split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const result = await apiCall(url, '/api/v1/auth/roles', {
        method: 'POST',
        token,
        body: { name, description, permissions: parsePermissions(permsRaw), inheritFrom },
      });
      if (!result.ok) return failed(result);
      // The gateway answers { role }, sy-core the bare role.
      const data = result.data as { role?: RoleDefinition } & RoleDefinition;
      const created = data.role ?? data;
      return done(data, `Created role: ${created.id} (${created.name})\n`);
    }

    case 'delete': {
      const roleId = restArgs[0];
      if (!roleId) {
        stderr.write('Error: role ID argument is required\n');
        return 1;
      }
      const result = await apiCall(url, `/api/v1/auth/roles/${encodeURIComponent(roleId)}`, {
        method: 'DELETE',
        token,
      });
      if (!result.ok) return failed(result);
      return done({ deleted: true }, `Deleted role: ${roleId}\n`);
    }

    case 'assign': {
      const { value: userId, rest: r1 } = extractFlag(restArgs, 'user');
      const { value: roleId } = extractFlag(r1, 'role');

      if (!userId) {
        stderr.write('Error: --user is required\n');
        return 1;
      }
      if (!roleId) {
        stderr.write('Error: --role is required\n');
        return 1;
      }

      const result = await apiCall(url, '/api/v1/auth/assignments', {
        method: 'POST',
        token,
        body: { userId, roleId },
      });
      if (!result.ok) return failed(result);
      return done(result.data, `Assigned role ${roleId} to user ${userId}\n`);
    }

    case 'revoke': {
      const { value: userId } = extractFlag(restArgs, 'user');
      if (!userId) {
        stderr.write('Error: --user is required\n');
        return 1;
      }

      const result = await apiCall(url, `/api/v1/auth/assignments/${encodeURIComponent(userId)}`, {
        method: 'DELETE',
        token,
      });
      if (!result.ok) return failed(result);
      return done({ revoked: true }, `Revoked role assignment for user ${userId}\n`);
    }

    case 'assignments': {
      const result = await apiCall(url, '/api/v1/auth/assignments', { token });
      if (!result.ok) return failed(result);
      const { assignments } = result.data as {
        assignments: { userId: string; roleId: string }[];
      };
      const rows = assignments.map(({ userId, roleId }) => ({ userId, roleId }));
      return done(assignments, formatTable(rows, ['userId', 'roleId']) + '\n');
    }

    default:
      stderr.write(
        `Unknown action: ${action}\nUsage: secureyeoman role [list|create|delete|assign|revoke|assignments]\n`
      );
      return 1;
  }
}
