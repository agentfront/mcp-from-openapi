/**
 * Corpus story: the survey of `scripts/spec-corpus` counts an operation without
 * a tool as explained only by a finding that says so. Reads `dist/`: run
 * `yarn build` first.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const SCRIPTS = join(__dirname, '../scripts/spec-corpus');

/** What the survey says of the operations of `document`, which stands in for one of its specs */
function survey(document: object): Record<string, unknown> {
  const { specs } = JSON.parse(readFileSync(join(SCRIPTS, 'sources.json'), 'utf8'));
  const spec = specs.find(({ file, tree }: { file?: string; tree?: object }) => file?.endsWith('.json') && !tree);
  const corpus = mkdtempSync(join(tmpdir(), 'spec-corpus-'));
  try {
    mkdirSync(dirname(join(corpus, spec.file)), { recursive: true });
    writeFileSync(join(corpus, spec.file), JSON.stringify(document));
    const { status, stderr } = spawnSync(
      process.execPath,
      [join(SCRIPTS, 'run.mjs'), '--slug', spec.slug, '--no-verify', '--no-build', '--no-report'],
      { encoding: 'utf8', env: { ...process.env, SPEC_CORPUS_DIR: corpus } },
    );
    expect({ status, stderr }).toEqual({ status: 0, stderr: expect.any(String) });
    const results = JSON.parse(readFileSync(join(corpus, 'results.json'), 'utf8'));
    return results.specs[spec.slug].attempts[0].result.operations;
  } finally {
    rmSync(corpus, { recursive: true, force: true });
  }
}

describe('story: the corpus survey explains each operation without a tool', () => {
  it('by a warning, not by the info that a schema beside it is recursive', () => {
    const responses = { 204: { description: 'None' } };
    const schema = { type: 'object', properties: { inner: { $ref: '#/paths/~1pets/get/parameters/0/schema' } } };
    const found = survey({
      openapi: '3.1.0',
      info: { title: 'Pets', version: '1' },
      servers: [{ url: 'http://127.0.0.1' }],
      components: { securitySchemes: { token: { type: 'http', scheme: 'bearer' } } },
      paths: {
        '/pets': {
          get: { operationId: 'listPets', parameters: [{ name: 'filter', in: 'query', schema }], responses },
          // Left out without a finding
          post: { operationId: 'addPet', 'x-mcp': false, responses },
        },
        // UNSATISFIABLE_SECURITY
        '/owners': { get: { operationId: 'listOwners', security: [{ login: [] }], responses } },
      },
    });
    expect(found).toMatchObject({ tools: 1, missing: 2, missingWithDiagnostic: 1, missingUnexplained: 1 });
    expect(found['missingUnexplainedSample']).toEqual(['post /pets']);
  });
});
