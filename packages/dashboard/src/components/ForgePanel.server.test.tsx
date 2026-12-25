// @vitest-environment jsdom
/** The code forges against the answers of sy-core (routes/forge.rs). */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ForgePanel } from './ForgePanel';
import { mockServer, notImplemented, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const github = { key: 'github:github.com', provider: 'github', baseUrl: 'https://github.com' };
const gitea = { key: 'gitea:git.home', provider: 'gitea', baseUrl: 'https://git.home' };
const path = (forge: { key: string }) => `/forge/${encodeURIComponent(forge.key)}`;
const repo = {
  id: '1',
  owner: 'ada',
  name: 'engine',
  fullName: 'ada/engine',
  description: null,
  visibility: 'public',
  defaultBranch: 'main',
  url: 'https://github.com/ada/engine',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-02T00:00:00Z',
};
const routes = {
  'GET /forge/connections': { connections: [github, gitea] },
  [`GET ${path(github)}/repos`]: { repos: [repo] },
  [`GET ${path(github)}/repos/ada/engine/pulls`]: { pulls: [] },
};

describe('Code forges', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('adds a forge without a token, which is optional', async () => {
    const server = mockServer({
      ...routes,
      'GET /forge/connections': { connections: [] },
      'POST /forge/connections': reply(201, github),
    });
    renderWithQuery(<ForgePanel />);
    await userEvent.click(screen.getByRole('button', { name: '+ Add Forge' }));
    await userEvent.type(screen.getByPlaceholderText(/Base URL/), 'https://github.com');
    server.routes['GET /forge/connections'] = { connections: [github] };
    await userEvent.click(screen.getByRole('button', { name: 'Add Connection' }));

    expect(await screen.findByText('github:github.com')).toBeInTheDocument();
    expect(server.to('POST /forge/connections')[0].body).toEqual({
      provider: 'github',
      baseUrl: 'https://github.com',
    });
  });

  it('keeps the form and shows why a forge was refused', async () => {
    mockServer({
      ...routes,
      'POST /forge/connections': reply(400, {
        error: 'baseUrl must be an http or https URL without credentials',
      }),
    });
    renderWithQuery(<ForgePanel />);
    await userEvent.click(screen.getByRole('button', { name: '+ Add Forge' }));
    await userEvent.type(screen.getByPlaceholderText(/Base URL/), 'github.com');
    await userEvent.click(screen.getByRole('button', { name: 'Add Connection' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('baseUrl must be an http or https');
    expect(screen.getByPlaceholderText(/Base URL/)).toHaveValue('github.com');
  });

  it('says that the forges could not be loaded instead of showing none', async () => {
    mockServer({
      ...routes,
      'GET /forge/connections': reply(403, { error: 'Admin role required' }),
    });
    renderWithQuery(<ForgePanel />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Admin role required');
    expect(screen.queryByText('No forge connections configured')).not.toBeInTheDocument();
  });

  it('shows a failed removal, and leaves another open forge open', async () => {
    const server = mockServer({
      ...routes,
      [`DELETE /forge/connections/${encodeURIComponent(gitea.key)}`]: reply(500, {
        error: 'Internal server error',
      }),
    });
    renderWithQuery(<ForgePanel />);
    await userEvent.click(await screen.findByText('GitHub'));
    expect(await screen.findByText('ada/engine')).toBeInTheDocument();

    const card = screen.getByText('gitea:git.home').closest<HTMLElement>('.card')!;
    await userEvent.click(within(card).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error');

    server.routes[`DELETE /forge/connections/${encodeURIComponent(gitea.key)}`] = reply(204);
    server.routes['GET /forge/connections'] = { connections: [github] };
    await userEvent.click(within(card).getByRole('button', { name: 'Remove' }));
    await vi.waitFor(() => {
      expect(screen.queryByText('gitea:git.home')).not.toBeInTheDocument();
    });
    expect(screen.getByText('ada/engine')).toBeInTheDocument();
  });

  it('lists pipelines without a commit, and shows a missing provider feature', async () => {
    const server = mockServer({
      ...routes,
      [`GET ${path(github)}/repos/ada/engine/pipelines`]: {
        pipelines: [
          { id: '7', name: 'Pipeline #7', status: 'running', ref: 'main', sha: null, url: null },
        ],
      },
    });
    const { unmount } = renderWithQuery(<ForgePanel />);
    const open = async () => {
      await userEvent.click(await screen.findByText('GitHub'));
      await userEvent.click(await screen.findByText('ada/engine'));
      await userEvent.click(screen.getByRole('button', { name: 'Pipelines' }));
    };
    await open();
    expect(await screen.findByText('Pipeline #7')).toBeInTheDocument();
    expect(screen.getByText('main')).toBeInTheDocument();
    unmount();

    server.routes[`GET ${path(github)}/repos/ada/engine/pipelines`] = notImplemented(
      'Pipelines of Bitbucket Server is not implemented on this server yet'
    );
    renderWithQuery(<ForgePanel />);
    await open();
    expect(await screen.findByRole('alert')).toHaveTextContent('not implemented on this server');
  });
});
