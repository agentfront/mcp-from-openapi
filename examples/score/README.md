# Score: can an agent use this API?

A script that scores a spec from the command line: how well an agent can use its tools, what to fix first, and which tools need it most. With a minimum it exits with 1 below it, so a CI job can keep a spec from getting worse. It exits with 2 when it cannot read the spec.

## What it demonstrates

- `generator.score()` — 0 to 100 points for the tools a spec makes, with a grade and four categories
- `report.fixes` — each kind of issue once, ranked by what the score gains when it is fixed everywhere
- `report.tools` — every operation with its score, its issues and the JSON Pointer that says where to fix them
- `compareScores(before, after)` — what is new, solved and still open after a change

## Run it

```bash
yarn build
node examples/score/example.mjs ./openapi.yaml
node examples/score/example.mjs https://petstore3.swagger.io/api/v3/openapi.json 80   # exits with 1 below 80
```

```text
87 of 100, grade B: 19 tool(s), about 2337 tokens
  discovery  96
  inputs     85
  outputs    71
  size       100

What to fix first:
  +5 missing-error-schema, 19 tool(s)
    Write one error schema that lists its properties (a low maxSchemaDepth or dereference: false cuts them off), and use it in every error response.
  ...

The tools that need it most:
  75 deletePet (/paths/~1pet~1{petId}/delete)
    -10 The agent has to fill in a credential itself: api_key.
    -5 The description has only 14 characters: 'Deletes a pet.'.
  ...
```

## Only what a change made worse

A minimum is little help for an API that is far below it. `changes.mjs` compares two versions of a spec and exits with 1 only when an issue is new or costs more points than before, so a CI job lets the old ones wait and keeps new ones out:

```bash
git show origin/main:openapi.yaml > before.yaml
node examples/score/changes.mjs before.yaml openapi.yaml
```

```text
45 -> 73 of 100: 1 new, 2 solved, 2 still open

New:
  undescribed-inputs, createOrder (/paths/~1orders/post)
    1 of 1 input(s) have no description, or one that only repeats the name: sku.
    Describe each parameter and each property of the body; a body that is a list, a text or a file, in its requestBody. OpenAPI 3.0 and Swagger 2.0 do not read a description next to a $ref: put the $ref in an allOf.

Solved:
  missing-description, createOrder (/paths/~1orders/post)
  untyped-body, createOrder (/paths/~1orders/post)
```

A spec of several files needs them all as they were: compare with a second checkout (`git worktree add ../before origin/main`).

In your own project both scripts work as they are, with `mcp-from-openapi` installed. They are plain JavaScript, so that Node runs them without a build step.

They send no request but those that load the spec: the URL you give it, and each other document a `$ref` of the spec points to. For a spec you do not trust, load it with `{ secureDefaults: true }`, which reads no other document. A spec of several files needs `{ refResolution: { allowedProtocols: ['file'] } }`: other files are not read by default.

[example.e2e.ts](./example.e2e.ts) runs them on two of the [vendored real specs](https://github.com/agentfront/mcp-from-openapi/tree/main/e2e/fixtures), as part of `yarn build && yarn test:e2e`.

Related docs: [Score](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/score.md) · [Curation](https://github.com/agentfront/mcp-from-openapi/blob/main/docs/curation.md)
