/**
 * The GitHub, Google Calendar, Jira, Todoist, Twitter and message tools against
 * a core that answers as sy-core does.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connect, fakeCore, passThrough } from '../test-support/fake-core.js';
import { registerGithubApiTools } from './github-api-tools.js';
import { registerGoogleCalendarTools } from './googlecalendar-tools.js';
import { registerIntegrationTools } from './integration-tools.js';
import { registerJiraTools } from './jira-tools.js';
import { registerTodoistTools } from './todoist-tools.js';
import { registerTwitterTools } from './twitter-tools.js';

const noContent = () => new Response(null, { status: 204 });

async function tools(routes: Parameters<typeof fakeCore>[0], tokenSecret?: string) {
  const { client, requests } = fakeCore(routes);
  const middleware = passThrough();
  const mcp = await connect((server) => {
    registerGithubApiTools(server, client, middleware, tokenSecret);
    registerGoogleCalendarTools(server, client, middleware);
    registerIntegrationTools(server, client, middleware);
    registerJiraTools(server, client, middleware);
    registerTodoistTools(server, client, middleware);
    registerTwitterTools(server, client, middleware);
  });
  return { ...mcp, requests };
}

describe('external service tools', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['jira_update_issue', { issueKey: 'P-1', summary: 'x' }, 'PUT', 'jira/issues/P-1'],
    [
      'jira_transition_issue',
      { issueKey: 'P-1', transitionId: '31' },
      'POST',
      'jira/issues/P-1/transitions',
    ],
    ['todoist_complete_task', { taskId: '7' }, 'POST', 'todoist/tasks/7/close'],
    ['gcal_delete_event', { eventId: 'e1' }, 'DELETE', 'googlecalendar/events/e1'],
  ])('%s succeeds when core confirms without a body', async (tool, args, method, path) => {
    const { call, requests } = await tools({
      [`${method} /api/v1/integrations/${path}`]: noContent,
    });
    const result = await call(tool, args);
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ success: true });
    expect(requests).toHaveLength(1);
  });

  it('github_delete_ssh_key succeeds when core confirms without a body', async () => {
    const { call } = await tools({ 'DELETE /api/v1/github/ssh-keys/42': noContent });
    const result = await call('github_delete_ssh_key', { key_id: 42 });
    expect(result.isError).toBe(false);
    expect(result.json()).toEqual({ deleted: true, key_id: 42 });
  });

  it('gcal_delete_event deletes from the calendar it is told', async () => {
    const { call, requests } = await tools({
      'DELETE /api/v1/integrations/googlecalendar/events/e1': noContent,
    });
    await call('gcal_delete_event', { eventId: 'e1', calendarId: 'team@example.com' });
    expect(requests).toMatchObject([{ query: { calendarId: 'team@example.com' } }]);
  });

  it('jira_transition_issue and todoist_create_task send the fields sy-core reads', async () => {
    const { call, requests } = await tools({
      'POST /api/v1/integrations/jira/issues/P-1/transitions': noContent,
      'POST /api/v1/integrations/todoist/tasks': { id: '7' },
    });
    await call('jira_transition_issue', { issueKey: 'P-1', transitionId: '31' });
    await call('todoist_create_task', { content: 'c', projectId: 'p', dueString: 'tomorrow' });
    expect(requests).toMatchObject([
      { body: { transitionId: '31' } },
      { body: { content: 'c', projectId: 'p', dueString: 'tomorrow' } },
    ]);
  });

  it('says that Jira assignees are account ids', async () => {
    const { client } = await tools({});
    const { tools: listed } = await client.listTools();
    for (const name of ['jira_create_issue', 'jira_update_issue']) {
      const { properties } = listed.find((tool) => tool.name === name)!.inputSchema;
      expect((properties as any).assignee.description).toMatch(/^Account ID .* not .* email/);
    }
  });

  it('twitter_search and twitter_post_tweet send the names sy-core reads', async () => {
    const { call, requests } = await tools({
      'GET /api/v1/twitter/search': { data: [] },
      'POST /api/v1/twitter/tweets': { id: '1' },
    });
    await call('twitter_search', { q: '#AI lang:en', maxResults: 50, nextToken: 'n' });
    await call('twitter_post_tweet', { text: 'I agree', replyToTweetId: '123' });
    expect(requests).toMatchObject([
      { query: { q: '#AI lang:en', maxResults: '50', nextToken: 'n' } },
      { body: { text: 'I agree', replyToTweetId: '123' } },
    ]);
  });

  it('integration_send says why sy-core delivers nothing', async () => {
    const { call } = await tools({
      'POST /api/v1/integrations/i1/messages': () =>
        Response.json(
          { error: 'Not implemented', message: 'sy-core has no message adapters' },
          { status: 501 }
        ),
    });
    const result = await call('integration_send', { integrationId: 'i1', chatId: 'c', text: 't' });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('This core does not offer this function');
    expect(result.text).toContain('sy-core has no message adapters');
  });

  it('github_sync_fork sends only the branch', async () => {
    const { client, call, requests } = await tools({
      'POST /api/v1/github/repos/me/fork/sync-fork': { merge_type: 'fast-forward' },
    });
    const result = await call('github_sync_fork', { owner: 'me', repo: 'fork', base: 'main' });
    expect(result.json()).toEqual({ merge_type: 'fast-forward' });
    expect(requests).toMatchObject([{ body: { base: 'main' } }]);
    const tool = (await client.listTools()).tools.find((t) => t.name === 'github_sync_fork')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(['owner', 'repo', 'base']);
  });

  it('a repository name cannot lead to another route', async () => {
    const { call, requests } = await tools({});
    const result = await call('github_get_repo', { owner: '..', repo: '../mcp/servers' });
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  describe('github_setup_ssh', () => {
    const SECRET = 'PUT /api/v1/secrets/GITHUB_SSH_LAPTOP';

    async function setUp(answer: () => Response, tokenSecret?: string) {
      const home = await mkdtemp(join(tmpdir(), 'mcp-home-'));
      vi.stubEnv('HOME', home);
      try {
        const { call, requests } = await tools(
          { 'POST /api/v1/github/ssh-keys': { id: 7 }, [SECRET]: answer },
          tokenSecret
        );
        const result = await call('github_setup_ssh', { title: 'laptop' });
        const key = await readFile(join(home, '.ssh/yeoman_github_ed25519'), 'utf8');
        expect(key).toContain('OPENSSH PRIVATE KEY');
        expect(result.isError).toBe(false);
        return { result: result.json(), stored: requests.filter((r) => r.method === 'PUT') };
      } finally {
        await rm(home, { recursive: true });
      }
    }

    it('names the copy in SecretsManager when core has stored it', async () => {
      const { result, stored } = await setUp(noContent, 's'.repeat(32));
      expect(stored).toHaveLength(1);
      expect(result.secretName).toBe('GITHUB_SSH_LAPTOP');
      expect(result.message).toContain('An encrypted copy is in SecretsManager');
    });

    it('says that core refused the copy', async () => {
      const refuse = () => Response.json({ error: 'Insufficient permissions' }, { status: 403 });
      const { result } = await setUp(refuse, 's'.repeat(32));
      expect(result.secretName).toBeUndefined();
      expect(result.message).toMatch(/NOT copied to SecretsManager .*Insufficient permissions/);
    });

    it('says that there is no copy without a token secret', async () => {
      const { result, stored } = await setUp(noContent);
      expect(stored).toEqual([]);
      expect(result.secretName).toBeUndefined();
      expect(result.message).toContain('NOT copied to SecretsManager');
    });
  });
});
