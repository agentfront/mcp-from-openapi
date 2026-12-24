/** Runs the example as its README does: from the command line, with the built package. */
import { spawnSync } from 'child_process';
import { join } from 'path';
import { fixturePath } from '../../e2e/helpers/fixtures';

const run = (...args: string[]) =>
  spawnSync(process.execPath, [join(__dirname, 'example.mjs'), ...args], { encoding: 'utf8' });

describe('example: score', () => {
  it('prints the score, what to fix first and the tools that need it most', () => {
    const { status, stdout } = run(fixturePath('petstore-3.0.yaml'));

    expect(status).toBe(0);
    expect(stdout).toContain('87 of 100, grade B: 19 tool(s), about 2343 tokens\n  discovery  96\n');
    expect(stdout).toContain('What to fix first:\n  +5 missing-error-schema, 19 tool(s)\n');
    expect(stdout).toContain('  75 deletePet, DELETE /pet/{petId} (/paths/~1pet~1{petId}/delete)\n    -10 The agent has to fill in a credential itself: api_key.\n');
  });

  it('says first what concerns the whole API', () => {
    const { stdout } = run(fixturePath('github-trimmed-3.0.json'));

    expect(stdout).toContain('78 tool(s) take about');
    expect(stdout.indexOf('Load only the tools a task needs')).toBeLessThan(stdout.indexOf('What to fix first:'));
  });

  it('fails a build when the score is below the minimum', () => {
    expect(run(fixturePath('petstore-3.0.yaml'), '87').status).toBe(0);

    const { status, stderr } = run(fixturePath('petstore-3.0.yaml'), '88');
    expect(status).toBe(1);
    expect(stderr).toContain('The score is below 88.');
  });

  it('loads a URL with the checks of fromURL', () => {
    expect(run('http://127.0.0.1/openapi.json').stderr).toContain('Host "127.0.0.1" maps to a blocked internal address');
  });

  it('says how it is used when the spec is missing or the minimum is no number', () => {
    const usage = { status: 2, stderr: 'Usage: node example.mjs <file or URL> [minimum score]\n' };
    expect(run()).toMatchObject(usage);
    expect(run(fixturePath('petstore-3.0.yaml'), '9O')).toMatchObject(usage);
  });
});
