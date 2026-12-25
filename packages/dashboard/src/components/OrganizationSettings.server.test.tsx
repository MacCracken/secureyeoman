// @vitest-environment jsdom
/** Users and workspaces against the answers of crates/sy-core/src/routes/{users,workspace}.rs. */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UsersSettings } from './UsersSettings';
import { WorkspacesSettings } from './WorkspacesSettings';
import { mockServer, reply } from '../test/mock-server';

const user = (id: string, displayName: string) => ({
  id,
  email: `${id}@example.com`,
  displayName,
  isAdmin: false,
  isBuiltin: false,
  createdAt: 1_760_000_000_000,
  lastLoginAt: null,
});

const workspace = {
  id: 'w1',
  name: 'Engineering',
  description: 'Builds things',
  settings: {},
  members: [{ userId: 'u1', role: 'owner', joinedAt: 1 }],
  createdAt: 1_760_000_000_000,
  updatedAt: 1_760_000_000_000,
};

function open(element: ReactElement, routes: Record<string, unknown>) {
  const server = mockServer({
    'GET /auth/users': { users: [user('u1', 'Ann'), user('u2', 'Ben')], total: 2 },
    'GET /workspaces': { workspaces: [workspace], total: 1 },
    'GET /workspaces/w1/members': { members: workspace.members, total: 1 },
    ...routes,
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
  return { server, user: userEvent.setup() };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UsersSettings', () => {
  it('does not show a failed request as "No users found"', async () => {
    open(<UsersSettings />, { 'GET /auth/users': reply(403, { error: 'Forbidden' }) });
    expect(await screen.findByText('Could not load the users: Forbidden')).toBeInTheDocument();
    expect(screen.queryByText('No users found.')).not.toBeInTheDocument();
  });

  it('keeps a new user that the server refuses, then creates it', async () => {
    const { server, user: u } = open(<UsersSettings />, {
      'POST /auth/users': reply(409, { error: 'A user with this email already exists' }),
    });
    await u.click(await screen.findByRole('button', { name: /Add User/ }));
    await u.type(screen.getByPlaceholderText('user@example.com'), 'cy@example.com');
    await u.type(screen.getByPlaceholderText('Jane Doe'), 'Cy');
    expect(screen.getByText(/Nobody can sign in with an account/)).toBeInTheDocument();
    expect(screen.queryByText('Password')).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await u.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('A user with this email already exists')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('user@example.com')).toHaveValue('cy@example.com');
    expect(server.to('POST /auth/users')[0].body).toEqual({
      email: 'cy@example.com',
      displayName: 'Cy',
    });

    server.routes['POST /auth/users'] = reply(201, { user: user('u3', 'Cy') });
    server.routes['GET /auth/users'] = { users: [user('u3', 'Cy')], total: 1 };
    await u.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('u3@example.com')).toBeInTheDocument();
  });

  it('leaves the next user open for editing when a save is answered late', async () => {
    let answer = (_: unknown) => {};
    const { server, user: u } = open(<UsersSettings />, {
      'PUT /auth/users/u1': () => new Promise((resolve) => (answer = resolve)),
    });
    await u.click((await screen.findAllByTitle('Edit user'))[0]);
    await u.click(screen.getByRole('button', { name: 'Save' }));
    await u.click(screen.getByTitle('Edit user'));
    await u.type(screen.getByDisplayValue('Ben'), 'jamin');
    answer({ user: user('u1', 'Ann') });
    await waitFor(() => {
      expect(server.to('GET /auth/users').length).toBeGreaterThan(1);
    });
    expect(screen.getByDisplayValue('Benjamin')).toBeInTheDocument();
  });

  it('does not call an account an admin that the flag gives no rights', async () => {
    const { server, user: u } = open(<UsersSettings />, {
      'GET /auth/users': {
        users: [
          { ...user('admin', 'Root'), isAdmin: true, isBuiltin: true },
          { ...user('u1', 'Ann'), isAdmin: true },
        ],
        total: 2,
      },
      'PUT /auth/users/u1': { user: user('u1', 'Anna') },
    });
    await screen.findByText('Ann');
    expect(screen.getAllByText('Admin')).toHaveLength(1);

    await u.click(screen.getAllByTitle('Edit user')[1]);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await u.type(screen.getByDisplayValue('Ann'), 'a');
    await u.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(server.to('PUT /auth/users/u1')[0]?.body).toEqual({ displayName: 'Anna' });
    });
  });

  it('shows why a user could not be deleted', async () => {
    const { server, user: u } = open(<UsersSettings />, {
      'DELETE /auth/users/u1': reply(404, { error: 'User not found' }),
    });
    await u.click((await screen.findAllByTitle('Delete user'))[0]);
    await u.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByText('User not found')).toBeInTheDocument();
    expect(server.to('DELETE /auth/users/u1')).toHaveLength(1);
  });
});

describe('WorkspacesSettings', () => {
  it('does not show a failed request as "No workspaces yet"', async () => {
    open(<WorkspacesSettings />, {
      'GET /workspaces': reply(503, { error: 'Database not available' }),
    });
    expect(
      await screen.findByText('Could not load the workspaces: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText(/No workspaces yet/)).not.toBeInTheDocument();
  });

  it('asks for more than the 20 workspaces of a plain request', async () => {
    const { server } = open(<WorkspacesSettings />, {});
    await screen.findByText('Engineering');
    expect(server.to('GET /workspaces')[0].query.get('limit')).toBe('100');
  });

  it('shows why an edit was refused, keeps it, and can empty the description', async () => {
    const { server, user: u } = open(<WorkspacesSettings />, {
      'PUT /workspaces/w1': reply(403, { error: 'Only workspace admins can perform this action' }),
    });
    await u.click(await screen.findByTitle('Edit'));
    await u.clear(screen.getByPlaceholderText('Description (optional)'));
    await u.click(screen.getByRole('button', { name: 'Save' }));
    expect(
      await screen.findByText(
        'Could not save the workspace: Only workspace admins can perform this action'
      )
    ).toBeInTheDocument();
    expect(server.to('PUT /workspaces/w1')[0].body).toEqual({
      name: 'Engineering',
      description: '',
    });
  });

  it('leaves the next workspace open for editing when a save is answered late', async () => {
    let answer = (_: unknown) => {};
    const { server, user: u } = open(<WorkspacesSettings />, {
      'GET /workspaces': { workspaces: [workspace, { ...workspace, id: 'w2', name: 'Sales' }] },
      'PUT /workspaces/w1': () => new Promise((resolve) => (answer = resolve)),
    });
    await u.click((await screen.findAllByTitle('Edit'))[0]);
    await u.click(screen.getByRole('button', { name: 'Save' }));
    await u.click(screen.getByTitle('Edit'));
    await u.type(screen.getByDisplayValue('Sales'), ' team');
    answer({ workspace });
    await waitFor(() => {
      expect(server.to('GET /workspaces').length).toBeGreaterThan(1);
    });
    expect(screen.getByDisplayValue('Sales team')).toBeInTheDocument();
  });

  it('shows why a workspace could not be created or deleted', async () => {
    const { user: u } = open(<WorkspacesSettings />, {
      'POST /workspaces': reply(503, { error: 'Database not available' }),
      'DELETE /workspaces/w1': reply(404, { error: 'Workspace not found' }),
    });
    await u.click(await screen.findByRole('button', { name: 'New Workspace' }));
    await u.type(screen.getByPlaceholderText('e.g. Engineering'), 'Sales');
    await u.click(screen.getByRole('button', { name: 'Create' }));
    expect(await screen.findByText('Database not available')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('e.g. Engineering')).toHaveValue('Sales');

    await u.click(screen.getByTitle('Delete'));
    await u.click(screen.getByText('Delete'));
    expect(
      await screen.findByText('Could not delete the workspace: Workspace not found')
    ).toBeInTheDocument();
  });

  it('shows the refusals of the member routes', async () => {
    const { user: u } = open(<WorkspacesSettings />, {
      'PUT /workspaces/w1/members/u1': reply(400, {
        error: 'Cannot demote the last admin/owner of a workspace',
      }),
      'DELETE /workspaces/w1/members/u1': reply(400, {
        error: 'Cannot remove the last admin/owner from a workspace',
      }),
    });
    await u.click(await screen.findByTitle('Members'));
    await u.selectOptions(await screen.findByLabelText('Select role'), 'viewer');
    expect(await screen.findByText(/Cannot demote the last admin/)).toBeInTheDocument();
    await u.click(screen.getByTitle('Remove member'));
    expect(await screen.findByText(/Cannot remove the last admin/)).toBeInTheDocument();
  });

  it('refreshes the member count of the list after a member was added', async () => {
    const { server, user: u } = open(<WorkspacesSettings />, {
      'POST /workspaces/w1/members': reply(201, {
        member: { userId: 'u2', role: 'member', joinedAt: 2 },
      }),
    });
    expect(await screen.findByText(/1 member$/)).toBeInTheDocument();
    await u.click(screen.getByTitle('Members'));
    await u.click(await screen.findByRole('button', { name: 'Add' }));
    await u.selectOptions(screen.getByLabelText('Select user'), 'u2');
    const members = [...workspace.members, { userId: 'u2', role: 'member', joinedAt: 2 }];
    server.routes['GET /workspaces'] = { workspaces: [{ ...workspace, members }], total: 1 };
    server.routes['GET /workspaces/w1/members'] = { members, total: 2 };
    await u.click(screen.getAllByRole('button', { name: 'Add' })[1]);
    await waitFor(() => {
      expect(screen.getByText(/2 members$/)).toBeInTheDocument();
    });
    expect(server.to('POST /workspaces/w1/members')[0].body).toEqual({
      userId: 'u2',
      role: 'member',
    });
  });
});
