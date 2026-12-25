/** A conversation, with a language model that this spec plays itself. */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, expect } from './helpers';

const MODEL = 'e2e-stand-in';
let model: Server;
/** The messages of each request to the model. */
let asked: { role: string; content: string }[][] = [];

/** Speaks the protocol of LM Studio, whose address the core takes from a secret at any time. */
test.beforeAll(async ({ api }) => {
  model = createServer((req, res) => {
    if (req.url?.endsWith('/models')) {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: MODEL }] }));
      return;
    }
    let text = '';
    req.on('data', (chunk) => (text += String(chunk)));
    req.on('end', () => {
      const { messages, stream } = JSON.parse(text) as {
        messages: { role: string; content: string }[];
        stream?: boolean;
      };
      asked.push(messages);
      const question = messages.at(-1)!.content;
      if (question.includes('Fail')) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: 'The stand-in refuses' } }));
        return;
      }
      const answer = `You said: **${question}**`;
      const usage = { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 };
      if (!stream) {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            model: MODEL,
            choices: [
              { index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' },
            ],
            usage,
          })
        );
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      const send = (data: unknown) => res.write(`data: ${JSON.stringify(data)}\n\n`);
      for (const content of answer.match(/.{1,6}/gs) ?? []) {
        send({ model: MODEL, choices: [{ index: 0, delta: { content } }] });
      }
      send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((done) => model.listen(0, '127.0.0.1', done));
  const { port } = model.address() as AddressInfo;
  await api('PUT', '/secrets/LMSTUDIO_BASE_URL', { value: `http://127.0.0.1:${port}/v1` });
  await api('POST', '/model/default', { provider: 'lmstudio', model: MODEL });
});

test.afterAll(async ({ api }) => {
  await api('DELETE', '/model/default');
  await api('DELETE', '/secrets/LMSTUDIO_BASE_URL');
  model.closeAllConnections();
  model.close();
});

test.beforeEach(() => {
  asked = [];
});

test('ask, get an answer, and find the conversation again', async ({ dashboard, api }) => {
  await dashboard.goto('/chat');
  const input = dashboard.getByPlaceholder(/^Message /);
  await input.fill('What is a yeoman?');
  await input.press('Enter');
  // As formatted text, not as the asterisks that were sent
  await expect(dashboard.locator('main strong')).toHaveText('What is a yeoman?');
  await expect(input).toHaveValue('');
  await expect(input).toBeEnabled();
  expect(asked[0].at(-1)).toMatchObject({ role: 'user', content: 'What is a yeoman?' });

  // The second question goes with what was said before
  await input.fill('And a castle?');
  await dashboard.getByRole('button', { name: 'Send message' }).click();
  await expect(dashboard.locator('main strong').last()).toHaveText('And a castle?');
  expect(asked.at(-1)!.map((m) => m.content)).toEqual(
    expect.arrayContaining([
      'What is a yeoman?',
      'You said: **What is a yeoman?**',
      'And a castle?',
    ])
  );

  await dashboard.reload();
  await expect(dashboard.locator('main strong')).toHaveText(['What is a yeoman?', 'And a castle?']);

  // Its place in the list, a new name, and its end
  const { conversations } = await api<{ conversations: { id: string }[] }>(
    'GET',
    '/conversations?limit=1'
  );
  const id = conversations[0].id;
  await dashboard.getByTestId('sidebar-toggle').click();
  const item = dashboard.getByTestId(`conversation-item-${id}`);
  await item.hover();
  await dashboard.getByTestId(`rename-btn-${id}`).click();
  await dashboard.getByRole('textbox', { name: 'Name of the conversation' }).fill('E2E castles');
  await dashboard.keyboard.press('Enter');
  await expect(item).toContainText('E2E castles');
  await item.hover();
  await dashboard.getByTestId(`delete-btn-${id}`).click();
  await expect(item).toHaveCount(0);
});

test('says why there is no answer', async ({ dashboard }) => {
  await dashboard.goto('/chat');
  await dashboard.getByTestId('sidebar-toggle').click();
  await dashboard.getByTestId('new-chat-btn').click();
  const input = dashboard.getByPlaceholder(/^Message /);
  await input.fill('Fail, please');
  await input.press('Enter');
  await expect(
    dashboard
      .locator('main')
      .getByText(/The stand-in refuses|500/)
      .first()
  ).toBeVisible();
  await expect(input).toBeEnabled();
});
