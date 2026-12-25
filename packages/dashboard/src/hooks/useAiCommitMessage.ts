import { useState, useCallback } from 'react';
import { sendChatMessage } from '../api/client';
import { runCommand } from '../components/editor/shared';

const MAX_DIFF_CHARS = 5000;

const PROMPT_PREFIX = `Analyze this git diff and generate a concise conventional commit message (type(scope): description). Only return the commit message, nothing else.

Diff stats:
`;

export function useAiCommitMessage(cwd: string, personalityId?: string | null) {
  const [message, setMessage] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState('');

  const generate = useCallback(async () => {
    setIsGenerating(true);
    setError('');
    try {
      const stat = await runCommand('git diff --cached --stat', cwd);
      const diff = (await runCommand('git diff --cached', cwd)).substring(0, MAX_DIFF_CHARS);

      if (!stat.trim() && !diff.trim()) {
        throw new Error('There are no staged changes to describe');
      }

      const prompt = `${PROMPT_PREFIX}${stat}\n\nDiff:\n${diff}`;

      const response = await sendChatMessage({
        message: prompt,
        personalityId: personalityId ?? undefined,
      });

      const generated = (response.content || '').trim();
      // Strip any surrounding quotes or markdown code fences
      const cleaned = generated
        .replace(/^```[\w]*\n?/, '')
        .replace(/\n?```$/, '')
        .replace(/^["']|["']$/g, '')
        .trim();

      if (!cleaned) throw new Error('The model gave no message');
      setMessage(cleaned);
    } catch (err) {
      // The message keeps what was typed
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsGenerating(false);
    }
  }, [cwd, personalityId]);

  const typeMessage = useCallback((text: string) => {
    setMessage(text);
    setError('');
  }, []);

  return { generate, message, setMessage: typeMessage, isGenerating, error };
}
