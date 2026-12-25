/** Arguments of the CI tools stay in their place in the path of a request. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServiceConfig } from '@secureyeoman/shared';
import { connect, passThrough } from '../test-support/fake-core.js';
import { registerGithubActionsTools } from './github-actions-tools.js';
import { registerGitlabCiTools } from './gitlab-ci-tools.js';
import { registerJenkinsTools } from './jenkins-tools.js';
import { registerNorthflankTools } from './northflank-tools.js';

const config = {
  exposeGithubActions: true,
  exposeJenkins: true,
  jenkinsUrl: 'https://ci.example.com/base/',
  jenkinsUsername: 'bot',
  jenkinsApiToken: 'token',
  exposeGitlabCi: true,
  gitlabUrl: 'https://gitlab.example.com',
  gitlabToken: 'token',
  exposeNorthflank: true,
  northflankApiKey: 'key',
} as McpServiceConfig;

async function ciTools() {
  const sent: string[] = [];
  vi.stubEnv('GITHUB_TOKEN', 'token');
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    sent.push(`${init?.method ?? 'GET'} ${new URL(url).pathname}`);
    return Response.json({});
  });
  const mcp = await connect((server) => {
    registerGithubActionsTools(server, config, passThrough());
    registerGitlabCiTools(server, config, passThrough());
    registerJenkinsTools(server, config, passThrough());
    registerNorthflankTools(server, config, passThrough());
  });
  return { ...mcp, sent };
}

describe('CI tools', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    [
      'gha_dispatch_workflow',
      { owner: 'o', repo: 'r', workflowId: 'a/../b.yml?x#y', ref: 'main' },
      'POST /repos/o/r/actions/workflows/a%2F..%2Fb.yml%3Fx%23y/dispatches',
    ],
    [
      'gitlab_list_pipelines',
      { projectId: 'group/sub/repo' },
      'GET /api/v4/projects/group%2Fsub%2Frepo/pipelines',
    ],
    [
      'gitlab_list_pipelines',
      { projectId: 'group%2Frepo' },
      'GET /api/v4/projects/group%2Frepo/pipelines',
    ],
    [
      'jenkins_get_build',
      { jobName: 'team/my job', buildNumber: 3 },
      'GET /base/job/team/job/my%20job/3/api/json',
    ],
    [
      'northflank_get_build',
      { projectId: 'p?', serviceId: 's/..', buildId: 'b' },
      'GET /v1/projects/p%3F/services/s%2F../builds/b',
    ],
  ])('%s sends %j to one place', async (tool, args, expected) => {
    const { client, call, sent } = await ciTools();
    const names = (await client.listTools()).tools.map(({ name }) => name);
    if (!names.includes(tool)) throw new Error(`No ${tool} in ${names.join(', ')}`);
    await call(tool, args);
    expect(sent).toEqual([expected]);
  });

  it('refuses names that climb to another route, and sends nothing', async () => {
    const { client, call, sent } = await ciTools();
    const { tools } = await client.listTools();
    let refused = 0;
    for (const tool of tools) {
      const properties = tool.inputSchema.properties as Record<string, { type?: string }>;
      const names = ['owner', 'repo', 'workflowId', 'projectId', 'jobName', 'serviceId', 'buildId'];
      for (const hostile of names.filter((name) => properties[name]?.type === 'string')) {
        const args = Object.fromEntries(
          Object.entries(properties).map(([name, { type }]) => [
            name,
            type === 'object' ? {} : type === 'integer' || type === 'number' ? 1 : 'x',
          ])
        );
        const result = await call(tool.name, { ...args, [hostile]: '..' });
        expect([tool.name, hostile, result.isError]).toEqual([tool.name, hostile, true]);
        refused++;
      }
    }
    expect(refused).toBeGreaterThan(25);
    expect(sent).toEqual([]);
  });
});
