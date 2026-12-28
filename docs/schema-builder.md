# SchemaBuilder

[Home](../README.md) | [API Reference](./api-reference.md)

---

## Overview

`SchemaBuilder` is a static utility class for building and manipulating JSON schemas. All methods are pure -- they return new schemas without modifying inputs.

```typescript
import { SchemaBuilder } from 'mcp-from-openapi';
```

---

## Type Constructors

### object

```typescript
SchemaBuilder.object(
  { name: { type: 'string' }, age: { type: 'integer' } },
  ['name'] // required fields
);
// { type: "object", properties: { name: ..., age: ... }, required: ["name"], additionalProperties: false }
```

### array

```typescript
SchemaBuilder.array({ type: 'string' }, { minItems: 1, maxItems: 100, uniqueItems: true });
// { type: "array", items: { type: "string" }, minItems: 1, maxItems: 100, uniqueItems: true }
```

### string

```typescript
SchemaBuilder.string({ minLength: 1, maxLength: 255, pattern: '^[a-z]+$', format: 'email', enum: ['a', 'b'] });
// { type: "string", minLength: 1, maxLength: 255, pattern: "^[a-z]+$", format: "email", enum: ["a", "b"] }
```

### number

```typescript
SchemaBuilder.number({ minimum: 0, maximum: 100, multipleOf: 0.5 });
// { type: "number", minimum: 0, maximum: 100, multipleOf: 0.5 }
```

### integer

```typescript
SchemaBuilder.integer({ minimum: 1, exclusiveMaximum: 1000 });
// { type: "integer", minimum: 1, exclusiveMaximum: 1000 }
```

### boolean

```typescript
SchemaBuilder.boolean();
// { type: "boolean" }
```

### null

```typescript
SchemaBuilder.null();
// { type: "null" }
```

---

## Composition

### merge

Merges multiple object schemas into one, combining their properties and required fields:

```typescript
const a = { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] };
const b = { type: 'object', properties: { y: { type: 'number' } }, required: ['y'] };

SchemaBuilder.merge([a, b]);
// { type: "object", properties: { x: ..., y: ... }, required: ["x", "y"] }
```

Empty input returns `{ type: "object" }`. A single schema is returned as it is, in a new root object. Schemas and keywords of another type than JSON Schema gives them (`null`, a `required` that is no list) add nothing.

### union

Creates a `oneOf` union of schemas:

```typescript
SchemaBuilder.union([
  { type: 'string' },
  { type: 'number' },
]);
// { oneOf: [{ type: "string" }, { type: "number" }] }
```

A single schema is returned as it is, in a new root object (no unnecessary wrapping).

What these two and the methods below do not change, their result shares with the schema you pass: write to a [`clone`](#clone) instead.

---

## Modification

These methods add metadata to existing schemas. All return new schemas.

### withDescription

```typescript
SchemaBuilder.withDescription(schema, 'A user object');
```

### withExample

Appends to the schema's `examples` array:

```typescript
SchemaBuilder.withExample(schema, { name: 'John', age: 30 });
```

### withDefault

```typescript
SchemaBuilder.withDefault(schema, 'unknown');
```

### withFormat

```typescript
SchemaBuilder.withFormat(schema, 'date-time');
```

### withPattern

```typescript
SchemaBuilder.withPattern(schema, '^[A-Z]{2}\\d{4}$');
```

### withEnum

```typescript
SchemaBuilder.withEnum(schema, ['active', 'inactive', 'pending']);
```

### withRange

```typescript
// Inclusive range
SchemaBuilder.withRange(schema, 0, 100);

// Exclusive range
SchemaBuilder.withRange(schema, 0, 100, { exclusive: true });

// Partial (min only)
SchemaBuilder.withRange(schema, 0);
```

### withLength

```typescript
SchemaBuilder.withLength(schema, 1, 255);  // min and max
SchemaBuilder.withLength(schema, 1);       // min only
SchemaBuilder.withLength(schema, undefined, 100); // max only
```

---

## Utilities

### clone

Deep clones a schema (JSON serialize/deserialize). `removeRefs`, `flatten` and `simplify` clone first:

```typescript
const copy = SchemaBuilder.clone(schema);
```

A schema that several others hold is written for each of them, as JSON has no way to share it, so a schema of a dereferenced document can be far larger as JSON than in memory. A schema whose clone would repeat more than 500,000 values or 50,000,000 characters is refused with a `SchemaError`, and so is one that contains itself or is nested too deeply for JSON.

### removeRefs

Recursively removes all `$ref` properties (use after dereferencing):

```typescript
const cleaned = SchemaBuilder.removeRefs(schema);
```

### flatten

Flattens nested `oneOf`, `anyOf`, and `allOf` schemas:

```typescript
// Input: { oneOf: [{ oneOf: [a, b] }, c] }
// Output: { oneOf: [a, b, c] }
SchemaBuilder.flatten(schema);
SchemaBuilder.flatten(schema, 5); // Custom max depth (default: 10)
```

### truncateDepth

Bound a schema tree to a maximum nesting depth. Nodes at the limit keep scalar keywords but lose child schemas (`properties`, `items`, `additionalProperties`, compositions, `not`) and gain a `[Truncated: nested schema exceeds maxSchemaDepth]` description note. Above a cut that removed a constraint, a `not` or `if` is left out and a `oneOf` becomes `anyOf`, so the result refuses no value the input schema accepts. Non-mutating and safe on circular schema graphs.

The result is always a fresh tree: a subschema or keyword value that appears several times in the input (for example, one object shared by several parents) comes out as independent copies, so mutating one occurrence never changes another. `maxNodes` caps the size of that tree and throws a `SchemaError` as soon as it would be exceeded. It counts every JSON value in the tree: each schema object, each keyword's value, and everything inside those (`default`, `examples`, `enum`, `required`, ...). Shared subschemas and values are expanded once per occurrence, so a small input can describe a very large tree. Text counts too: 400 characters for each node, and 10 million in any case. Without `maxNodes` the cap is 1,000,000 nodes; `Infinity` turns it off. A circular keyword value loses its reference back; one nested more than 1,000 levels throws. In a schema taken from a generator's dereferenced document (`getDocument()`), a specification extension (`x-...`) gets back each `$ref` the dereference replaced in it, instead of the value put there, as long as that value is still there (see [maxSchemaNodes](./configuration.md#maxschemanodes)); any other schema is copied as it is.

```typescript
SchemaBuilder.truncateDepth(schema, 5);
SchemaBuilder.truncateDepth(schema, 5, { maxNodes: 10_000 }); // throws SchemaError past 10k nodes
```

A schema whose first `maxDepth` levels are too many for the call stack (thousands) is a `SchemaError` as well.

This powers the `maxSchemaDepth` and `maxSchemaNodes` generate options (defaults `10` and `25000`). The generator does not fail a tool at the first `SchemaError` from it: it cuts that schema at the deepest depth that fits (see [maxSchemaNodes](./configuration.md#maxschemanodes)).

### limitProperties

Keeps the first `max` properties of every object, drops the others from `required`, and says so in the description (the `maxProperties` generate option):

```typescript
SchemaBuilder.limitProperties(schema, 20);
// description: "... [4 additional properties omitted: exceeds maxProperties]"
```

The result accepts every value the schema accepts, so a response with the omitted properties still is valid. With them goes the `additionalProperties` or `unevaluatedProperties` that would refuse them (`false`, or a schema for others), and above such an object what refuses more once it accepts more, as for a [depth cut](#truncatedepth): a `not`, an `if` with its `then` and `else`, a `maxContains`, an `unevaluatedProperties` or `unevaluatedItems` next to an `allOf` that holds it, and a `oneOf` becomes `anyOf`.

### simplify

Removes empty arrays/objects and deduplicates matching title/description:

```typescript
SchemaBuilder.simplify(schema);
// Removes: empty required[], empty properties{}, empty examples[]
// Removes: title when it matches description
```

---

**Related:** [API Reference](./api-reference.md) | [Getting Started](./getting-started.md)
