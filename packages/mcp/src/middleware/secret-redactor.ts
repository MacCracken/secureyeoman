/**
 * Secret Redactor Middleware — strips tokens/keys/passwords from tool outputs.
 *
 * Tools return source files, pages and binary data that the caller may write
 * back, so a pattern has to match what a credential looks like, not a word that
 * is often near one.
 */

export interface SecretRedactorMiddleware {
  redact(value: unknown): unknown;
}

const REDACTED = '[REDACTED]';

/** Not in the middle of a longer word, nor of base64url data. */
const START = '(?<![A-Za-z0-9_-])';
/** Runs that mix letters and digits as random text does, and names rarely do. */
const RANDOM_LOOKING = '(?=[A-Za-z0-9]*\\d[A-Za-z]+\\d)';

const SECRET_PATTERNS: RegExp[] = [
  // JWT tokens
  'eyJ[\\w-]+\\.eyJ[\\w-]+\\.[\\w-]+',
  // Formats whose prefix the issuer reserves
  'sk-(?:ant|proj|svcacct|admin|or)-(?=[\\w-]*\\d)[\\w-]{20,}',
  '[sr]k_(?:live|test)_[A-Za-z0-9]{10,}',
  'whsec_[A-Za-z0-9+/=]{20,}',
  'gh[pousr]_[A-Za-z0-9]{30,}',
  'github_pat_\\w{30,}',
  'glpat-[\\w-]{20,}',
  'xox[abeoprs]-[\\w-]{10,}',
  'xapp-[\\w-]{10,}',
  'AIza[\\w-]{35}',
  'ya29\\.[\\w-]{20,}',
  'GOCSPX-[\\w-]{20,}',
  '(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Za-z])',
  'npm_[A-Za-z0-9]{36}',
  'hf_[A-Za-z0-9]{30,}',
  '(?:gsk_|xai-)[A-Za-z0-9]{40,}',
  'SG\\.[\\w-]{16,}\\.[\\w-]{16,}',
  '\\d{8,10}:AA[\\w-]{33}', // Telegram bot
  'sck_[\\w-]{30,}', // SecureYeoman service key
].map((format) => new RegExp(START + format, 'g'));

const GENERIC_KEY = new RegExp(
  `${START}(?:sk|pk|api|key|token|secret|password|auth)[-_]${RANDOM_LOOKING}[A-Za-z0-9]{20,}`,
  'gi'
);
const BEARER = /(?<![\w-])(Bearer\s+)(?=[\w.~+/-]*\d)[\w.~+/-]{16,}=*/gi;
const BASIC = /(?<![\w-])(Basic\s+)([A-Za-z0-9+/]{8,}={0,2})(?![\w+/=-])/gi;
/** The password in `scheme://user:password@host`. */
const URL_PASSWORD =
  /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/?#@"'`<>]*:)(?=[^\s/@"'`<>]*\d)([^\s/@"'`<>${}]{6,})(?=@)/gi;
/** PEM and PGP private keys, also with "\n" written out, also cut off before the end. */
const PRIVATE_KEY =
  /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----(?:((?:(?!-----)[\s\S])*)-----END \1-----|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{40,})+(?:(?:\s|\\[nr])+[A-Za-z0-9+/=]+(?=\s*$))?)/g;

/** Keys whose value is a credential whatever it looks like. Compared by {@link normalizeKey}. */
const CREDENTIAL_KEYS = [
  'password',
  'passwd',
  'passphrase',
  'apikey',
  'xapikey',
  'accesstoken',
  'refreshtoken',
  'authtoken',
  'privatekey',
  'secretkey',
  'secretaccesskey',
  'clientsecret',
  'tokensecret',
];
/** Keys that also have harmless uses, such as a word in a parsed text. */
const AMBIGUOUS_KEYS = ['secret', 'token', 'authorization', 'credential', 'credentials'];
const SENSITIVE_KEYS = new Set([...CREDENTIAL_KEYS, ...AMBIGUOUS_KEYS]);

/** A `"key": "string"` pair of JSON text; the backslashes are those of JSON inside JSON. */
const JSON_STRING_PAIR = /(\\{0,3})"([A-Za-z][\w-]{4,20})\1"(\s*:\s*)\1"((?:[^"\\]|\\.)*?)\1"/g;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '');
}

export function createSecretRedactor(): SecretRedactorMiddleware {
  return {
    redact(value: unknown): unknown {
      return redactValue(value);
    },
  };
}

function redactValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (Array.isArray(value)) {
    return value.map(redactValue);
  }
  if (value && typeof value === 'object') {
    const type = (value as { type?: unknown }).type;
    const result: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Base64 of MCP image, audio and resource content
      const isBinary = k === 'blob' || (k === 'data' && (type === 'image' || type === 'audio'));
      if (isBinary && typeof v === 'string') {
        result[k] = v;
      } else if (SENSITIVE_KEYS.has(normalizeKey(k))) {
        result[k] = REDACTED;
      } else {
        result[k] = redactValue(v);
      }
    }
    return result;
  }
  return value;
}

function redactString(str: string): string {
  let result = str.replace(PRIVATE_KEY, (match: string, _type: string, body?: string) =>
    body === undefined || isKeyMaterial(body) ? REDACTED : match
  );
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, REDACTED);
  }
  return result
    .replace(GENERIC_KEY, REDACTED)
    .replace(BEARER, `$1${REDACTED}`)
    .replace(BASIC, (match: string, scheme: string, encoded: string) =>
      /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(Buffer.from(encoded, 'base64').toString('latin1'))
        ? scheme + REDACTED
        : match
    )
    .replace(URL_PASSWORD, `$1${REDACTED}`)
    .replace(
      JSON_STRING_PAIR,
      (match: string, esc: string, key: string, colon: string, value: string) =>
        isJsonCredential(key, value)
          ? `${esc}"${key}${esc}"${colon}${esc}"${REDACTED}${esc}"`
          : match
    );
}

/** Tell a key from code that only mentions the two marker lines, and from "..." in a manual. */
function isKeyMaterial(body: string): boolean {
  return (
    /[A-Za-z0-9+/]{40}/.test(body) || (/[A-Za-z0-9+/]{10}/.test(body) && !/["'`()]/.test(body))
  );
}

function isJsonCredential(key: string, value: string): boolean {
  const name = normalizeKey(key);
  if (!SENSITIVE_KEYS.has(name)) return false;
  if (AMBIGUOUS_KEYS.includes(name)) {
    return /^[^\s$<{[]{12,}$/.test(value) && /\d/.test(value) && /[a-z]/i.test(value);
  }
  return !(
    // A label, a placeholder or a reference: "Your password", "Passwort", "<key>",
    // "sk-...", "${API_KEY}", "OPENAI_API_KEY", or a type in a schema
    value.length < 4 ||
    value.includes('...') ||
    /^your[-_]/i.test(value) ||
    /\s/.test(value) ||
    /^[$<{[%*]/.test(value) ||
    /^\p{Lu}\p{Ll}*[.:?!…]?$/u.test(value) ||
    /^[A-Z]+(_[A-Z0-9]+)+$/.test(value) ||
    /^(string|text|hidden|boolean|number|null|true|false|required|optional|secret)$/i.test(value) ||
    normalizeKey(value) === name
  );
}
