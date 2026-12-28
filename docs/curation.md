# Curation: Budgets, Overlays & Lint

[Home](../README.md) | [Configuration](./configuration.md) | [API Reference](./api-reference.md)

---

Auto-converting a whole API produces a phone book, not a menu: model accuracy measurably degrades past ~30-40 tools, and definitions routinely cost ~1,000 tokens each. This page covers the curation toolkit: **measure** the context bill, **fix** the spec without forking it, and **lint** what remains.

## Token budgets

```typescript
import { analyzeToolSet, estimateToolTokens } from "mcp-from-openapi";

const tools = await generator.generateTools();
const report = analyzeToolSet(tools);

report.toolCount; // 87
report.estimatedTokens; // 61,240
report.perTool[0]; // { name: 'searchOrders', tokens: 2140 }  (heaviest first)
report.warnings; // actionable strings, empty when comfortably sized
```

Warnings fire when the set crosses the thresholds where agent accuracy is known to degrade (defaults: 40 tools, 10K total tokens, 2K per tool — all overridable via `AnalyzeToolSetOptions`). The estimate is `chars / 4` over the advertised definition — a sizing signal for curation, not a tokenizer (real counts vary ~±20% by model). The definition is measured, not written, so a tool that is far too long to write is sized as fast as any other. Of texts over 10,000 characters, one call reads the first 10 million characters for what JSON escapes add (`estimateToolTokens` 1 million) and takes the others by their length.

## Overlays

Curation lives in a small [OpenAPI Overlay 1.0](https://spec.openapis.org/overlay/v1.0.0) file that survives every regeneration of the source spec — no forking, no lost hand-tuning:

```typescript
const generator = await OpenAPIToolGenerator.fromURL(specUrl, {
  overlays: {
    overlay: "1.0.0",
    actions: [
      // agent-tuned description without touching the source spec
      {
        target: "$.paths['/orders'].get",
        update: {
          description:
            "Search orders. Use `status` to narrow; returns newest first.",
        },
      },
      // hide an internal path from generation (exact path key — the JSONPath
      // subset has no glob inside quotes; use excludePaths for glob filtering)
      { target: "$.paths['/internal/metrics']", remove: true },
      // tag every operation that has an operationId
      { target: "$.paths.*[?(@.operationId)]", update: { "x-audited": true } },
    ],
  },
});
```

Overlays apply **eagerly at construction** — before dereferencing and validation — so `validate()`, `getDocument()`, `lint()`, `score()`, and generation all see the same curated document (an overlay can even fix an invalid spec). Actions run in order, each matched node exactly once. `applyOverlay(document, overlay)` is exported for standalone use.

**Update semantics** (per the Overlay spec): object targets deep-merge, array targets append, primitive targets are replaced. `remove: true` deletes matched nodes.

**An action that matches nothing** succeeds and changes nothing, as the Overlay spec says, so the load goes on. That can also mean the API renamed the path: a `remove` then no longer removes, and the operation becomes a tool. So each such action of `LoadOptions.overlays` leaves an `OVERLAY_TARGET_UNMATCHED` warning in `getDiagnostics()`, from the load on. It names the overlay (its place in the list, and `info.title` when it has one), the action's place in it, both counted from 0, and the target:

```typescript
const unmatched = generator
  .getDiagnostics()
  .filter((d) => d.code === "OVERLAY_TARGET_UNMATCHED");
if (unmatched.length > 0) {
  throw new Error(unmatched.map((d) => d.message).join("\n"));
}
// after the API renamed the path, for the overlay above:
// Overlay #0, action #1: the target "$.paths['/internal/metrics']" matches nothing, so the action changes nothing
```

Actions run in order, and each is judged by the document as the actions before it left it. So an action whose target an earlier action of the same overlay (or an earlier overlay) removed is reported too, even though the target is in the source spec. `applyOverlay` on its own returns only the new document and reports nothing.

**Supported JSONPath subset**: `$` root · `.name` / `['name']` children · `.*` / `[*]` wildcards · `[3]` / `[-1]` indices · `[?(@.field)]` / `[?(@.field == 'value')]` / `[?(@.field != 42)]` filters · `..` recursive descent before any of these. Unsupported syntax throws `OverlayError` — nothing is silently ignored.

**Limit.** Each target gets its own copy of the update, and an action can match what an earlier one added, so a few actions can grow a document without end. An overlay whose updates add more than 2,000,000 values together (100 characters of text count as one more) throws an `OverlayError`, before the copies are made. So does an update, or a document given to `applyOverlay`, that cannot be copied as JSON: one with a cycle, or with shared objects that a copy repeats to more than 500,000 values or 50,000,000 characters (5,000,000 and 200,000,000 for the document, as a dereferenced one has the same object at each use of a component).

The actions of an overlay may look at 200,000,000 values of the document together, a list or map counted as five, and at 20 more for each of its characters as JSON; past that the overlay throws an `OverlayError` too. That is about a hundred searches of the whole document with `..`. An action that names its place (`$.paths['/pets'].get`) looks at a few values only. One action for each operation, found by a filter (`$.paths.*[?(@.operationId == 'listPets')]`), is fine as well: what the filter chooses from is searched once and kept for the next actions with the same steps and field. Apply only overlays whose author you trust: an overlay can change what every tool says and where it sends its requests.

## Lint

```typescript
const result = await generator.lint(); // or lintDocument(document)

result.counts; // { error: 1, warning: 4, info: 7 }
result.findings[0];
// { severity: 'error', code: 'duplicate-operation-id',
//   message: "operationId 'list' is used by 2 operations: GET /a, GET /b.",
//   path: 'GET /a', hint: 'Make operationIds unique — ...' }
```

Finding codes: `duplicate-operation-id`, `swagger-conversion-too-large` (errors) · `missing-operation-id`, `missing-description`, `missing-success-response`, `unpaginated-list`, `deep-schema`, `unread-schemas` (warnings) · `vague-description`, `missing-parameter-description`, `missing-request-example`, `wide-schema`, `long-operation-id` (info). Each carries a fix hint — in the spec or via generate options/overlays. A message lists at most ten names (parameters without a description, operations sharing an `operationId`) and counts the rest (`and 1990 more`). Document text in a message or a `path` (operationIds, path keys, parameter names) is bounded and has control, bidirectional and invisible characters escaped (`\u001b`), as in `getDiagnostics()`. Spec studies show a handful of line fixes routinely takes tool-call success from mediocre to near-perfect.

`unpaginated-list` is for a GET (or QUERY) that returns a list and has no [pagination parameter](#pagination-parameters). A response is a list when it is an array without `maxItems`, or a page of one: an object without an `id` in which exactly one property is an array of objects without `maxItems` (`errors` and `messages` do not count, as they are not the data). An object with an `id`, or with several lists of objects, is one thing with its parts, and there is nothing to page. Every `2xx` response is read, and `default` only when no `2xx` is described. This is another question than `unboundedArray` of the [response hints](#response-hints), which says that there is a list somewhere in the response.

`unread-schemas` is about the whole document (`path` `''`), and rare: its schemas or parameter lists are so large that reading them for every operation could take minutes. `lint()` stops after 20 million reads of a schema or a property, plus 100 for each operation; the largest real API we tried takes 5% of that. A parameter counts as five reads, and an operation that several paths share as 200 for each path but the first. The message says how many operations were linted without their parameters and schemas, and which is the first. For those, nothing is reported about parameters, schemas, examples or pagination, which does not mean that nothing is wrong. `additionalOperations` that an earlier path has too are then not linted again at all.

To know what costs an agent most, and what to fix first, use [`generator.score()`](./score.md). It judges the tools the document makes, where `lint()` reads the document, so the two do not find the same: the score takes no points for a flat request body without an example, for one.

`generator.lint()` runs after overlays and dereferencing but is **never gated by validation** — diagnostics work on exactly the imperfect specs they exist to diagnose (generation still validates). A value it cannot read (a path item, a `parameters` list, or a parameter that is not an object) is skipped rather than throwing, and it lints the operations the declared version has: `query` and `additionalOperations` only from OpenAPI 3.2, the eight classic methods otherwise (see [OpenAPI Versions](./openapi-versions.md)). A Swagger 2.0 document is converted to OpenAPI 3.0 first and the conversion is linted, so the findings are those of the tools it generates (with `dereference: false`, which the conversion cannot read, `lint()` throws a `ParseError`); `lintDocument(document)` on a 2.0 document does the same conversion, and wants it dereferenced. A 2.0 document whose conversion is abandoned at the [conversion limit](./openapi-versions.md#limits) has no operation to lint, so `lintDocument` returns ONE finding about the whole document, never a clean result and never a throw: severity `error`, code `swagger-conversion-too-large`, `path` `''` (empty, as it names no operation), and a hint to shorten the root `consumes`/`produces` lists; `generator.lint()` throws the `ParseError` of generation instead (`context.code` `SWAGGER_CONVERSION_TOO_LARGE`). Parameter checks (`missing-parameter-description`) read the parameters that apply to an operation, merged as generation merges them: an operation-level parameter overrides the path-level one with the same name and location (header names in any case), and a repeated parameter counts once ([Parameter Conflicts](./parameter-conflicts.md#same-name-and-location-the-operation-wins)).

## Trimming and descriptions

Alongside `maxSchemaDepth` (Tier 1), three more trimming knobs and two description controls:

```typescript
await generator.generateTools({
  maxProperties: 20, // cap object width (root input params are mapper-backed and never dropped)
  maxDescriptionLength: 300, // ellipsis-truncate every description
  stripExamples: true, // drop examples arrays wholesale
  descriptionStrategy: "combined", // summaryOnly | descriptionOnly | combined | full
  appendResponseSummary: true, // "Returns: array of objects with fields: id, name"
});
```

`descriptionStrategy` says what the description of a tool is made of: `summaryOnly` (the default) and `descriptionOnly` take one of the two and fall back to the other, `combined` takes both, and `full` adds `Operation: <operationId>` and `METHOD path`. When the properties of the request body are separate inputs, `full` also adds the description of the body (`Request body: ...`), which no input can carry. When the body is one `body` input, its description is on that input, whatever the strategy.

## Response hints

`tool.metadata.responseHints` flags the tools that need paging or truncation _before_ the first oversized response (Claude Code caps tool results at 25K tokens):

```typescript
tool.metadata.responseHints;
// { unboundedArray: true, paginationParams: ['limit', 'cursor'] }
// or { unboundedArray: true, largeResponseRisk: true }  ← no pagination controls
// or { streaming: true }                                ← a streamed response (OpenAPI 3.2 `itemSchema`)
// undefined when there is nothing to know
```

`streaming` means the operation streams its response: the item schema is in `tool.metadata.responseStream`, not in `outputSchema` ([Response Schemas](./response-schemas.md#streaming-responses)).

`unboundedArray` and `largeResponseRisk` are about the success responses that `outputSchema` describes: a list in an error response does not set them. A `default` response counts only when the output schema is its schema, which it is only when no response with a status of its own is described. The hints are the same with and without a client `target`.

### Pagination parameters

`paginationParams` and the lint finding `unpaginated-list` find a query parameter by its name, in lower case and with its letters and digits only, so `page_size`, `pageSize` and `page[size]` are one name. `paginationParams` holds the names as the document writes them. These count:

- `page`, `page_number`, `page_token`, and the `page[...]` parameters of JSON:API (`page[number]`, `page[size]`, `page[limit]`, `page[offset]`, `page[cursor]`, `page[after]`, `page[before]`)
- `page_size`, `per_page`, `limit`, `$top`, `max_results`
- `offset`, `start_index`, `start_at`, `cursor`, `marker`, `after`, `before`, `starting_after`, `ending_before`, `next_token`, `$skiptoken`, `continuation_token`
- `skip`, `take`, `first` and `last`, only beside another parameter of these lists: `skip` with `take`, `first` with `after`. Alone they can mean something else (`?last=7d`)

`token` does not count, as APIs also use that name for a credential, nor does a `start_at` whose schema is a date, which is a filter.

---

**Related:** [Score](./score.md) | [Configuration](./configuration.md) | [Client Targets](./client-targets.md) | [API Reference](./api-reference.md)
