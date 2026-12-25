import { describe, expect, it } from 'vitest';
import { toModelSchema } from './model-schema.js';

describe('toModelSchema', () => {
  it('keeps what every provider knows', () => {
    const schema = {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Query', minLength: 1, pattern: '^a' },
        order: { type: 'string', enum: ['asc', 'desc'], default: 'asc' },
        at: { type: 'string', format: 'date-time' },
        ids: { type: 'array', items: { type: 'integer', minimum: 1 }, maxItems: 5 },
      },
      required: ['q'],
    };
    expect(toModelSchema(schema)).toEqual(schema);
  });

  it.each([
    [{ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object' }, { type: 'object' }],
    [
      { type: 'object', propertyNames: { type: 'string' }, additionalProperties: {} },
      { type: 'object' },
    ],
    [{ type: 'string', format: 'uri' }, { type: 'string' }],
    [
      { type: 'integer', exclusiveMinimum: 0, exclusiveMaximum: 9 },
      { type: 'integer', minimum: 1, maximum: 8 },
    ],
    [
      { type: 'number', exclusiveMinimum: 0 },
      { type: 'number', minimum: 0 },
    ],
    [
      { type: 'number', minimum: 3, exclusiveMinimum: true },
      { type: 'number', minimum: 3 },
    ],
    [
      { type: 'string', const: 'a' },
      { type: 'string', enum: ['a'] },
    ],
    [
      { type: 'number', const: 16 },
      { type: 'number', minimum: 16, maximum: 16 },
    ],
    [
      { type: ['number', 'null'], description: 'd' },
      { anyOf: [{ type: 'number' }, { type: 'null' }], description: 'd' },
    ],
    [
      { type: ['array', 'null'], items: { type: 'string' }, default: null },
      { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }], default: null },
    ],
    [
      { type: ['string', 'null'], enum: ['a', null] },
      { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'null' }] },
    ],
    [
      { type: 'integer', enum: [8, 16], description: 'Bits' },
      {
        description: 'Bits',
        anyOf: [
          { type: 'number', minimum: 8, maximum: 8 },
          { type: 'number', minimum: 16, maximum: 16 },
        ],
      },
    ],
    [
      { oneOf: [{ const: 'a' }, { type: 'number' }] },
      { anyOf: [{ type: 'string', enum: ['a'] }, { type: 'number' }] },
    ],
    [
      { type: 'array', uniqueItems: true, examples: [[1]] },
      { type: 'array', items: { type: 'string' } },
    ],
    [
      { type: 'array', items: [{ type: 'number' }, { type: 'number' }], additionalItems: false },
      { type: 'array', items: { type: 'number' } },
    ],
    [
      { type: 'array', prefixItems: [{ type: 'number' }, { type: 'string' }], items: false },
      { type: 'array', items: { anyOf: [{ type: 'number' }, { type: 'string' }] } },
    ],
  ])('says %j in other words', (schema, expected) => {
    expect(toModelSchema(schema)).toEqual(expected);
  });

  it('does not take the name of an argument for a keyword', () => {
    const properties = { format: { type: 'string' }, const: { type: 'number' } };
    expect(toModelSchema({ type: 'object', properties })).toEqual({ type: 'object', properties });
  });

  it.each([{}, true, { description: 'Any JSON value' }])(
    'gives a type to an argument that takes anything (%j)',
    (value) => {
      const { properties } = toModelSchema({ type: 'object', properties: { value } }) as {
        properties: { value: { anyOf: { type: string }[] } };
      };
      expect(properties.value.anyOf.map(({ type }) => type)).toEqual([
        'string',
        'number',
        'boolean',
        'object',
        'array',
      ]);
    }
  );

  it('leaves references as they are', () => {
    const schema = {
      type: 'object',
      properties: {
        point: { $ref: '#/$defs/Point' },
        named: { allOf: [{ $ref: '#/$defs/Point' }], description: 'Named point' },
      },
      $defs: { Point: { type: 'object', properties: { x: { type: 'number' } } } },
    };
    expect(toModelSchema(schema)).toEqual(schema);
  });
});
