# Security test catalog

Every security property of this library has a category, and every category has tests. This file says where the tests are, how they run, and the rules that keep them meaningful.

## Running the tests

```bash
git submodule update --init security-tests   # once; needs access to the private repository

yarn test:security                                    # every security test
node scripts/security-tests.mjs -- -t 'ATK-PATTERN'   # with Jest arguments
```

### Where the tests are

The security tests are not in this repository. They live in a private one (`agentfront/mcp-from-openapi-security-tests`), included here as the git submodule `security-tests`, so that a document or an input written to get past a check is not public: not before the fix it tests is released, and not afterwards as a collection.

`jest.security.config.js` runs them. `yarn test` runs the public unit tests only, with or without the submodule, and the coverage gate counts those alone. Without the submodule `yarn test:security` says that it is missing and exits with 2.

What stays in this repository are the functional tests, which hold no attempt: what an option does, what a limit answers.

### CI

CI runs the security tests for every push to a protected branch and for every pull request from a branch of this repository (job "Security Tests" in `.github/workflows/push.yml`). The job checks the submodule out at the commit this repository pins, with the secret `SECURITY_TESTS_TOKEN`, a token that can only read that repository. Pull requests from forks and from Dependabot do not have the secret and do not run the job; without the secret the job fails rather than skipping.

The logs of that CI are public, so the job runs the tests with `--summary` (`scripts/security-tests.mjs`): Jest runs as a child process whose output is discarded, and what is printed is a count. No test name, no document, no value and no path reaches the log, and the job uploads no report. A failure is reproduced locally with `yarn test:security`.

## How the tests are organised

A document, a server on the network and the caller of a tool are not trusted; the host application, its options and its credentials are. Test names carry a category code, `ATK-<CODE>-NN`, with the weakness class in the suite title.

| Layer | What it guarantees | Where |
| --- | --- | --- |
| 1. Loading | Only addresses and files the options allow are read, and what is read is bounded before it is parsed, copied or patched. | `src/ssrf.ts`, `src/yaml-document.ts`, `src/json-copy.ts`, `src/overlay.ts`, `src/referenced-documents.ts` |
| 2. Validating | A document is judged in time and memory its size explains, and by the rules of the version it is then read with. | `src/validator.ts`, `openapi-spec` |
| 3. Generating | A tool, and all tools of a document together, stay within a budget that is charged before the work is done. | `src/generator.ts`, `src/run-budget.ts`, `src/types.ts`, `src/schema-builder.ts` |
| 4. Reporting | Lint, score, token estimates and workflows cost no more than generating the tools they describe. | `src/lint.ts`, `src/score.ts`, `src/token-report.ts`, `src/arazzo.ts` |
| 5. Calling | An input is a value and nothing else: it changes no host, path, header, credential or other parameter, and a request is built in time its size explains. | `src/request-builder.ts`, `src/request-url.ts`, `src/security-resolver.ts` |
| 6. Text for people | Document and input text reaches a message, a diagnostic, generated code or a prompt bounded and escaped, and no message holds a secret. | `src/errors.ts`, `src/type-signature.ts`, `src/elicitation.ts` |

The categories, with the layer that owns each one and what its tests hold it to:

| Category | Layer | What holds |
| --- | --- | --- |
| `ATK-SSRF` | 1 | Only addresses the options allow are contacted. An option of the wrong type is an error, never a wider permission. |
| `ATK-BODY` | 1 | The answer of a server is bounded in size, memory and time. |
| `ATK-PATHS` | 1 | Only regular files are read, and no error shows the folders of the host. |
| `ATK-REFS` | 1 | Following references costs what the documents hold, and a document from the network reads no local file. |
| `ATK-YAML` | 1 | Reading YAML costs what the size of the text allows, whatever its aliases and brackets. |
| `ATK-COPY` | 1 | What a copy of an object may repeat has a limit, texts included. |
| `ATK-OVERLAY` | 1 | What an overlay may search has a limit, and it reads only the properties an object has of its own. |
| `ATK-VALID` | 2 | Validation stays within its limits and agrees with generation. A document over a limit gets a finding or an error of the library, never a raw exception. |
| `ATK-SCHEMA` | 3 | Converting or changing a schema costs what the schema holds, whatever shares, contains or nests it. |
| `ATK-PATTERN` | 3 | Reading a regular expression of a document ends, and costs what its length says. |
| `ATK-TEXT` | 3 | A text of a document is not repeated in a tool without a limit. |
| `ATK-TRIM` | 3 | A schema that is made smaller refuses no value the document accepts. |
| `ATK-BUDGET` | 3 | All tools of one document together stay within one limit, by default. |
| `ATK-INHERIT` | 3 | What a path gives its operations is read once, however many operations take it. |
| `ATK-NAMES` | 3 | Names, icons and extension data of a tool reach neither a prototype nor a page as code. |
| `ATK-FILTER` | 3 | A path filter compares the same path that a request is sent to. |
| `ATK-SCORE` | 4 | A score keeps no copy of the texts of a document, and says what it did not read. |
| `ATK-ESTIMATE` | 4 | The size of a tool is estimated without writing the tool out. |
| `ATK-ARAZZO` | 4 | A workflow document stays within the limits of the library, and is refused with its own error. |
| `ATK-SERIALIZE` | 5 | Building a request costs what its input and its tool hold. |
| `ATK-REQUEST` | 5 | An input changes neither the host nor a credential of a request. A document changes neither the host an application sets with `baseUrl` nor a header the client writes. |
| `ATK-CREDENTIAL` | 5 | A credential that is needed and missing is reported, and one that cannot be sent is refused. |
| `ATK-MESSAGE` | 6 | An error names the parameter and never its value. |
| `ATK-ESCAPE` | 6 | Text of a document in a message or a path shows every character it holds, and none that a terminal obeys. |
| `ATK-CODE` | 6 | Generated TypeScript shows a reader the text it holds. |

## Rules for changing the library

1. **A fix comes with its test.** Write the test first and watch it fail against the unfixed code, then fix. A test that passes before the fix is not testing the fix.
2. **Test the layer that owns the property.** A limit in the generator is not a limit in an exported function: assert the property on every entry point that does the work.
3. **Put the test in its category.** A new class of weakness gets a new `ATK-<CODE>` and a row in the table above.
4. **Prefer invariants to exploits.** A test that states what a secure library answers keeps working as a regression test after the particular path is closed.
5. **Cover the breadth, not the one spelling that was reported:** every version, every format and every entry point the invariant applies to.
6. **A test that holds an attempt goes to the submodule,** never to `src/`, `e2e/` or `examples/`. Commit there first, then move the submodule entry in the same pull request as the change it tests (`git add security-tests`). Nothing from the submodule is quoted in a public place.
7. **An invariant that does not hold yet is still a test.** It runs as an expected failure and reports itself the moment it starts passing. Which invariants are open is recorded in the private repository, not here.
