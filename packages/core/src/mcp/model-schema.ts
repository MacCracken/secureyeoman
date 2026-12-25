/**
 * The input schema of an MCP tool in terms that the model providers accept.
 *
 * The providers get the schemas as they are, and a server may send any JSON
 * Schema. Anthropic refuses a whole request over a tuple as draft 7 writes it,
 * OpenAI over an array without items, others over a keyword or format that they do
 * not know. What is lost here only guides the model: the server that runs the tool
 * checks the arguments. References and `allOf` stay, because without them the model
 * would not see the arguments behind them.
 */

type JsonSchema = Record<string, unknown>;

/** Say something about a value whatever its type is. */
const ANNOTATIONS = ['title', 'description', 'default'];

/** Taken over as they are. */
const KEPT = new Set([
  ...ANNOTATIONS,
  'nullable',
  'required',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  '$ref',
]);

/** Gemini wants a type everywhere, also where any value will do. */
const ANY_VALUE = [
  { type: 'string' },
  { type: 'number' },
  { type: 'boolean' },
  { type: 'object' },
  { type: 'array', items: { type: 'string' } },
];

const isSchema = (value: unknown): value is JsonSchema =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isString = (value: unknown): value is string => typeof value === 'string';

/** Convert a schema within another one. In JSON Schema `true` is one, too. */
function convertPart(value: unknown): JsonSchema {
  const { type, ...rest } = toModelSchema(isSchema(value) ? value : {});
  if (type) return { type, ...rest };
  if (rest.properties) return { type: 'object', ...rest };
  if (rest.items) return { type: 'array', ...rest };
  if (rest.anyOf || rest.allOf || rest.$ref) return rest;
  return { ...rest, anyOf: ANY_VALUE };
}

const convertParts = (parts: JsonSchema): JsonSchema =>
  Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, convertPart(part)]));

/** One schema for all entries of a tuple. */
function entrySchema(entries: unknown[]): JsonSchema {
  const schemas = entries.map(convertPart);
  const kinds = new Set(schemas.map((schema) => JSON.stringify(schema)));
  return kinds.size === 1 ? schemas[0]! : { anyOf: schemas };
}

/** The schema of a single value. An enum may only have strings. */
function constSchema(value: unknown): JsonSchema {
  if (isString(value)) return { type: 'string', enum: [value] };
  if (typeof value === 'number') return { type: 'number', minimum: value, maximum: value };
  if (typeof value === 'boolean') return { type: 'boolean' };
  return value === null ? { type: 'null' } : {};
}

export function toModelSchema(schema: JsonSchema): JsonSchema {
  const { type } = schema;
  if (Array.isArray(type)) {
    const isAnnotation = ([key]: [string, unknown]) => ANNOTATIONS.includes(key);
    const entries = Object.entries(schema);
    const limits = Object.fromEntries(entries.filter((entry) => !isAnnotation(entry)));
    return {
      ...Object.fromEntries(entries.filter(isAnnotation)),
      anyOf: type.map((one) =>
        one === 'null' ? { type: one } : toModelSchema({ ...limits, type: one })
      ),
    };
  }

  const result: JsonSchema = type === undefined ? {} : { type };
  const step = type === 'integer' ? 1 : 0;
  for (const [key, value] of Object.entries(schema)) {
    switch (key) {
      case 'format':
        if (value === 'date-time') result.format = value;
        break;
      case 'const':
        Object.assign(result, constSchema(value), type && { type });
        break;
      case 'enum': {
        if (!Array.isArray(value)) break;
        if (type === 'string' || value.every(isString)) {
          result.type = 'string';
          result.enum = value.filter(isString);
        } else {
          delete result.type;
          result.anyOf = value.map(constSchema);
        }
        break;
      }
      // In draft 4 these two are booleans beside the limit itself.
      case 'exclusiveMinimum':
        if (typeof value === 'number') result.minimum = value + step;
        break;
      case 'exclusiveMaximum':
        if (typeof value === 'number') result.maximum = value - step;
        break;
      case 'properties':
      case '$defs':
      case 'definitions':
        if (isSchema(value)) result[key] = convertParts(value);
        break;
      case 'anyOf':
      case 'oneOf':
        if (Array.isArray(value)) result.anyOf = value.map(convertPart);
        break;
      case 'allOf':
        if (Array.isArray(value)) result.allOf = value.filter(isSchema).map(toModelSchema);
        break;
      case 'prefixItems':
      case 'items':
        if (isSchema(value) || value === true) result.items ??= convertPart(value);
        else if (Array.isArray(value) && value.length > 0) result.items = entrySchema(value);
        break;
      default:
        if (KEPT.has(key)) result[key] = value;
    }
  }
  if (type === 'array') result.items ??= { type: 'string' };
  return result;
}
