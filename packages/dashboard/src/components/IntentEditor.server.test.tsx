// @vitest-environment jsdom
/** The intent documents against the answers of /intent. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntentEditor } from './IntentEditor';
import { mockServer, notImplemented, reply, type ServerCall } from '../test/mock-server';
import { renderWithQuery } from '../test/render-with-query';

const meta = {
  id: 'i1',
  name: 'Production safety',
  apiVersion: 'v1',
  isActive: false,
  createdAt: 1764590400000,
  updatedAt: 1764590400000,
};
const doc = {
  ...meta,
  goals: [
    {
      id: 'g1',
      name: 'Grow',
      description: '',
      priority: 50,
      successCriteria: '',
      ownerRole: 'admin',
      skills: ['s1'],
      signals: [],
      authorizedActions: [],
    },
  ],
  signals: [
    {
      id: 'sig1',
      name: 'Error rate',
      description: '',
      dataSources: ['db'],
      direction: 'above',
      threshold: 5,
    },
  ],
  dataSources: [],
  authorizedActions: [],
  tradeoffProfiles: [],
  hardBoundaries: [],
  policies: [{ id: 'p1', rule: 'No weekend deploys', rationale: '', enforcement: 'block' }],
  delegationFramework: { tenants: [] },
  context: [],
};
const noneActive = reply(404, { error: 'No active intent document' });
const routes = {
  'GET /security/policy': { allowIntentEditor: true, notEnforced: [] },
  'GET /intent': { intents: [meta] },
  'GET /intent/active': noneActive,
};

describe('Intent editor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('does not say there are no documents when they cannot be loaded', async () => {
    mockServer({ ...routes, 'GET /intent': reply(403, { error: 'Admin role required' }) });
    renderWithQuery(<IntentEditor />);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The intent documents could not be loaded: Admin role required'
    );
    expect(screen.queryByText('No intent documents yet.')).not.toBeInTheDocument();
  });

  it('activates a document and shows it as active', async () => {
    const server = mockServer({ ...routes });
    server.routes['POST /intent/i1/activate'] = () => {
      server.routes['GET /intent/active'] = { intent: { ...doc, isActive: true } };
      return { success: true };
    };
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Activate' }));

    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Activate' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  // Only the TS gateway (packages/core/src/intent/routes.ts) uploads the Rego to OPA.
  it('shows the policies that the policy engine refused, until they are corrected', async () => {
    const policyErrors = [{ id: 'p1', error: 'rego_parse_error: unexpected eof token' }];
    const server = mockServer({
      ...routes,
      'GET /intent/i1': { intent: doc },
      'POST /intent/i1/activate': { success: true, policyErrors },
      'PUT /intent/i1': { intent: doc, policyErrors },
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Activate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'p1: rego_parse_error: unexpected eof token'
    );

    await userEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await userEvent.click(await screen.findByTitle('Edit'));
    await userEvent.click(screen.getByRole('button', { name: 'Save item' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save All Changes' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('p1: rego_parse_error');
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();

    server.routes['PUT /intent/i1'] = { intent: doc };
    await userEvent.click(screen.getByTitle('Edit'));
    await userEvent.click(screen.getByRole('button', { name: 'Save item' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save All Changes' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    await userEvent.click(screen.getByRole('button', { name: 'Intent Documents' }));
    expect(await screen.findByRole('button', { name: 'Activate' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('drops what the policy engine refused with the document', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mockServer({
      ...routes,
      'POST /intent/i1/activate': { success: true, policyErrors: [{ id: 'p1', error: 'bad' }] },
      'DELETE /intent/i1': reply(204),
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Activate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('p1: bad');
    await userEvent.click(screen.getByTitle('Delete intent document'));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
  });

  it('shows why a document was not activated or deleted', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    mockServer({
      ...routes,
      'POST /intent/i1/activate': reply(404, { error: 'Intent document not found' }),
      'DELETE /intent/i1': reply(503, { error: 'Database not available' }),
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Activate' }));
    expect(
      await screen.findByText('The document was not activated: Intent document not found')
    ).toBeInTheDocument();

    await userEvent.click(screen.getByTitle('Delete intent document'));
    expect(
      await screen.findByText('The document was not deleted: Database not available')
    ).toBeInTheDocument();
  });

  it('shows on the tab in use why a document was not created, and keeps the form', async () => {
    mockServer({
      ...routes,
      'POST /intent': reply(400, {
        error: 'Invalid intent document: priority must be 1 to 100',
      }),
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Create Intent' }));
    await userEvent.type(screen.getByPlaceholderText(/Production Safety/), 'Safety');
    await userEvent.click(screen.getAllByRole('button', { name: 'Create Intent' })[1]);

    expect(await screen.findByRole('alert')).toHaveTextContent('priority must be 1 to 100');
    expect(screen.getByDisplayValue('Safety')).toBeInTheDocument();
  });

  it('shows why a signal has no value', async () => {
    mockServer({
      ...routes,
      'GET /intent/active': { intent: doc },
      'GET /intent/signals/sig1/value': notImplemented(
        'Reading a signal from a postgres source is not available in sy-core'
      ),
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Signals' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No value: Reading a signal from a postgres source is not available in sy-core'
    );
    expect(screen.queryByText('Healthy')).not.toBeInTheDocument();
  });

  it('does not say the active document has no signals when it cannot be loaded', async () => {
    mockServer({ ...routes, 'GET /intent/active': reply(503, { error: 'Database down' }) });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Signals' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Database down');
    expect(screen.queryByText(/No signals defined/)).not.toBeInTheDocument();
  });

  it('shows the policies without claiming that they are enforced', async () => {
    mockServer({ ...routes, 'GET /intent/active': { intent: doc } });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Policies' }));

    expect(await screen.findByText('No weekend deploys')).toBeInTheDocument();
    expect(screen.getByText(/does not check agent actions/)).toBeInTheDocument();
    expect(screen.queryByText(/evaluated on every agent action/)).not.toBeInTheDocument();
  });

  it('shows why the enforcement log cannot be loaded', async () => {
    mockServer({
      ...routes,
      'GET /intent/enforcement-log': reply(500, { error: 'Internal server error' }),
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Enforcement Log' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Internal server error');
    expect(screen.queryByText('No enforcement events.')).not.toBeInTheDocument();
  });

  async function editSkills() {
    renderWithQuery(<IntentEditor />);
    // The edit button of the document, then that of the goal
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await userEvent.click(await screen.findByTitle('Edit'));
    const skills = screen.getByDisplayValue('s1');
    await userEvent.clear(skills);
    await userEvent.type(skills, 's1, s2,s3');
    return skills;
  }

  it('lets the user type a comma-separated list, and saves it', async () => {
    const server = mockServer({
      ...routes,
      'GET /intent/i1': { intent: doc },
      'PUT /intent/i1': { intent: doc },
    });
    const skills = await editSkills();
    expect(skills).toHaveValue('s1, s2,s3');
    await userEvent.click(screen.getByRole('button', { name: 'Save item' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save All Changes' }));

    await waitFor(() => {
      expect(server.to('PUT /intent/i1')).toHaveLength(1);
    });
    expect(server.to('PUT /intent/i1')[0].body).toMatchObject({
      goals: [{ id: 'g1', skills: ['s1', 's2', 's3'] }],
    });
  });

  it('keeps the changes and shows why a document was not saved', async () => {
    mockServer({
      ...routes,
      'GET /intent/i1': { intent: doc },
      'PUT /intent/i1': reply(400, {
        error: 'Invalid intent document: a required text is empty',
      }),
    });
    await editSkills();
    await userEvent.click(screen.getByRole('button', { name: 'Save item' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save All Changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The changes were not saved: Invalid intent document: a required text is empty'
    );
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('keeps what is changed while the document is being saved', async () => {
    let answer = () => {};
    const server = mockServer({
      ...routes,
      'GET /intent/i1': { intent: doc },
      'PUT /intent/i1': ({ body }: ServerCall) =>
        new Promise((resolve) => {
          answer = () => {
            resolve({ intent: body });
          };
        }),
    });
    const change = async (name: string) => {
      await userEvent.click(screen.getByTitle('Edit'));
      const field = screen.getByPlaceholderText('Grow ARR');
      await userEvent.clear(field);
      await userEvent.type(field, name);
      await userEvent.click(screen.getByRole('button', { name: 'Save item' }));
    };
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByTitle('Edit');

    await change('Grow twice');
    await userEvent.click(screen.getByRole('button', { name: 'Save All Changes' }));
    await change('Grow three times');
    answer();
    const save = await screen.findByRole('button', { name: 'Save All Changes' });
    expect(screen.getByText('Grow three times')).toBeInTheDocument();
    expect(save).toBeEnabled();

    await userEvent.click(save);
    answer();
    await waitFor(() => {
      expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    });
    expect(server.to('PUT /intent/i1').at(-1)!.body).toMatchObject({
      goals: [{ name: 'Grow three times' }],
    });
  });

  it('deletes no item while another one is open, which is known by its place', async () => {
    const two = { ...doc, goals: [doc.goals[0], { ...doc.goals[0], id: 'g2', name: 'Shrink' }] };
    mockServer({ ...routes, 'GET /intent/i1': { intent: two } });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    await screen.findByText('Shrink');
    await userEvent.click(screen.getAllByTitle('Edit')[1]);
    for (const button of screen.getAllByTitle('Delete')) expect(button).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    for (const button of screen.getAllByTitle('Delete')) expect(button).toBeEnabled();
  });

  it('shows why a document cannot be opened', async () => {
    mockServer({
      ...routes,
      'GET /intent/i1': reply(404, { error: 'Intent document not found' }),
    });
    renderWithQuery(<IntentEditor />);
    await userEvent.click(await screen.findByRole('button', { name: 'Edit' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Intent document not found');
  });
});
