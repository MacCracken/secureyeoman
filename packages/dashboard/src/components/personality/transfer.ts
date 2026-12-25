import type { Personality, PersonalityCreate } from '../../types';

/**
 * What an exported file holds: the fields a create takes, without the voice
 * profile, which is a record of this server.
 */
const EXPORTED_FIELDS = [
  'name',
  'description',
  'systemPrompt',
  'traits',
  'sex',
  'voice',
  'preferredLanguage',
  'defaultModel',
  'modelFallbacks',
  'includeArchetypes',
  'injectDateTime',
  'empathyResonance',
  'avatarUrl',
  'body',
  'brainConfig',
] as const satisfies readonly (keyof Personality)[];

/** Save a personality as a JSON file that `readPersonalityFile` can read. */
export function downloadPersonality(personality: Personality): void {
  const data = Object.fromEntries(EXPORTED_FIELDS.map((field) => [field, personality[field]]));
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  );
  const a = document.createElement('a');
  a.href = url;
  a.download = `${personality.name}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

/** Read an exported personality; the server validates its fields on create. */
export async function readPersonalityFile(file: File): Promise<PersonalityCreate> {
  let data: unknown;
  try {
    data = JSON.parse(await file.text());
  } catch {
    throw new Error(`${file.name} is not a personality export: it is not a JSON file`);
  }
  if (typeof (data as { name?: unknown } | null)?.name !== 'string') {
    throw new Error(`${file.name} is not a personality export: it has no name`);
  }
  return data as PersonalityCreate;
}
