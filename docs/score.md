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
report.tokens; // 2337
report.fixes[0];
// { code: 'missing-error-schema', tools: 19, gain: 5,
//   hint: 'Write one error schema that lists its properties (a low maxSchemaDepth or dereference: false cuts them off), and use it in every error response.' }
```

It runs wherever the library does, in Node, a browser or a worker, and calls no model and no API: the same document and options always give the same report. The only requests are those of generation, which reads a `$ref` to another document; [`secureDefaults: true`](./ssrf-prevention.md) turns them off. To try it on a spec of your own, run [the example](https://github.com/agentfront/mcp-from-openapi/tree/main/examples/score): `node examples/score/example.mjs ./openapi.yaml`.

## What It Asks

| Category    | Points | Question                                                                                      |
| ----------- | ------ | --------------------------------------------------------------------------------------------- |
| `discovery` | 30     | Can an agent find the tool? Its name, its description, and whether another tool has the same  |
| `inputs`    | 30     | Can it fill in the inputs? Types, descriptions, a body that says what to send, no credentials |
| `outputs`   | 25     | Can it understand the answer? Schemas for the success and for the errors, lists with a limit  |
| `size`      | 15     | Can it afford the tool? The tokens it takes in every conversation                             |

A tool starts with 100 points and each issue takes some from its category, which never goes below zero. The score of the document is the mean of its tools. An operation that makes no tool counts as 0, and so does a path whose `$ref` was not read, as one operation: nothing says which ones it has.

Grades: A from 90, B from 80, C from 70, D from 60, F below.

**The number of tools and their total tokens are in the report, not in the score.** A large API is not a bad one: `large-tool-set` says when there are too many tools to load at once, and costs nothing.

### At Most 50

Two issues can keep an agent from getting any tool at all, so a document with one of them scores at most 50:

- `invalid-document`: validation finds an error, so `generateTools()` refuses the document by default. `score()` never does. The message names the first error and its place, and `validate()` lists them all (the first 1,000).
- `invalid-tool-schemas`: the schema of a tool has a `$ref` to something outside it, which no client can follow. The generator leaves one there with [`dereference: false`](./configuration.md#without-dereferencing), or when it leads to a file or URL it was not allowed to read (`secureDefaults: true`). One is enough to lose every tool: the client of the official MCP SDK v1 lists no tool at all when one has an output schema it cannot compile. With SDK v2 the server does not get that far, as `fromJsonSchema` throws, for an input schema too.

A mistake in a schema costs less. The generator [leaves the keyword out](./openapi-versions.md#a-mistake-in-a-schema-costs-its-keyword-not-the-tools), so the tools keep working, and `type: int` only makes an input that does not say what it takes (`untyped-inputs`). `validate()` lists these mistakes as `INVALID_SCHEMA` warnings.

## Judged as the Agent Sees It

The score is that of the tools `generateTools(options)` makes, so pass `score()` the options you generate with. They can change it:

```typescript
await generator.score({ descriptionStrategy: 'combined', maxSchemaDepth: 4, includeTags: ['orders'] });
```

What the document says but a tool does not show counts as missing. By default that is:

- the `description` of an operation that has a `summary` (`descriptionStrategy: 'combined'` shows both);
- an `example` of a parameter or of a media type (`includeExamples: true` shows it), but not one in a schema;
- a `description` next to a `$ref` in OpenAPI 3.0 and Swagger 2.0 (the `$ref` in an `allOf` keeps it);
- everything in a schema below `maxSchemaDepth`;
- every media type of a response but one: `application/json`, if it has that.

A response counts as the document declares it, also where the output schema has no place for it: a `default` beside others, or all but one with `includeAllResponses: false`. Only a depth cut that leaves nothing of its schema counts.

## The Report

```typescript
const pet = report.tools.find((tool) => tool.name === 'deletePet');
// {
//   name: 'deletePet', title: 'Deletes a pet.', method: 'delete', path: '/pet/{petId}',
//   pointer: '/paths/~1pet~1{petId}/delete',   <- where to fix it
//   score: 75, grade: 'C',
//   categories: { discovery: 83, inputs: 67, outputs: 60, size: 100 },
//   tokens: 79,               <- name, description and input schema: what a model reads
//   outputSchemaTokens: 52,   <- for a server that sends the output schema too
//   issues: [
//     { code: 'credential-input', severity: 'warning', category: 'inputs', points: 10,
//       message: 'The agent has to fill in a credential itself: api_key.',
//       hint: 'Declare it as a security scheme and remove the parameter: the server then sends it, and no secret reaches the model.' },
//     ...
//   ]
// }
```

- `issues` holds what concerns the whole document, `tools[].issues` what concerns one tool, most points first. The `severity` of an issue is `error` when it can keep an agent from a tool, else `warning`, or `info` for what matters least.
- `fixes` holds each kind of issue that costs points once, with the number of `tools` that have it and what the score of the document would `gain` if none had it. The errors that limit the score to 50 come first. Their gain is what lifting the limit gives; with both of them, both have to be fixed before the score rises. The gain of `no-tool` is the most there is to gain: what else the operation lacks shows once it makes a tool.
- An operation that makes no tool has no `name`, and the reason is the message of its `no-tool` issue. A path whose `$ref` was not read has no `method` either, and is there whichever tags, methods or ids the options select.
- `message`, `hint`, `name` and `pointer` are safe to print to a terminal: text of the document in them is cut, and its control characters are escaped. A CI runner obeys more than a terminal does, such as `##[command]` anywhere in a line, which [the example](https://github.com/agentfront/mcp-from-openapi/tree/main/examples/score) breaks up. `title` and `path` are as the document has them.
- `rubricVersion` is the version of the rules (`SCORE_RUBRIC_VERSION`). [Compare scores](#new-solved-or-still-open) only between reports with the same one.
- Tokens are estimates, characters divided by 4 without the escapes JSON adds. `tokens` leaves out what a model does not read, so it is lower than the total of [`analyzeToolSet`](./curation.md#token-budgets), which counts titles, annotations and output schemas too.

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

const changes = compareScores(before, after);
changes.gain; // 40
changes.new; // []
changes.solved.map((issue) => `${issue.name}: ${issue.code}`);
// ['createOrder: missing-description', 'createOrder: untyped-body']
changes.open.map((issue) => `${issue.name}: ${issue.code}`);
// ['createOrder: missing-error-response', 'createOrder: missing-response-schema']
```

### New, Solved or Still Open

`compareScores(before, after)` compares two reports, so that nobody has to read the old issues again:

- `new` holds the issues only `after` has. A CI job can refuse those, and what `open` has with more points than before, and let the old ones wait. [The example](https://github.com/agentfront/mcp-from-openapi/tree/main/examples/score) does it for two versions of a spec: `node examples/score/changes.mjs before.yaml openapi.yaml`.
- `solved` holds the issues only `before` has, and `open` those both have. `pointsBefore` says what an open one cost before, as it can have become better or worse.
- An issue has the `name`, `method`, `path` and `pointer` of its tool. One without them concerns the whole document. Those come first, then most points first.
- An operation is the same when its method and path are, or else the name of its tool, or else its path without the version and the names of its parameters. So a new `operationId`, a move from `/v1` to `/v2` or an `{id}` that is now an `{orderId}` makes no issue new. The issues of an operation that came are `new`, and `added` lists its pointer. One that went solves nothing: `removed` lists it. Nor does one that makes no tool any more, whose only issue is `no-tool`. A path whose `$ref` was not read stands for all of its operations.
- Score both with the same options and the same version of the library. `sameRules` is `false` when the reports have another `rubricVersion`: an issue can then be new although nothing changed in the document.

A report is plain data: keep it with `JSON.stringify` to compare with it later.

## Every Issue

### Discovery

| Code                   | Severity  | Points | When |
| ---------------------- | --------- | ------ | ---- |
| `missing-description`  | `warning` | 20     | The operation has no summary and no description |
| `missing-operation-id` | `warning` | 10     | It has no `operationId`, so the tool is named after its method and path |
| `unsafe-get`           | `warning` | 10     | The tool says it is read-only, as its method is GET, HEAD, OPTIONS, TRACE or QUERY, but its description starts with what it changes: "Cancel an order". A client can then run it without asking |
| `hashed-name`          | `warning` | 10     | The `operationId` has no character a name can have (`注文`), so the name is a hash |
| `duplicate-name`       | `warning` | 8      | Another tool took the name (a repeated `operationId`, for one), so this one ends in a hash |
| `vague-description`    | `info`    | 5      | The description of the tool has fewer than 20 characters; a Chinese, Japanese or Korean one counts as two |
| `shared-description`   | `info`    | 5      | Another tool has the same description |
| `cut-name`             | `info`    | 3      | The `operationId` is too long for a name, which is cut and ends in a hash |

A name, a description or a `readOnlyHint` set by an [`x-mcp` extension](./annotations.md) counts as the operation's own, and names from a `toolNameGenerator` are not judged by the `operationId`.

### Inputs

| Code                      | Severity  | Points   | When |
| ------------------------- | --------- | -------- | ---- |
| `invalid-input-schema`    | `error`   | 30       | The input schema has a `$ref` to something outside it |
| `untyped-body`            | `warning` | 20 or 5  | The body names no field (`{ type: object }`). 5 when it takes only `{}` (`additionalProperties: false`; an optional one is no input and costs nothing), or when it is optional on GET, HEAD, DELETE, OPTIONS or TRACE |
| `untyped-inputs`          | `warning` | up to 15 | An input does not say what it takes. By share: 5 for one input of three |
| `undescribed-inputs`      | `info`    | up to 12 | An input has no description, or one that only repeats its name. By share |
| `credential-input`        | `warning` | 10       | The agent has to fill in an API key or a token, as a parameter instead of a security scheme |
| `missing-request-example` | `info`    | 3        | The body has nested objects and the tool shows no example of it |

An input is a parameter, or a property of the body: its first level, not what is nested below. It **does not say what it takes** when it has no type, or one JSON Schema does not know (`int`), is an object without properties, or is a list without `items`. A map does when its `additionalProperties` do, as does an `enum` or a `pattern` without a type. A body that is a file or a text needs no type, as its media type says what it is (`application/octet-stream`, `text/plain`), nor does a property that leads back to the body, such as the `children` of a category: a tool has any value there, as no schema of its own can spell it out. Where any value is right, its description or that of the part without a type can say so: `any value`, `arbitrary`, `free-form`, `key-value pairs`, `must be valid JSON`. The tool has to show those words: the description of a parameter or of a `requestBody` takes the place of its schema's, and an object or a list that `maxSchemaDepth` cut off counts as one that does not say what it takes.

Its **description** can also be the one of a component it refers to, or of a part of its `allOf`, `anyOf` or `oneOf`. When several schemas of a body have a property, one that says its type and one that describes it are enough: another can just narrow it (`enum: [card]`). For a body that is one input, such as a list or a file, it is the one of the `requestBody`, else of its schema. An id in the path needs none when its name says whose it is: `site_id` in `/sites/{site_id}`, but not `id`.

**Credentials** are recognised by name (`api_key`, `X-API-Key`, `access_token`) in a query, a header or a cookie. A query parameter named `token`, `key`, `app_key` or `application_key` counts only when its description says that it is one, `client_secret` only next to a `client_id`, and none in a query does when the description of the tool names it: `access_token` is what "Revoke an access token" is about. Of both descriptions the first 200 characters count. What a security scheme covers is no input at all, unless you ask for it with `includeSecurityInInput`, and is never judged.

### Outputs

| Code                       | Severity  | Points  | When |
| -------------------------- | --------- | ------- | ---- |
| `invalid-output-schema`    | `error`   | 25      | The output schema has a `$ref` to something outside it |
| `missing-success-response` | `warning` | 15      | No 2xx, 3xx or `default` response. A 304 alone is none, as it is no answer of its own |
| `missing-response-schema`  | `warning` | 12 or 5 | No success response says what it returns. 12 for GET and QUERY, where the answer is all the call is for |
| `missing-error-response`   | `warning` | 10      | No 4xx, 5xx or `default` response |
| `missing-error-schema`     | `info`    | 5       | No error response says what it returns |
| `unpaginated-list`         | `warning` | 5       | A GET or QUERY returns a list without a limit |

A response **says what it returns** with a schema that names properties or a type (or says that any value is right, as an input can; the description of the response counts where its schema has none), the `itemSchema` of a stream, or a media type that needs no schema (`image/png`, `application/rss+xml`; JSON, XML and SOAP need one). A success that returns nothing says so with 204, 205 or an empty `content: {}`, an error with `content: {}`. A redirect is the success only where no 2xx is declared, or a 202 says that the answer comes later. HEAD never needs a schema. In Swagger 2.0 a response without a `schema` returns nothing by definition. That is accepted for the success of anything but a GET, and not for an error, where a schema is nearly always just missing.

**A list without a limit** is an array, or an object whose one list of objects is what the call is for, without `maxItems`. The call is for a list the path names (`/orders` with `orders`), or that stands alone or only beside what tells about it (`{ data, next, total }`). So `/subscription` with `{ plan, invoices }` returns one thing, as does an object with an `id` or with several such lists, and a path that ends in a parameter (`/orders/{id}`).

It has a limit when an input pages through it (`limit`, `page[size]`, `pageToken`, `cursor`, `X-Per-Page`, `pagina`, ...), also as a property of an object (`filter: { limit }`), when two set a period (`from` and `to`, `created_after` and `created_before`, `start` and `duration`), or when one that every call has to give names a period (`date`, `month`, `date_range`, but not `start_date` alone, `as_of_date` or a date in a header) or the things to return (`ids`, or a list of `symbols`). A period can be in the path too: `/calendar/{year}/{month}/events`. [`lint()`](./curation.md#lint) has the same finding and gives it more often, as it takes no points: it does not ask what the call is for, knows no period and no ids, and also counts a list of objects that name no property.

### Size

| Code                  | Severity  | Points  | When |
| --------------------- | --------- | ------- | ---- |
| `heavy-tool`          | `warning` | 1 to 10 | The name, description and input schema take over 1,000 tokens: 4 points at 2,000, 7 at 4,000, 10 from about 6,500 |
| `heavy-output-schema` | `warning` | 1 to 5  | The output schema takes over 10,000 tokens: 2 points at 20,000, 4 at 40,000 |

### An Operation Without a Tool, and the Whole Document

| Code                   | Severity  | Points     | When |
| ---------------------- | --------- | ---------- | ---- |
| `no-tool`              | `error`   | 100        | The operation makes no tool, or the `$ref` of a path was not read; the message says why |
| `invalid-document`     | `error`   | down to 50 | Validation finds an error |
| `invalid-tool-schemas` | `error`   | down to 50 | A tool has an `invalid-input-schema` or `invalid-output-schema` |
| `no-operations`        | `error`   | 100        | The document has no operation, or the options select none |
| `unread-schemas`       | `warning` | 0          | The schemas of some tools were not read, see [What Is Not Read](#what-is-not-read) |
| `large-tool-set`       | `warning` | 0          | More than 40 tools or 10,000 tokens |

A parameter can be declared on the path instead of the operation, which is what `pointer` names. A message that lists inputs then says so: `id (declared on the path)`. The message of an `invalid-input-schema` or an `invalid-output-schema` names each `$ref` as the document writes it.

### What Is Not Read

`score()` makes the tools, then reads them: for the largest real APIs that takes 1.1 to 1.4 times as long as `generateTools()` alone. So that a document made to be slow does not take minutes, a few things are taken for right, unread, and cost nothing:

- a `$ref`, `$id` or `$anchor` of more than 1,000 characters (255 for a URI or a `#name` that is not ASCII);
- the description of a schema after its first 1,000 characters: one that long says something, unless those are blank;
- the start of a path, before its last 1,000 characters;
- what an input takes and what a response returns, once the document has gone past 300 responses, properties and parts of schemas for each operation, plus 300,000. The largest real APIs we know reach 14% of that. The report then has the issue `unread-schemas`, which names the tools: their score can be too high, and `compareScores` can call an issue solved that was only not read. In CI, treat it as a failure.

And `shared-description` compares descriptions of more than 2,000 characters by their length, their first 1,000 and their last 1,000.

## `score()`, `lint()` or `validate()`?

- `validate()` says whether the document follows the OpenAPI specification, and names the mistakes in its schemas.
- [`lint()`](./curation.md#lint) lists what to improve in the document, whatever you generate from it.
- `score()` judges the tools, adds what neither looks at (error responses, bodies that say nothing, credentials, what the options leave out), and says what each issue costs.

`score()` throws only the `ParseError` of a document it cannot read (a Swagger 2.0 document needs `dereference: true`) or whose operations [share too much](./error-handling.md#parseerror), and the `SchemaError` of [`maxTotalSchemaNodes`](./configuration.md). It is not a test with a real agent: it cannot tell a wrong description from a right one, or a good name from a bad one.

---

**Related:** [Curation](./curation.md) | [Configuration](./configuration.md) | [API Reference](./api-reference.md)
