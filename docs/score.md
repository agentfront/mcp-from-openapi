# Score: Can an Agent Use This API?

`generator.score()` says how well an agent can use the tools a document makes, from 0 to 100, what costs points, and what to fix first.

```typescript
import { OpenAPIToolGenerator } from 'mcp-from-openapi';

const generator = await OpenAPIToolGenerator.fromFile('./petstore.yaml');
const report = await generator.score();

report.score; // 87
report.grade; // 'B'
report.categories; // { discovery: 96, inputs: 85, outputs: 71, size: 100 }
report.toolCount; // 19
report.tokens; // 2343
report.fixes[0];
// { code: 'missing-error-schema', tools: 19, gain: 5,
//   hint: 'Write one error schema that lists its properties, and use it in every error response.' }
```

It runs wherever the library does, in Node, a browser or a worker, and calls no model and no API: the same document and options always give the same report. The only requests are those of generation, which reads a `$ref` to another document; [`secureDefaults: true`](./ssrf-prevention.md) turns them off. To try it on a spec of your own, run [the example](https://github.com/agentfront/mcp-from-openapi/tree/main/examples/score): `node examples/score/example.mjs ./openapi.yaml`.

## What It Asks

| Category    | Points | Question                                                                                       |
| ----------- | ------ | ---------------------------------------------------------------------------------------------- |
| `discovery` | 30     | Can an agent find the tool? Its name, its description, and whether another tool has the same    |
| `inputs`    | 30     | Can it fill in the inputs? Valid schemas, types, descriptions, a body that says what to send    |
| `outputs`   | 25     | Can it understand the answer? Schemas for the success and for the errors, lists with a limit    |
| `size`      | 15     | Can it afford the tool? The tokens it takes in every conversation                              |

A tool starts with 100 points and each issue takes some from its category, which never goes below zero. The score of the document is the mean of its tools. An operation that makes no tool counts as 0.

Grades: A from 90, B from 80, C from 70, D from 60, F below.

**The number of tools and their total tokens are in the report, not in the score.** A large API is not a bad one: `large-tool-set` says when there are too many tools to load at once, and costs nothing.

### At Most 50

Two issues can keep an agent from getting any tool at all, so a document with one of them scores at most 50:

- `invalid-document`: validation finds an error, so `generateTools()` refuses the document by default. `score()` never does.
- `invalid-tool-schemas`: the schema of a tool is not valid JSON Schema (`type: int`, `required: true` on a property). `validate()` does not look into schemas and accepts these, but one is enough to lose every tool. The client of the official MCP SDK v1 lists no tool at all when one has an output schema it cannot compile. With SDK v2, `registerTool` throws, for an input schema too.

## Judged as the Agent Sees It

The score is that of the tools `generateTools(options)` makes, so pass `score()` the options you generate with. They can change it:

```typescript
await generator.score({ descriptionStrategy: 'combined', maxSchemaDepth: 4, includeTags: ['orders'] });
```

What the document says but a tool does not show counts as missing. By default that is:

- the `description` of an operation that has a `summary` (`descriptionStrategy: 'combined'` shows both);
- an `example` of a whole request body or parameter (`includeExamples: true` shows it);
- a `description` next to a `$ref` in OpenAPI 3.0, which that version ignores;
- everything in a schema below `maxSchemaDepth`.

## The Report

```typescript
const pet = report.tools.find((tool) => tool.name === 'deletePet');
// {
//   name: 'deletePet', title: 'Deletes a pet.', method: 'delete', path: '/pet/{petId}',
//   pointer: '/paths/~1pet~1{petId}/delete',   <- where to fix it
//   score: 75, grade: 'C',
//   categories: { discovery: 83, inputs: 67, outputs: 60, size: 100 },
//   tokens: 85,               <- name, description and input schema: what a model reads
//   outputSchemaTokens: 52,   <- for a server that sends the output schema too
//   issues: [
//     { code: 'credential-input', severity: 'warning', category: 'inputs', points: 10,
//       message: 'The agent has to fill in a credential itself: api_key.',
//       hint: 'Declare it as a security scheme and remove the parameter: the server then sends it, and no secret reaches the model.' },
//     ...
//   ]
// }
```

- `issues` holds what concerns the whole document, `tools[].issues` what concerns one tool, most points first.
- `fixes` holds each kind of issue once, with the number of `tools` that have it and what the score of the document would `gain` if none had it. The errors that limit the score to 50 come first. Their gain is what lifting the limit gives; with both of them, both have to be fixed before the score rises. The gain of `no-tool` is the most there is to gain: what else the operation lacks shows once it makes a tool.
- An operation that makes no tool has no `name`, and the reason is the message of its `no-tool` issue.
- `message`, `hint`, `name` and `pointer` are safe to print: text of the document in them is cut and escaped. `title` and `path` are as the document has them.
- `rubricVersion` is the version of the rules (`SCORE_RUBRIC_VERSION`). Compare scores only between reports with the same one.
- Tokens are estimates, characters divided by 4. `tokens` leaves out what a model does not read, so it is lower than the total of [`analyzeToolSet`](./curation.md#token-budgets), which counts titles, annotations and output schemas too.

## Fix, Then Score Again

An [overlay](./curation.md#overlays) fixes a spec you do not want to edit, and the next score shows what the fix was worth:

```typescript
const spec = `
openapi: 3.0.3
info: { title: Shop, version: 1.0.0 }
servers: [{ url: https://shop.example }]
paths:
  /orders:
    post:
      operationId: createOrder
      requestBody:
        content: { application/json: { schema: { type: object } } }
      responses:
        '200': { description: OK }
`;
const before = await (await OpenAPIToolGenerator.fromYAML(spec)).score();
before.score; // 45
before.fixes.map((fix) => `${fix.code} +${fix.gain}`);
// ['missing-description +20', 'untyped-body +20', 'missing-error-response +10', 'missing-response-schema +5']

const overlays = {
  overlay: '1.0.0',
  info: { title: 'Agent fixes', version: '1.0.0' },
  actions: [
    { target: "$.paths['/orders'].post", update: { summary: 'Create an order for a customer.' } },
    {
      target: "$.paths['/orders'].post.requestBody.content['application/json'].schema",
      update: { properties: { sku: { type: 'string', description: 'What to order.' } } },
    },
  ],
};
const after = await (await OpenAPIToolGenerator.fromYAML(spec, { overlays })).score();
after.score; // 85
```

## Every Issue

### Discovery

| Code                   | Points | When                                                                                  |
| ---------------------- | ------ | ------------------------------------------------------------------------------------- |
| `missing-description`  | 20     | The operation has no summary and no description                                       |
| `missing-operation-id` | 10     | It has no `operationId`, so the tool is named after its method and path               |
| `unsafe-get`           | 10     | The tool says it is read-only, as its method is GET, HEAD or QUERY, but its description starts with what it changes: "Cancel an order". A client can then run it without asking |
| `duplicate-name`       | 8      | Another tool took the name (a repeated `operationId`), so this one ends in a hash      |
| `vague-description`    | 5      | The description of the tool has fewer than 20 characters                              |
| `shared-description`   | 5      | Another tool has the same description                                                 |
| `cut-name`             | 3      | The `operationId` is too long for a name, which is cut and ends in a hash             |

A name, a description or a `readOnlyHint` set by an [`x-mcp` extension](./annotations.md) counts as the operation's own, and names from a `toolNameGenerator` are not judged by the `operationId`.

### Inputs

| Code                      | Points   | When                                                                                    |
| ------------------------- | -------- | --------------------------------------------------------------------------------------- |
| `invalid-input-schema`    | 30       | The input schema is not valid JSON Schema 2020-12, holds a `$ref` to something outside it, or lacks an input because of `dereference: false` |
| `untyped-body`            | 20 or 5  | The body names no field (`{ type: object }`). 5 when it takes only `{}`, or when it is optional on GET, HEAD, DELETE, OPTIONS or TRACE |
| `untyped-inputs`          | up to 15 | An input does not say what it takes. By share: 5 for one input of three                  |
| `undescribed-inputs`      | up to 12 | An input has no description, or one that only repeats its name. By share                |
| `credential-input`        | 10       | The agent has to fill in an API key or a token, as a parameter instead of a security scheme |
| `missing-request-example` | 3        | The body has nested objects and the tool shows no example of it                         |

An input is a parameter, or a property of the body: its first level, not what is nested below. It **does not say what it takes** when it has no type, is an object without properties, or is a list without `items`. A map whose `additionalProperties` have a type does, as does an `enum` or a `pattern` without a type.

**Credentials** are recognised by name (`api_key`, `X-API-Key`, `access_token`, `Authorization`) in a query, a header or a cookie. A parameter named `token` or `key` in the query counts only when its description says that it is one. What a security scheme covers is no input at all, unless you ask for it with `includeSecurityInInput`, and is never judged.

### Outputs

| Code                       | Points  | When                                                                                   |
| -------------------------- | ------- | -------------------------------------------------------------------------------------- |
| `invalid-output-schema`    | 25      | The output schema is not valid JSON Schema (2020-12, or the older dialect its `$schema` names), holds a `$ref` to something outside it, or has a `$schema` the official SDK refuses, such as draft-04 |
| `missing-success-response` | 15      | No 2xx, 3xx or `default` response                                                      |
| `missing-response-schema`  | 12 or 5 | No success response says what it returns. 12 for GET and QUERY, where the answer is all the call is for |
| `missing-error-response`   | 10      | No 4xx, 5xx or `default` response                                                      |
| `missing-error-schema`     | 5       | No error response says what it returns                                                 |
| `unpaginated-list`         | 5       | A GET or QUERY returns a list without a limit                                          |

A response **says what it returns** with a schema that names properties or a type, the `itemSchema` of a stream, or a media type that needs no schema (`image/png`). One that returns nothing says so with 204, 205, a redirect or an empty `content: {}`. HEAD never needs a schema. In Swagger 2.0 a response without a `schema` returns nothing by definition, which is accepted for anything but a GET.

**A list without a limit** is an array, or an object whose one list of objects is what the call is for (`{ data: [...], next: ... }`), without `maxItems`. It has a limit when an input pages through it (`limit`, `page[size]`, `pageToken`, `cursor`, `offset`, ...), sets a period (`from` and `to`), or names the things to return (a required `ids`). An object with an `id` is one thing, and so is what a path returns that ends in a parameter (`/orders/{id}`).

### Size

| Code                  | Points  | When                                                                                         |
| --------------------- | ------- | -------------------------------------------------------------------------------------------- |
| `heavy-tool`          | 1 to 10 | The name, description and input schema take over 1,000 tokens: 4 points at 2,000, 7 at 4,000, 10 from about 6,500 |
| `heavy-output-schema` | 1 to 5  | The output schema takes over 10,000 tokens: 2 points at 20,000, 4 at 40,000                   |

### An Operation Without a Tool, and the Whole Document

| Code                   | Points     | When                                                                            |
| ---------------------- | ---------- | ------------------------------------------------------------------------------- |
| `no-tool`              | 100        | The operation makes no tool; the message says why                               |
| `invalid-document`     | down to 50 | Validation finds an error                                                       |
| `invalid-tool-schemas` | down to 50 | A tool has an `invalid-input-schema` or `invalid-output-schema`                 |
| `no-operations`        | 100        | The document has no operation, or the options select none                       |
| `large-tool-set`       | 0          | More than 40 tools or 10,000 tokens                                             |

A parameter can be declared on the path instead of the operation. The message then says so, as `pointer` names the operation.

## `score()`, `lint()` or `validate()`?

- `validate()` says whether the document follows the OpenAPI specification.
- [`lint()`](./curation.md#lint) lists what to improve in the document, whatever you generate from it.
- `score()` judges the tools, adds what neither looks at (invalid schemas, error responses, bodies that say nothing, credentials, what the options leave out), and says what each issue costs.

`score()` throws only what `lint()` throws, for a document it cannot read (a Swagger 2.0 document needs `dereference: true`), and the `SchemaError` of [`maxTotalSchemaNodes`](./configuration.md). It is not a test with a real agent: it cannot tell a wrong description from a right one, or a good name from a bad one.

---

**Related:** [Curation](./curation.md) | [Configuration](./configuration.md) | [API Reference](./api-reference.md)
