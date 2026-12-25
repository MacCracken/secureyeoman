/**
 * MessageRouter — stores the messages of the platforms and lets the assistant answer.
 *
 * Flow: Platform → Integration.onMessage → MessageRouter → TaskExecutor (type `query`,
 * which is the dashboard's chat) → Integration.sendMessage, or a draft for the user.
 */

import type { IntegrationConfig, UnifiedMessage } from '@secureyeoman/shared';
import { TaskType } from '@secureyeoman/shared';
import type { TaskExecutor } from '../task/executor.js';
import type { IntegrationManager } from './manager.js';
import type { IntegrationStorage } from './storage.js';
import type { SecureLogger } from '../logging/logger.js';
import type { NotificationManager } from '../notifications/notification-manager.js';
import type { OutboundWebhookDispatcher } from './outbound-webhook-dispatcher.js';
import type { RoutingRulesManager } from './routing-rules-manager.js';
import {
  AnswerBudget,
  answerMode,
  canSend,
  isAutomated,
  isEventPlatform,
  isListedSender,
  senderStanding,
  type SenderStanding,
} from './inbound-policy.js';
import { replyMetadata } from './reply-metadata.js';
import type { WebhookDeliveryStorage } from './webhook-delivery-storage.js';
import { errorToString } from '../utils/errors.js';

/** What the router reads of a personality. */
export interface AnsweringPersonality {
  id: string;
  voice?: string | null;
  selectedIntegrations?: string[];
  integrationAccess?: { id: string; mode: string }[];
}

export interface MessageRouterDeps {
  logger: SecureLogger;
  taskExecutor: Pick<TaskExecutor, 'submit'>;
  integrationManager: IntegrationManager;
  integrationStorage: IntegrationStorage;
  /**
   * Marks a message as taken in. Slack delivers a mention twice, and several gateways
   * on one database are all connected to the platform: only one of them may answer.
   */
  deliveries: Pick<WebhookDeliveryStorage, 'claim' | 'release'>;
  /** Whether the input validation refuses a text; such messages stay out of the conversation. */
  isBlockedText?: (text: string) => boolean;
  notificationManager?: Pick<NotificationManager, 'notify'> | null;
  multimodalManager?: {
    synthesizeSpeech: (req: {
      text: string;
      voice?: string;
      model?: string;
      responseFormat?: string;
    }) => Promise<{ audioBase64: string; format: string }>;
  } | null;
  /** The personality with this id, or the active one without an id. */
  getPersonality?: (id?: string) => Promise<AnsweringPersonality | null>;
  /** Optional outbound webhook dispatcher — fires message.inbound events */
  outboundWebhookDispatcher?: OutboundWebhookDispatcher | null;
}

/** Where a stored answer comes from (`metadata.source`), and who may see it again. */
const ANSWER_SOURCE = 'assistant';
const DASHBOARD_SOURCE = 'group_chat_dashboard';

const MINUTE = 60_000;
/** Answers in one chat: enough for a person, and the end of an exchange between two bots. */
const ANSWERS_PER_CHAT = { max: 20, windowMs: 10 * MINUTE };
/** Answers of one integration to senders whom only `*` lets in: they spend the operator's money. */
const ANSWERS_TO_STRANGERS = { max: 100, windowMs: 60 * MINUTE };
/** Messages of one chat that wait while the assistant answers an earlier one. */
const MAX_WAITING = 5;

const HISTORY_MESSAGES = 20;
/** The task's input has a limit of its own (inputValidation.maxInputLength, 100,000 by default). */
const HISTORY_CHARACTERS = 30_000;
const TWEET_LENGTH = 280;

/** How long an answer waits for the platform's rate limit. */
const SEND_WAIT_MS = 60_000;
const SPEAKING_PLATFORMS = new Set(['telegram', 'discord']);
const OPENAI_VOICES = ['alloy', 'echo', 'fable', 'onyx', 'nova', 'shimmer'];

interface HistoryEntry {
  role: 'user' | 'assistant';
  content: string;
}

export class MessageRouter {
  private readonly deps: MessageRouterDeps;
  private routingRulesManager: RoutingRulesManager | null = null;

  private readonly chatBudget = new AnswerBudget(ANSWERS_PER_CHAT.max, ANSWERS_PER_CHAT.windowMs);
  private readonly strangerBudget = new AnswerBudget(
    ANSWERS_TO_STRANGERS.max,
    ANSWERS_TO_STRANGERS.windowMs
  );
  /** The chats with an answer in work: one after the other, so that each knows the one before. */
  private readonly chats = new Map<string, { last: Promise<void>; waiting: number }>();

  constructor(deps: MessageRouterDeps) {
    this.deps = { ...deps };
  }

  /** Inject routing rules manager after construction (avoids init-order issues). */
  setRoutingRulesManager(manager: RoutingRulesManager): void {
    this.routingRulesManager = manager;
  }

  /** Inject the personalities after construction (avoids init-order issues). */
  setPersonalities(getPersonality: MessageRouterDeps['getPersonality']): void {
    this.deps.getPersonality = getPersonality;
  }

  /** Inject the multimodal manager after construction (avoids init-order issues). */
  setMultimodalManager(multimodalManager: MessageRouterDeps['multimodalManager']): void {
    this.deps.multimodalManager = multimodalManager;
  }

  /** Inject outbound webhook dispatcher after construction (avoids init-order issues). */
  setOutboundWebhookDispatcher(dispatcher: OutboundWebhookDispatcher | null): void {
    this.deps.outboundWebhookDispatcher = dispatcher;
  }

  /**
   * Handle an inbound message from any platform.
   * This is the callback given to IntegrationDeps.onMessage. It returns when the message
   * is stored: adapters poll one message after the other and must not wait for the model.
   */
  async handleInbound(message: UnifiedMessage): Promise<void> {
    const { logger, deliveries } = this.deps;
    const delivery = `${chatKey(message)}:${message.id}`;
    if (!(await deliveries.claim(delivery))) return;

    logger.info(
      `Inbound message from ${message.platform}:${message.chatId} by ${message.senderName}`
    );

    // Fire outbound webhook event (non-blocking)
    this.deps.outboundWebhookDispatcher?.dispatch('message.inbound', {
      integrationId: message.integrationId,
      platform: message.platform,
      senderId: message.senderId,
      senderName: message.senderName,
      chatId: message.chatId,
      text: message.text,
      timestamp: message.timestamp,
    });

    // Store the inbound message
    const stored = await this.store(message).catch(async (err: unknown) => {
      await deliveries.release(delivery).catch(() => {
        // The platform's next attempt is lost then; the first error says why
      });
      throw err;
    });

    // Skip empty messages
    if (!message.text.trim()) {
      logger.debug('Skipping empty inbound message');
      return;
    }

    // A rule that replies and the assistant's answer together count once
    let granted: boolean | undefined;
    const mayReply = () =>
      (granted ??= !isAutomated(message) && this.chatBudget.take(chatKey(message)));

    // The rules do not wait for earlier answers; one of them can name the personality
    const ruled = this.routingRulesManager
      ? this.routingRulesManager.processMessage(message, mayReply)
      : Promise.resolve(undefined);
    ruled.catch((err: unknown) => {
      logger.error(`Routing rules failed: ${errorToString(err)}`);
    });

    this.enqueue(message, async () => {
      await this.answer(message, stored.id, ruled, mayReply);
    });
  }

  /** Resolves when no answer is in work. */
  async settled(): Promise<void> {
    while (this.chats.size > 0) {
      await Promise.all([...this.chats.values()].map((chat) => chat.last));
    }
  }

  private store(message: UnifiedMessage): Promise<UnifiedMessage> {
    return this.deps.integrationStorage.storeMessage({
      integrationId: message.integrationId,
      platform: message.platform,
      direction: 'inbound',
      senderId: message.senderId,
      senderName: message.senderName,
      chatId: message.chatId,
      text: message.text,
      attachments: message.attachments,
      replyToMessageId: message.replyToMessageId,
      platformMessageId: message.platformMessageId,
      metadata: message.metadata,
      timestamp: message.timestamp,
    });
  }

  private enqueue(message: UnifiedMessage, work: () => Promise<void>): void {
    const { logger } = this.deps;
    const key = chatKey(message);
    const chat = this.chats.get(key) ?? { last: Promise.resolve(), waiting: 0 };
    if (chat.waiting >= MAX_WAITING) {
      logger.warn(`Not answered: too many messages wait in ${message.platform}:${message.chatId}`);
      return;
    }
    chat.waiting++;
    chat.last = chat.last
      .then(work)
      .catch((err: unknown) => {
        logger.error(`Failed to process inbound message: ${errorToString(err)}`);
      })
      .finally(() => {
        if (--chat.waiting === 0) this.chats.delete(key);
      });
    this.chats.set(key, chat);
  }

  private async answer(
    message: UnifiedMessage,
    storedId: string,
    ruled: Promise<string | undefined>,
    mayReply: () => boolean
  ): Promise<void> {
    const { logger, integrationManager, taskExecutor } = this.deps;
    const from = `${message.platform} sender ${message.senderId} in chat ${message.chatId}`;

    const namedByRule = await ruled;
    if (isEventPlatform(message.platform) || isAutomated(message)) return;

    // Read now: a change of the settings holds without a restart of the integration
    const integration = await integrationManager.getIntegration(message.integrationId);
    if (!integration) return;

    const standing = senderStanding(integration, message);
    if (!standing.answered) {
      logger.info(
        `Not answered: ${from} is not among the allowedSenders of integration ` +
          `"${integration.displayName}"`
      );
      return;
    }
    if (!canSend(integration)) {
      logger.info(`Not answered: integration "${integration.displayName}" is not set up to send`);
      return;
    }

    const own = integration.config.personalityId;
    const named = namedByRule ?? (typeof own === 'string' && own ? own : undefined);
    const personality = (await this.deps.getPersonality?.(named)) ?? null;
    if (named && !personality) {
      // Another personality could be allowed more than the one that was meant
      logger.warn(`Not answered: personality ${named}, named for ${from}, does not exist`);
      return;
    }
    const mode = answerMode(personality, integration);
    if (!mode) {
      logger.info(
        `Inbound message from integration ${message.integrationId} (${message.platform}) ` +
          `blocked — not in the personality's integration access`
      );
      return;
    }

    if ((standing.stranger && !this.strangerBudget.take(message.integrationId)) || !mayReply()) {
      logger.warn(`Not answered: too many answers to ${from} lately`);
      return;
    }

    let text: string;
    try {
      const task = await taskExecutor.submit(
        {
          type: TaskType.QUERY,
          name: `${message.platform} message from ${message.senderName}`.slice(0, 200),
          description: message.text.slice(0, 4096),
          input: {
            message: questionOf(message),
            history: await this.history(message, storedId, integration, standing),
            personalityId: personality?.id,
            source: 'integration_chat',
            trusted: standing.trusted,
          },
        },
        // The role allows the chat; what a stranger's chat can reach is limited by `trusted`
        { userId: `${message.platform}:${message.senderId}`, role: 'operator' }
      );
      const content = (task.output as { content?: unknown } | undefined)?.content;
      if (task.status !== 'completed' || typeof content !== 'string') {
        throw new Error(task.result?.error?.message ?? `Task ${task.id} is ${task.status}`);
      }
      text = content.trim();
    } catch (err) {
      logger.error(`Failed to process inbound message: ${errorToString(err)}`);
      // Without the reason, which can tell a stranger about the inside of the server
      if (mode === 'auto') {
        await this.send(
          message,
          `Sorry, I encountered an error processing your message. Please try again.`,
          { ...replyMetadata(message), automated: true }
        );
      }
      return;
    }
    if (!text) return;
    if (message.platform === 'twitter' && text.length > TWEET_LENGTH) {
      text = `${text.slice(0, TWEET_LENGTH - 1).trimEnd()}…`;
    }

    const metadata = {
      ...replyMetadata(message),
      // Tells the receiving side, where the platform passes it on, that no person wrote this
      automated: true,
      source: ANSWER_SOURCE,
      answerTo: message.senderId,
    };
    if (mode === 'auto') {
      const sound = await this.speak(message, text, personality);
      await this.send(message, text, { ...metadata, ...sound }, personality?.id);
    } else {
      await this.draft(message, text, metadata, mode, personality?.id);
    }
  }

  private async send(
    message: UnifiedMessage,
    text: string,
    metadata: Record<string, unknown>,
    personalityId?: string
  ): Promise<void> {
    await this.deps.integrationManager.sendMessage(
      message.integrationId,
      message.chatId,
      text,
      metadata,
      { waitMs: SEND_WAIT_MS, personalityId }
    );
  }

  /** The personality may not send by itself: the user finds the text in the group chat view. */
  private async draft(
    message: UnifiedMessage,
    text: string,
    metadata: Record<string, unknown>,
    mode: 'draft' | 'suggest',
    personalityId?: string
  ): Promise<void> {
    const draft = await this.deps.integrationStorage.createDraft({
      integrationId: message.integrationId,
      chatId: message.chatId,
      mode,
      question: message.text,
      senderName: message.senderName,
      text,
      metadata,
      personalityId,
    });
    await this.deps.notificationManager?.notify({
      type: 'integration_draft',
      title: `An answer to ${message.senderName} waits for you`,
      body: text.slice(0, 200),
      source: 'integrations',
      metadata: {
        draftId: draft.id,
        integrationId: message.integrationId,
        chatId: message.chatId,
      },
    });
  }

  /**
   * The conversation in this chat so far. A trusted sender's turn can use tools, so it
   * only sees what other listed people, the dashboard and the assistant wrote to them;
   * anybody else only sees their own exchange with the assistant.
   */
  private async history(
    message: UnifiedMessage,
    storedId: string,
    integration: IntegrationConfig,
    standing: SenderStanding
  ): Promise<HistoryEntry[]> {
    const mine = (senderId: unknown): boolean =>
      senderId === message.senderId ||
      (standing.trusted &&
        typeof senderId === 'string' &&
        isListedSender(integration, { senderId }));

    const earlier = await this.deps.integrationStorage.listChatMessages(
      message.integrationId,
      message.chatId,
      { limit: HISTORY_MESSAGES * 2, beforeId: storedId }
    );

    const entries: HistoryEntry[] = [];
    let characters = 0;
    for (const m of earlier) {
      if (!sameThread(message, m) || !m.text.trim()) continue;
      const inbound = m.direction === 'inbound';
      if (inbound) {
        if (isAutomated(m) || !mine(m.senderId)) continue;
      } else if (m.metadata.source === DASHBOARD_SOURCE) {
        if (!standing.trusted) continue;
      } else if (m.metadata.source !== ANSWER_SOURCE || !mine(m.metadata.answerTo)) {
        continue;
      }
      const content =
        inbound && m.senderId !== message.senderId
          ? `${m.senderName}: ${questionOf(m)}`
          : questionOf(m);
      if (this.deps.isBlockedText?.(content)) continue;
      characters += content.length;
      if (characters > HISTORY_CHARACTERS || entries.length === HISTORY_MESSAGES) break;
      entries.push({ role: inbound ? 'user' : 'assistant', content });
    }

    // Models expect turns that alternate and that the person begins
    const turns: HistoryEntry[] = [];
    for (const entry of entries.reverse()) {
      const last = turns.at(-1);
      if (last?.role === entry.role) last.content += `\n\n${entry.content}`;
      else if (last || entry.role === 'user') turns.push(entry);
    }
    return turns;
  }

  /** The answer as sound, for the platforms that play it. */
  private async speak(
    message: UnifiedMessage,
    text: string,
    personality: AnsweringPersonality | null
  ): Promise<{ audioBase64?: string; audioFormat?: string }> {
    const { multimodalManager, logger } = this.deps;
    if (!multimodalManager || !SPEAKING_PLATFORMS.has(message.platform)) return {};
    try {
      const voice = personality?.voice;
      const speech = await multimodalManager.synthesizeSpeech({
        text,
        voice: voice && OPENAI_VOICES.includes(voice) ? voice : undefined,
      });
      return { audioBase64: speech.audioBase64, audioFormat: speech.format };
    } catch (err) {
      logger.warn(`TTS synthesis failed: ${errorToString(err)}`);
      return {};
    }
  }
}

function chatKey(message: Pick<UnifiedMessage, 'integrationId' | 'chatId'>): string {
  return `${message.integrationId}:${message.chatId}`;
}

/** The text for the model; a mail often says in its subject what it is about. */
function questionOf(message: UnifiedMessage): string {
  const subject = message.direction === 'inbound' ? message.metadata.subject : undefined;
  return typeof subject === 'string' && subject
    ? `Subject: ${subject}\n\n${message.text}`
    : message.text;
}

/** Slack keeps the threads of a channel under one chat id; the first message has no thread yet. */
function sameThread(message: UnifiedMessage, other: UnifiedMessage): boolean {
  const thread = message.metadata.threadTs;
  if (!thread) return !other.metadata.threadTs;
  return other.metadata.threadTs === thread || other.platformMessageId === thread;
}
