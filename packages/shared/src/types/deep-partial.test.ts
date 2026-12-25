import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import * as types from './index.js';
import { deepPartial, partialWithoutDefaults } from './deep-partial.js';

const Section = z
  .object({ on: z.boolean().default(true), size: z.number().int().positive().default(5) })
  .prefault({});

const Doc = z.object({
  name: z.string().min(1),
  mode: z.enum(['a', 'b']).default('a'),
  note: z.string().nullable().default(null),
  section: Section,
  items: z
    .array(z.object({ id: z.string(), tags: z.array(z.string()).default([]) }))
    .max(2)
    .default([]),
});

describe('partialWithoutDefaults', () => {
  const Update = partialWithoutDefaults(Doc);

  it('leaves absent keys absent', () => {
    expect(Update.parse({})).toEqual({});
    expect(Update.parse({ name: 'x' })).toEqual({ name: 'x' });
  });

  it('validates a present key and fills in its nested defaults', () => {
    expect(Update.parse({ section: { size: 9 } })).toEqual({ section: { on: true, size: 9 } });
    expect(Update.parse({ items: [{ id: '1' }] })).toEqual({ items: [{ id: '1', tags: [] }] });
    expect(Update.safeParse({ name: '' }).success).toBe(false);
    expect(Update.safeParse({ items: [{}] }).success).toBe(false);
  });

  it('keeps null and an explicit undefined', () => {
    expect(Update.parse({ note: null })).toEqual({ note: null });
    expect(Update.parse({ mode: undefined })).toEqual({ mode: undefined });
  });

  it('keeps the unknown-key policy', () => {
    const shape = { a: z.string().default('x') };
    expect(partialWithoutDefaults(z.object(shape)).parse({ z: 1 })).toEqual({});
    expect(partialWithoutDefaults(z.looseObject(shape)).parse({ z: 1 })).toEqual({ z: 1 });
    expect(partialWithoutDefaults(z.strictObject(shape)).safeParse({ z: 1 }).success).toBe(false);
  });

  it('refuses an object with refinements', () => {
    const refined = z.object({ a: z.number(), b: z.number() }).refine((v) => v.a < v.b);
    expect(() => partialWithoutDefaults(refined)).toThrow('refinements');
  });
});

describe('deepPartial', () => {
  it('relaxes plain nested objects and array elements', () => {
    const Partial = deepPartial(
      z.object({
        plain: z.object({ a: z.string(), b: z.number().default(1) }),
        list: z.array(z.object({ id: z.string() })).max(1),
      })
    );
    expect(Partial.parse({})).toEqual({});
    expect(Partial.parse({ plain: {} })).toEqual({ plain: {} });
    expect(Partial.parse({ list: [{}] })).toEqual({ list: [{}] });
    expect(Partial.safeParse({ list: [{}, {}] }).success).toBe(false);
  });

  it('completes a section that has a default once it is present', () => {
    expect(deepPartial(Doc).parse({ section: {} })).toEqual({ section: { on: true, size: 5 } });
  });

  it('keeps a refined nested object whole', () => {
    const range = z.object({ lo: z.number(), hi: z.number() }).refine((v) => v.lo <= v.hi);
    const Partial = deepPartial(z.object({ range }));
    expect(Partial.parse({})).toEqual({});
    expect(Partial.safeParse({ range: { lo: 1 } }).success).toBe(false);
    expect(Partial.safeParse({ range: { lo: 2, hi: 1 } }).success).toBe(false);
  });
});

describe('exported schemas', () => {
  const schemas = Object.entries(types).filter(
    (entry): entry is [string, z.ZodType] => entry[1] instanceof z.ZodType
  );

  it('an empty update changes nothing', () => {
    const updates = schemas.filter(([name]) => name.endsWith('UpdateSchema'));
    expect(updates.length).toBeGreaterThan(10);
    for (const [name, schema] of updates) {
      const result = schema.safeParse({});
      if (result.success) expect(result.data, name).toEqual({});
    }
  });

  it('an empty partial config stays empty', () => {
    expect(types.PartialConfigSchema.parse({})).toEqual({});
    expect(types.PartialConfigSchema.parse({ core: { name: 'x' } })).not.toHaveProperty('gateway');
  });

  // Zod 4 returns a .default() value as it is, copying only its top level. A default
  // that holds objects has to be a .prefault(), which is parsed anew each time.
  it('hands out defaults that share nothing between two results', () => {
    const objectsIn = (value: unknown, found = new Set<unknown>()): Set<unknown> => {
      if (typeof value !== 'object' || value === null || found.has(value)) return found;
      found.add(value);
      Object.values(value).forEach((item) => objectsIn(item, found));
      return found;
    };
    let compared = 0;
    for (const [name, schema] of schemas) {
      for (const input of [undefined, {}]) {
        const [a, b] = [schema.safeParse(input), schema.safeParse(input)];
        if (!a.success || !b.success || a.data === undefined || a.data === input) continue;
        const second = objectsIn(b.data);
        const shared = [...objectsIn(a.data)].filter((item) => second.has(item));
        expect(shared, name).toEqual([]);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(50);
  });

  // Zod 4 fills in such a key when it is absent. Use `schema.unwrap().optional()`
  // to leave it absent, or drop the `.optional()` to have the default.
  it('has no optional key with a default inside', () => {
    const found = new Set<string>();
    const seen = new Set<z.core.$ZodType>();
    const hasDefault = (s: z.core.$ZodType): boolean =>
      s instanceof z.ZodDefault ||
      s instanceof z.ZodPrefault ||
      ((s instanceof z.ZodOptional || s instanceof z.ZodNullable) && hasDefault(s.unwrap()));
    const walk = (s: z.core.$ZodType, path: string): void => {
      if (s instanceof z.ZodOptional && hasDefault(s.unwrap())) found.add(path);
      if (seen.has(s)) return;
      seen.add(s);
      if (s instanceof z.ZodObject) {
        for (const [key, value] of Object.entries(s.shape)) walk(value, `${path}.${key}`);
      } else if (s instanceof z.ZodArray) walk(s.element, `${path}[]`);
      else if (s instanceof z.ZodRecord) walk(s.valueType, `${path}{}`);
      else if (s instanceof z.ZodUnion) s.options.forEach((option) => walk(option, path));
      else if (s instanceof z.ZodLazy) walk(s.unwrap(), path);
      else if (
        s instanceof z.ZodOptional ||
        s instanceof z.ZodNullable ||
        s instanceof z.ZodDefault ||
        s instanceof z.ZodPrefault
      ) {
        walk(s.unwrap(), path);
      }
    };
    for (const [name, schema] of schemas) walk(schema, name);
    expect([...found]).toEqual([]);
  });
});
