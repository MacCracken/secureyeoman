/**
 * TelegramIntegration — Telegram Bot API adapter using grammy.
 *
 * Uses long-polling (not webhooks) for simplicity.
 * Normalizes inbound messages to UnifiedMessage and routes them
 * through the IntegrationManager's onMessage callback.
 */

import { Bot, InputFile } from 'grammy';
import type { IntegrationConfig, UnifiedMessage, Platform } from '@secureyeoman/shared';
import type { Integration, IntegrationDeps } from '../types.js';
import type { SecureLogger } from '../../logging/logger.js';
import { errorToString } from '../../utils/errors.js';
import { senderStanding } from '../inbound-policy.js';

export class TelegramIntegration implements Integration {
  readonly platform: Platform = 'telegram';

  private bot: Bot | null = null;
  private config: IntegrationConfig | null = null;
  private deps: IntegrationDeps | null = null;
  private logger: SecureLogger | null = null;
  private running = false;

  async init(config: IntegrationConfig, deps: IntegrationDeps): Promise<void> {
    this.config = config;
    this.deps = deps;
    this.logger = deps.logger;

    const botToken = config.config.botToken as string | undefined;
    if (!botToken) {
      throw new Error('Telegram integration requires a botToken in config');
    }

    this.bot = new Bot(botToken);

    // ── Commands ────────────────────────────────────────────
    this.bot.command('start', async (ctx) => {
      await ctx.reply(
        `Hello! I'm ${config.displayName}.\n` +
          'I can help you with tasks and questions.\n\n' +
          'Commands:\n' +
          '/help — Show available commands\n' +
          '/status — Check agent status'
      );
    });

    this.bot.command('help', async (ctx) => {
      await ctx.reply(
        'Available commands:\n' +
          '/start — Welcome message\n' +
          '/help — Show this help\n' +
          '/status — Agent status\n\n' +
          "Or just send me a message and I'll respond."
      );
    });

    this.bot.command('status', async (ctx) => {
      await ctx.reply(
        `Agent: ${config.displayName}\n` +
          `Platform: Telegram\n` +
          `Status: Connected\n` +
          `Uptime: Running`
      );
    });

    // ── Inbound text messages ──────────────────────────────
    this.bot.on('message:text', async (ctx) => {
      const msg = ctx.message;
      // Skip command messages (already handled above)
      if (msg.text.startsWith('/')) return;

      const from = msg.from;
      const unified: UnifiedMessage = {
        id: `tg_${msg.message_id}`,
        integrationId: config.id,
        platform: 'telegram',
        direction: 'inbound',
        senderId: String(from.id),
        senderName: [from.first_name, from.last_name].filter(Boolean).join(' '),
        chatId: String(msg.chat.id),
        text: msg.text,
        attachments: [],
        replyToMessageId: msg.reply_to_message
          ? String(msg.reply_to_message.message_id)
          : undefined,
        platformMessageId: String(msg.message_id),
        metadata: {
          chatType: msg.chat.type,
          isBot: from.is_bot,
        },
        timestamp: msg.date * 1000,
      };

      await this.deps!.onMessage(unified);
    });

    // ── Inbound photo messages ──────────────────────────────
    this.bot.on('message:photo', async (ctx) => {
      const msg = ctx.message;
      const from = msg.from;
      const photos = msg.photo;
      // Use the largest photo size
      const photo = photos[photos.length - 1];
      if (!photo) return;

      let text = msg.caption ?? '';

      // If multimodal manager is available, analyze the image
      try {
        const mmManager = this.mediaManagerFor(from.id);
        if (mmManager) {
          const file = await ctx.api.getFile(photo.file_id);
          const fileUrl = `https://api.telegram.org/file/bot${this.config!.config.botToken as string}/${file.file_path}`;
          const response = await fetch(fileUrl, { signal: AbortSignal.timeout(30_000) });
          const buffer = Buffer.from(await response.arrayBuffer());
          const base64 = buffer.toString('base64');

          const result = await mmManager.analyzeImage({
            imageBase64: base64,
            mimeType: 'image/jpeg',
            prompt: msg.caption ?? undefined,
          });
          text = `[Image: ${result.description}]${msg.caption ? `\n${msg.caption}` : ''}`;
        }
      } catch (err) {
        this.logger?.warn(
          {
            error: errorToString(err),
          },
          'Failed to analyze photo'
        );
      }

      const unified: UnifiedMessage = {
        id: `tg_${msg.message_id}`,
        integrationId: config.id,
        platform: 'telegram',
        direction: 'inbound',
        senderId: String(from.id),
        senderName: [from.first_name, from.last_name].filter(Boolean).join(' '),
        chatId: String(msg.chat.id),
        text,
        attachments: [],
        platformMessageId: String(msg.message_id),
        metadata: { chatType: msg.chat.type, isBot: from.is_bot },
        timestamp: msg.date * 1000,
      };
      await this.deps!.onMessage(unified);
    });

    // ── Inbound voice messages ──────────────────────────────
    this.bot.on('message:voice', async (ctx) => {
      const msg = ctx.message;
      const from = msg.from;

      let text = '[Voice message]';

      // If multimodal manager is available, transcribe the audio
      try {
        const mmManager = this.mediaManagerFor(from.id);
        if (mmManager && msg.voice.file_id) {
          const file = await ctx.api.getFile(msg.voice.file_id);
          const fileUrl = `https://api.telegram.org/file/bot${this.config!.config.botToken as string}/${file.file_path}`;
          const response = await fetch(fileUrl, { signal: AbortSignal.timeout(30_000) });
          const buffer = Buffer.from(await response.arrayBuffer());
          const base64 = buffer.toString('base64');

          const result = await mmManager.transcribeAudio({
            audioBase64: base64,
            format: 'ogg',
          });
          text = `[Voice: ${result.text}]`;
        }
      } catch (err) {
        this.logger?.warn(
          {
            error: errorToString(err),
          },
          'Failed to transcribe voice'
        );
      }

      const unified: UnifiedMessage = {
        id: `tg_${msg.message_id}`,
        integrationId: config.id,
        platform: 'telegram',
        direction: 'inbound',
        senderId: String(from.id),
        senderName: [from.first_name, from.last_name].filter(Boolean).join(' '),
        chatId: String(msg.chat.id),
        text,
        attachments: [],
        platformMessageId: String(msg.message_id),
        metadata: { chatType: msg.chat.type, isBot: from.is_bot },
        timestamp: msg.date * 1000,
      };
      await this.deps!.onMessage(unified);
    });

    // ── Callback query handler (inline keyboards) ──────────
    this.bot.on('callback_query:data', async (ctx) => {
      const query = ctx.callbackQuery;
      await ctx.answerCallbackQuery(); // required acknowledgement

      const from = query.from;
      const unified: UnifiedMessage = {
        id: `tg_cbq_${query.id}`,
        integrationId: config.id,
        platform: 'telegram',
        direction: 'inbound',
        senderId: String(from.id),
        senderName: [from.first_name, from.last_name].filter(Boolean).join(' '),
        chatId: String(query.message?.chat.id ?? from.id),
        text: query.data,
        attachments: [],
        platformMessageId: query.id,
        metadata: {
          callbackQueryId: query.id,
          callbackData: query.data,
          messageId: query.message?.message_id,
        },
        timestamp: Date.now(),
      };

      await this.deps!.onMessage(unified);
    });

    // ── Document handler ───────────────────────────────────
    this.bot.on('message:document', async (ctx) => {
      const msg = ctx.message;
      const from = msg.from;
      const doc = msg.document;

      const unified: UnifiedMessage = {
        id: `tg_${msg.message_id}`,
        integrationId: config.id,
        platform: 'telegram',
        direction: 'inbound',
        senderId: String(from.id),
        senderName: [from.first_name, from.last_name].filter(Boolean).join(' '),
        chatId: String(msg.chat.id),
        text: msg.caption ?? '',
        attachments: [
          {
            type: 'file',
            fileName: doc.file_name ?? undefined,
            mimeType: doc.mime_type ?? undefined,
            size: doc.file_size ?? undefined,
          },
        ],
        platformMessageId: String(msg.message_id),
        metadata: {
          chatType: msg.chat.type,
          isBot: from.is_bot,
          fileId: doc.file_id,
        },
        timestamp: msg.date * 1000,
      };

      await this.deps!.onMessage(unified);
    });

    // ── Error handler ──────────────────────────────────────
    this.bot.catch((err) => {
      this.logger?.error(
        {
          error: err.message,
        },
        'Telegram bot error'
      );
    });

    this.logger?.info('Telegram integration initialized');
  }

  async start(): Promise<void> {
    if (!this.bot) throw new Error('Integration not initialized');
    if (this.running) return;

    this.running = true;
    // bot.start() blocks, so we don't await it — it runs until stop() is called
    this.bot
      .start({
        onStart: () => {
          this.logger?.info('Telegram bot polling started');
        },
      })
      .catch((err: unknown) => {
        // A token that was withdrawn, or another program that polls for this bot. Unhandled,
        // it would end the process; the health check sees that the bot no longer runs.
        this.running = false;
        this.logger?.error({ error: errorToString(err) }, 'Telegram bot polling ended');
      });
  }

  async stop(): Promise<void> {
    if (!this.bot || !this.running) return;
    this.running = false;
    void this.bot.stop();
    this.logger?.info('Telegram bot stopped');
  }

  async sendMessage(
    chatId: string,
    text: string,
    metadata?: Record<string, unknown>
  ): Promise<string> {
    if (!this.bot) throw new Error('Integration not initialized');

    // Send TTS audio if provided in metadata
    if (metadata?.audioBase64 && typeof metadata.audioBase64 === 'string') {
      try {
        const buf = Buffer.from(metadata.audioBase64, 'base64');
        await this.bot.api.sendVoice(Number(chatId), new InputFile(buf, 'response.ogg'));
      } catch (err) {
        this.logger?.warn(
          {
            error: errorToString(err),
          },
          'Failed to send TTS voice message'
        );
      }
    }

    // Prepend thinking content if available
    let outText = text;
    if (metadata?.thinkingContent && typeof metadata.thinkingContent === 'string') {
      const thinking = metadata.thinkingContent.slice(0, 1000);
      outText = `<i>🧠 Thinking…</i>\n<blockquote expandable>${thinking}</blockquote>\n\n${text}`;
    }

    const replyMarkup = metadata?.replyMarkup;
    const options = replyMarkup !== undefined ? { reply_markup: replyMarkup as any } : {};
    const { api } = this.bot;
    const sent = await api
      .sendMessage(Number(chatId), outText, {
        parse_mode: metadata?.thinkingContent ? 'HTML' : 'Markdown',
        ...options,
      })
      .catch((err: unknown) => {
        // A single "_" or "*" makes Telegram refuse the markup; the reader still wants the text
        if (!errorToString(err).includes("can't parse entities")) throw err;
        return api.sendMessage(Number(chatId), text, options);
      });
    return String(sent.message_id);
  }

  /** Looking at pictures and listening cost money, so only the senders in the settings get it. */
  private mediaManagerFor(senderId: number): IntegrationDeps['multimodalManager'] {
    if (!this.config || !senderStanding(this.config, { senderId: String(senderId) }).trusted) {
      return null;
    }
    return this.deps?.multimodalManager;
  }

  isHealthy(): boolean {
    return this.running;
  }
}
