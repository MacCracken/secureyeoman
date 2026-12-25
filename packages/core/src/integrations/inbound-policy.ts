/**
 * Who gets an answer. Anybody can write to a bot, and every answer costs money and
 * can start tools, so the operator names the senders in the integration's
 * `allowedSenders`; without the setting messages are stored and not answered.
 */

import type { IntegrationConfig, UnifiedMessage } from '@secureyeoman/shared';

/** These deliver events of a system (pushes, invoices, tickets); nobody there waits for a chat. */
const EVENT_PLATFORMS = new Set([
  'airtable',
  'aws',
  'azure',
  'cli',
  'figma',
  'github',
  'gitlab',
  'googlecalendar',
  'jira',
  'linear',
  'notion',
  'spotify',
  'stripe',
  'todoist',
  'youtube',
  'zapier',
]);

/**
 * Platforms that vouch for the sender. The address of a mail or the sender that a
 * webhook call names is only a claim, so it opens neither tools nor memories.
 */
const VOUCHED_PLATFORMS = new Set([
  'discord',
  'imessage',
  'slack',
  'telegram',
  'twitter',
  'whatsapp',
]);

/** The account answers in public or in the user's own name, so the user looks first. */
const OWN_NAME_PLATFORMS = new Set(['gmail', 'twitter']);

export type AnswerMode = 'auto' | 'draft' | 'suggest';

/** `allowedSenders` as a list, or as the comma-separated text of the dashboard's form. */
function allowedSenders(config: Pick<IntegrationConfig, 'config'>): string[] {
  const value = config.config.allowedSenders;
  const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[,\n]/) : [];
  return list.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean);
}

/** WhatsApp names an account 491701234567@s.whatsapp.net; people write +49 170 1234567. */
function phoneOf(senderId: string): string | null {
  return /^(\d+)(?::\d+)?@s\.whatsapp\.net$/.exec(senderId)?.[1] ?? null;
}

/** Whether the operator named this sender himself. */
export function isListedSender(
  config: Pick<IntegrationConfig, 'config'>,
  sender: Pick<UnifiedMessage, 'senderId'>
): boolean {
  const id = sender.senderId.toLowerCase();
  if (!id) return false;
  const phone = phoneOf(id);
  return allowedSenders(config).some(
    (entry) => entry === id || (phone !== null && entry.replace(/[^\d]/g, '') === phone)
  );
}

export interface SenderStanding {
  /** Gets an answer at all. */
  answered: boolean;
  /** Named by the operator, on a platform that vouches for the sender: may use tools and memories. */
  trusted: boolean;
  /** Let in by `*` and not by name. */
  stranger: boolean;
}

export function senderStanding(
  config: Pick<IntegrationConfig, 'config' | 'platform'>,
  sender: Pick<UnifiedMessage, 'senderId'>
): SenderStanding {
  const listed = isListedSender(config, sender);
  return {
    answered: listed || allowedSenders(config).includes('*'),
    trusted: listed && VOUCHED_PLATFORMS.has(config.platform),
    stranger: !listed,
  };
}

export function isEventPlatform(platform: string): boolean {
  return EVENT_PLATFORMS.has(platform);
}

/** Whether the integration can send at all; an answer that cannot leave would only cost money. */
export function canSend(integration: Pick<IntegrationConfig, 'platform' | 'config'>): boolean {
  const { config } = integration;
  switch (integration.platform) {
    case 'email':
    case 'gmail':
      return Boolean(config.enableSend);
    case 'webhook':
      return Boolean(config.webhookUrl);
    case 'twitter':
      return Boolean(config.apiKey);
    default:
      return true;
  }
}

/** Mail that programs send says so in its headers (RFC 3834), or at least in its address. */
export function isAutomaticMail(header: (name: string) => string, sender: string): boolean {
  const autoSubmitted = header('Auto-Submitted').trim().toLowerCase();
  return (
    (autoSubmitted !== '' && autoSubmitted !== 'no') ||
    /^(bulk|list|junk|auto_reply)$/i.test(header('Precedence').trim()) ||
    header('List-Id') !== '' ||
    header('X-Auto-Response-Suppress') !== '' ||
    /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?)([+@-]|$)/i.test(sender)
  );
}

/** Adapters mark what a program wrote: two bots must not answer each other for ever. */
export function isAutomated(message: Pick<UnifiedMessage, 'metadata'>): boolean {
  return message.metadata.isBot === true || message.metadata.automated === true;
}

/**
 * The mode of an integration in the personality's integration access. An empty list
 * means "every integration"; null means that this personality does not use this one.
 */
export function answerMode(
  personality: {
    integrationAccess?: { id: string; mode: string }[];
    selectedIntegrations?: string[];
  } | null,
  integration: Pick<IntegrationConfig, 'id' | 'platform'>
): AnswerMode | null {
  const access = personality?.integrationAccess ?? [];
  if (access.length > 0) {
    const entry = access.find((a) => a.id === integration.id);
    if (!entry) return null;
    return entry.mode === 'auto' || entry.mode === 'draft' ? entry.mode : 'suggest';
  }
  // The list from before the modes
  const selected = personality?.selectedIntegrations ?? [];
  if (selected.length > 0 && !selected.includes(integration.id)) return null;
  return OWN_NAME_PLATFORMS.has(integration.platform) ? 'draft' : 'auto';
}

/**
 * Counts per key within a window of time. A chat that used up its share stays
 * silent, which also ends an exchange between two bots that nobody recognised.
 */
export class AnswerBudget {
  private static readonly MAX_KEYS = 5_000;
  private readonly spent = new Map<string, number[]>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number
  ) {}

  take(key: string, now = Date.now()): boolean {
    const recent = (this.spent.get(key) ?? []).filter((at) => at > now - this.windowMs);
    const free = recent.length < this.max;
    if (free) recent.push(now);
    // Put last, so that the keys which are quiet for longest leave first
    this.spent.delete(key);
    this.spent.set(key, recent);
    if (this.spent.size > AnswerBudget.MAX_KEYS) {
      const oldest = this.spent.keys().next().value;
      if (oldest !== undefined) this.spent.delete(oldest);
    }
    return free;
  }
}
