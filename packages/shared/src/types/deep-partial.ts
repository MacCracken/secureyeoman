/**
 * Partial schemas that never apply defaults to absent keys.
 *
 * In Zod 4 an absent optional key whose schema has a default is filled in with
 * that default, so `schema.partial().parse({})` returns every default. That is
 * wrong for the two places a partial is used here:
 *
 *  - an update (`FooUpdateSchema`) would carry a default for every field the
 *    caller left out, and saving it would reset those fields;
 *  - a config source that sets one section would carry defaults for every other
 *    section, and merging it would overwrite what an earlier source set.
 *
 * With the helpers below an absent key stays absent. A key that is present is
 * validated, and its nested defaults applied, as usual.
 */

import { z } from 'zod';

/** `T` without the optional/default wrappers that would fill in an absent key. */
type WithoutDefault<T extends z.core.SomeType> =
  T extends z.ZodOptional<infer I>
    ? WithoutDefault<I>
    : T extends z.ZodDefault<infer I>
      ? WithoutDefault<I>
      : T extends z.ZodPrefault<infer I>
        ? WithoutDefault<I>
        : T extends z.ZodNullable<infer I>
          ? z.ZodNullable<WithoutDefault<I>>
          : T;

export type PartialShape<S extends z.core.$ZodShape> = {
  [K in keyof S]: z.ZodOptional<WithoutDefault<S[K]>>;
};

type DeepPartialType<T extends z.core.SomeType> =
  T extends z.ZodObject<infer S, infer C>
    ? z.ZodObject<DeepPartialShape<S>, C>
    : T extends z.ZodArray<infer I>
      ? z.ZodArray<DeepPartialType<I>>
      : T extends z.ZodOptional<infer I>
        ? DeepPartialType<I>
        : T extends z.ZodNullable<infer I>
          ? z.ZodNullable<DeepPartialType<I>>
          : WithoutDefault<T>;

export type DeepPartialShape<S extends z.core.$ZodShape> = {
  [K in keyof S]: z.ZodOptional<DeepPartialType<S[K]>>;
};

function withoutDefault(schema: z.core.$ZodType): z.core.$ZodType {
  if (
    schema instanceof z.ZodOptional ||
    schema instanceof z.ZodDefault ||
    schema instanceof z.ZodPrefault
  ) {
    return withoutDefault(schema.unwrap());
  }
  if (schema instanceof z.ZodNullable) return z.nullable(withoutDefault(schema.unwrap()));
  return schema;
}

function relax(schema: z.core.$ZodType): z.core.$ZodType {
  if (schema instanceof z.ZodObject) {
    // A refinement is written against the complete object, so it cannot run on
    // a partial one: such a section is all or nothing.
    return schema.def.checks?.length ? schema : deepPartial(schema);
  }
  if (schema instanceof z.ZodArray) {
    return new z.ZodArray({ ...schema.def, element: relax(schema.element) });
  }
  if (schema instanceof z.ZodOptional) return relax(schema.unwrap());
  if (schema instanceof z.ZodNullable) return z.nullable(relax(schema.unwrap()));
  // A section with a default is validated whole once it is present.
  return withoutDefault(schema);
}

/** Same object (unknown-key policy included) with every key replaced by an optional one. */
function mapShape(
  schema: z.ZodObject,
  mapKey: (value: z.core.$ZodType) => z.core.$ZodType
): z.ZodObject {
  if (schema.def.checks?.length) {
    // Same rule as Zod's own .partial(): the refinement expects every key.
    throw new Error('A partial schema cannot be derived from an object schema with refinements');
  }
  const shape: Record<string, z.core.$ZodType> = {};
  for (const [key, value] of Object.entries(schema.shape)) {
    shape[key] = z.optional(mapKey(value));
  }
  return new z.ZodObject({ ...schema.def, shape });
}

/** Make every key of `schema` optional, without applying defaults to absent keys. */
export function partialWithoutDefaults<
  S extends z.core.$ZodLooseShape,
  C extends z.core.$ZodObjectConfig,
>(schema: z.ZodObject<S, C>): z.ZodObject<PartialShape<S>, C> {
  return mapShape(schema, withoutDefault) as unknown as z.ZodObject<PartialShape<S>, C>;
}

/** Like {@link partialWithoutDefaults}, applied to nested objects and array elements too. */
export function deepPartial<S extends z.core.$ZodLooseShape, C extends z.core.$ZodObjectConfig>(
  schema: z.ZodObject<S, C>
): z.ZodObject<DeepPartialShape<S>, C> {
  return mapShape(schema, relax) as unknown as z.ZodObject<DeepPartialShape<S>, C>;
}
