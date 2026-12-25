// @vitest-environment jsdom
/** The security settings against GET /security/policy of sy-core, which enforces only a part. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SecuritySettings } from './SecuritySettings';
import { mockServer, notImplemented, reply } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const NOT_ENFORCED = {
  sandboxDynamicTools: false,
  allowAnomalyDetection: false,
  sandboxFirecracker: false,
  sandboxGvisor: false,
  sandboxWasm: false,
  sandboxCredentialProxy: false,
  promptGuardMode: 'disabled',
  responseGuardMode: 'disabled',
  jailbreakThreshold: null,
  jailbreakAction: null,
  strictSystemPromptConfidentiality: false,
  abuseDetectionEnabled: false,
  contentGuardrailsToxicityEnabled: false,
  contentGuardrailsToxicityMode: null,
  contentGuardrailsToxicityClassifierUrl: null,
  contentGuardrailsToxicityThreshold: null,
  contentGuardrailsBlockedTopics: [],
  contentGuardrailsGroundingEnabled: false,
  contentGuardrailsGroundingMode: null,
};
const policy = {
  allowDynamicTools: true,
  allowSwarms: false,
  allowWorkflows: false,
  allowSubAgents: false,
  contentGuardrailsEnabled: true,
  contentGuardrailsPiiMode: 'disabled',
  contentGuardrailsBlockList: [],
  ...NOT_ENFORCED,
  notEnforced: Object.keys(NOT_ENFORCED),
};

describe('Security settings of a server that enforces only some of them', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    'Anomaly Detection',
    'Sandboxed Execution',
    'gVisor Isolation',
    'Firecracker microVM',
    'WASM Isolation',
    'Outbound Credential Proxy',
  ])('shows %s as not available, without a switch', async (label) => {
    mockServer({ 'GET /security/policy': policy });
    renderWithQuery(<SecuritySettings />);

    const row = (await screen.findByText(label)).parentElement!.parentElement!;
    expect(row).toHaveTextContent('Not available on this server');
    expect(within(row).queryByRole('switch')).not.toBeInTheDocument();
  });

  it('shows no prompt protection that does not exist', async () => {
    mockServer({ 'GET /security/policy': policy });
    renderWithQuery(<SecuritySettings />);
    await userEvent.click(await screen.findByRole('button', { name: /Prompt Security/ }));

    const section = screen.getByText('Prompt Guard Mode').closest('.card')!;
    // Both guards, the jailbreak threshold and action, confidentiality and abuse detection
    expect(
      within(section as HTMLElement).getAllByText('Not available on this server')
    ).toHaveLength(6);
    expect(section).not.toHaveTextContent('0.50');
    expect(section.querySelector('select, input, [role="switch"]')).toBeNull();
  });

  it('offers only the content guardrails that exist', async () => {
    mockServer({ 'GET /security/policy': policy });
    renderWithQuery(<SecuritySettings />);
    await userEvent.click(await screen.findByRole('button', { name: /Content Guardrails/ }));

    const section = within(screen.getByText('PII Detection Mode').closest<HTMLElement>('.card')!);
    expect(section.getAllByText('Not available on this server')).toHaveLength(3);
    for (const label of ['Toxicity Filtering', 'Blocked Topics', 'Grounding Verification']) {
      const setting = section.getByText(label).closest<HTMLElement>('.space-y-1, .space-y-3')!;
      expect(setting).toHaveTextContent('Not available on this server');
      expect(setting.querySelector('textarea, select, input, [role="switch"]')).toBeNull();
    }
    expect(section.getAllByRole('switch')).toHaveLength(1);
    expect(section.getByRole('combobox')).toHaveValue('disabled');
    expect(section.getByRole('textbox', { name: 'Block List' })).toHaveValue('');
  });

  it('offers no content guardrails to a server that has none', async () => {
    mockServer({
      'GET /security/policy': {
        ...policy,
        contentGuardrailsEnabled: false,
        notEnforced: [...policy.notEnforced, 'contentGuardrailsEnabled'],
      },
    });
    renderWithQuery(<SecuritySettings />);
    await userEvent.click(await screen.findByRole('button', { name: /Content Guardrails/ }));

    const section = screen.getByText('Enable Content Guardrails').closest('.card')!;
    expect(section).toHaveTextContent('Not available on this server');
    expect(section.querySelector('select, input, [role="switch"]')).toBeNull();
  });

  it('says so when the delegation setting did not follow its switch', async () => {
    const server = mockServer({
      'GET /security/policy': policy,
      'PATCH /security/policy': { ...policy, allowSubAgents: true },
      'PATCH /agents/config': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<SecuritySettings />);
    await userEvent.click(
      await screen.findByRole('switch', { name: 'Toggle Sub-Agent Delegation' })
    );

    expect(
      await screen.findByText('The last change was not saved: Database not available')
    ).toBeInTheDocument();
    expect(server.to('PATCH /agents/config')[0].body).toEqual({ enabled: true });
  });

  it('does not count servers it could not load', async () => {
    mockServer({
      'GET /security/policy': policy,
      'GET /mcp/servers': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<SecuritySettings />);

    const card = (await screen.findByText('MCP Servers')).closest('.card')!;
    await waitFor(() => {
      expect(card).toHaveTextContent('Configurednot availableEnablednot available');
    });
  });

  it('still changes a setting the server enforces', async () => {
    const server = mockServer({
      'GET /security/policy': policy,
      'PATCH /security/policy': { ...policy, allowWorkflows: true },
    });
    renderWithQuery(<SecuritySettings />);
    await userEvent.click(
      await screen.findByRole('switch', { name: 'Toggle Workflow Orchestration' })
    );

    await waitFor(() => {
      expect(server.to('PATCH /security/policy')[0]?.body).toEqual({ allowWorkflows: true });
    });
  });

  it('shows why the server refused a change', async () => {
    const message = 'The security setting allowWorkflows is not implemented on this server yet';
    mockServer({
      'GET /security/policy': policy,
      'PATCH /security/policy': notImplemented(message),
    });
    renderWithQuery(<SecuritySettings />);
    await userEvent.click(
      await screen.findByRole('switch', { name: 'Toggle Workflow Orchestration' })
    );

    expect(
      await screen.findByText(`The last change was not saved: ${message}`)
    ).toBeInTheDocument();
  });
});
