/** What a platform needs besides the chat to deliver a text as the answer to a message. */

import type { UnifiedMessage } from '@secureyeoman/shared';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function replyMetadata(
  message: Pick<UnifiedMessage, 'platform' | 'senderId' | 'metadata'>
): Record<string, unknown> {
  const { metadata } = message;
  switch (message.platform) {
    case 'slack':
      return text(metadata.threadTs) ? { threadTs: metadata.threadTs } : {};
    // The chat of a mail is its thread; it has to go to a person
    case 'email':
    case 'gmail': {
      const messageId = text(metadata.messageId) ?? text(metadata.messageIdHeader);
      const subject = text(metadata.subject);
      return {
        to: message.senderId,
        ...(subject && { subject: /^re:/i.test(subject) ? subject : `Re: ${subject}` }),
        ...(messageId && {
          inReplyTo: messageId,
          references: [text(metadata.references), messageId].filter(Boolean).join(' '),
        }),
        ...(text(metadata.threadId) && { threadId: metadata.threadId }),
      };
    }
    default:
      return {};
  }
}
