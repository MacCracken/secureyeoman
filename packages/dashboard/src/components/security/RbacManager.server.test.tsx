// @vitest-environment jsdom
/** Roles and who has them against the answers of sy-core (routes/auth/roles.rs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useQuery } from '@tanstack/react-query';
import { fetchApiKeys } from '../../api/client';
import { RolesSettings, UserRoleAssignments } from './RbacManager';
import { mockServer, reply } from '../../test/mock-server';
import { renderWithQuery } from '../../test/render-with-query';

const ops = {
  id: 'role_ops',
  name: 'Ops',
  description: 'Runs the tasks',
  permissions: [{ resource: 'tasks', action: 'read' }],
  inheritFrom: ['role_viewer'],
  isBuiltin: false,
};
/** Another view that shows the API keys. */
function ApiKeys() {
  useQuery({ queryKey: ['apiKeys'], queryFn: fetchApiKeys });
  return null;
}
const unavailable = reply(503, { error: 'Database not available' });

describe('Roles', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes the description and the inherited roles of a role', async () => {
    const server = mockServer({
      'GET /auth/roles': { roles: [ops] },
      'PUT /auth/roles/role_ops': { role: { ...ops, description: '', inheritFrom: [] } },
    });
    renderWithQuery(<RolesSettings />);
    await userEvent.click(await screen.findByTitle('Edit role'));
    await userEvent.clear(screen.getByDisplayValue('Runs the tasks'));
    await userEvent.clear(screen.getByDisplayValue('role_viewer'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(server.to('PUT /auth/roles/role_ops')[0]?.body).toEqual({
        name: 'Ops',
        description: '',
        permissions: [{ resource: 'tasks', action: 'read' }],
        inheritFrom: [],
      });
    });
  });

  it('keeps what was typed when a role is refused, and says why', async () => {
    mockServer({
      'GET /auth/roles': { roles: [ops] },
      'POST /auth/roles': reply(409, { error: 'A role with the id role_ops already exists' }),
    });
    renderWithQuery(<RolesSettings />);
    await userEvent.click(await screen.findByRole('button', { name: 'Add Custom Role' }));
    await userEvent.type(screen.getByPlaceholderText('e.g. Custom Ops'), 'Ops');
    await userEvent.type(screen.getByPlaceholderText(/tasks:read/), 'tasks:read');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The role was not saved: A role with the id role_ops already exists'
    );
    expect(screen.getByPlaceholderText('e.g. Custom Ops')).toHaveValue('Ops');
  });

  it('says why a role was not deleted', async () => {
    mockServer({
      'GET /auth/roles': { roles: [ops] },
      'DELETE /auth/roles/role_ops': reply(409, { error: 'This role is in use' }),
    });
    renderWithQuery(<RolesSettings />);
    await userEvent.click(await screen.findByTitle('Delete role'));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The role was not deleted: This role is in use'
    );
  });

  it('does not call roles and assignments that could not be loaded missing', async () => {
    mockServer({ 'GET /auth/roles': unavailable, 'GET /auth/assignments': unavailable });
    renderWithQuery(
      <>
        <RolesSettings />
        <UserRoleAssignments />
      </>
    );
    expect(
      await screen.findByText('Could not load the roles: Database not available')
    ).toBeInTheDocument();
    expect(
      await screen.findByText('Could not load the role assignments: Database not available')
    ).toBeInTheDocument();
    expect(screen.queryByText('No roles configured.')).not.toBeInTheDocument();
    expect(screen.queryByText('No active user role assignments.')).not.toBeInTheDocument();
  });

  it('assigns a role to the ID that single sign-on gives a user, and revokes it', async () => {
    const userId = 'oidc:https://login.example.com|00u1';
    const server = mockServer({
      'GET /auth/roles': { roles: [ops] },
      'GET /auth/assignments': { assignments: [] },
      'GET /auth/api-keys': { keys: [] },
    });
    const revoke = `DELETE /auth/assignments/${encodeURIComponent(userId)}`;
    server.routes['POST /auth/assignments'] = () => {
      server.routes['GET /auth/assignments'] = { assignments: [{ userId, roleId: 'role_ops' }] };
      return reply(201, { assignment: { userId, roleId: 'role_ops' } });
    };
    server.routes[revoke] = () => {
      server.routes['GET /auth/assignments'] = { assignments: [] };
      return { message: 'Assignment revoked', revokedKeys: 1 };
    };
    renderWithQuery(
      <>
        <UserRoleAssignments />
        <ApiKeys />
      </>
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Assign Role' }));
    await userEvent.type(screen.getByLabelText('User ID'), userId);
    await userEvent.selectOptions(screen.getByRole('combobox'), 'role_ops');
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));
    expect(await screen.findByRole('cell', { name: userId })).toBeInTheDocument();
    expect(server.to('POST /auth/assignments')[0].body).toEqual({ userId, roleId: 'role_ops' });

    await userEvent.click(screen.getByTitle('Revoke assignment'));
    expect(screen.getByText(/API keys they made with the assigned one stop/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('No active user role assignments.')).toBeInTheDocument();
    expect(server.to(revoke)).toHaveLength(1);
    // The server has revoked those keys
    await waitFor(() => {
      expect(server.to('GET /auth/api-keys')).toHaveLength(2);
    });
  });

  it('says why a role was not assigned, and why not revoked', async () => {
    const server = mockServer({
      'GET /auth/roles': { roles: [ops] },
      'GET /auth/assignments': { assignments: [{ userId: 'ann', roleId: 'role_ops' }] },
      'POST /auth/assignments': reply(400, {
        error: 'The configured administrator always has the admin role',
      }),
      'DELETE /auth/assignments/ann': reply(404, { error: 'No active assignment for this user' }),
    });
    renderWithQuery(<UserRoleAssignments />);
    await userEvent.click(await screen.findByTitle('Revoke assignment'));
    await userEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The role was not revoked: No active assignment for this user'
    );

    await userEvent.click(screen.getByRole('button', { name: 'Assign Role' }));
    const user = screen.getByPlaceholderText(/^oidc:/);
    await userEvent.type(user, 'admin');
    await userEvent.selectOptions(screen.getByRole('combobox'), 'role_ops');
    await userEvent.click(screen.getByRole('button', { name: 'Assign' }));
    expect(
      await screen.findByText(/The role was not assigned: The configured administrator/)
    ).toBeInTheDocument();
    expect(user).toHaveValue('admin');
    expect(server.to('POST /auth/assignments')[0].body).toEqual({
      userId: 'admin',
      roleId: 'role_ops',
    });
  });
});
