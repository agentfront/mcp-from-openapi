#!/usr/bin/env node
/**
 * Runs the security tests against this working tree.
 *
 * The tests are not in this repository. They live in a private one, which this repository includes
 * as the git submodule `security-tests`: documents and requests written to get past a check are kept
 * out of public view. Maintainers check it out with `git submodule update --init security-tests`.
 *
 *   yarn test:security                       every security spec
 *   node scripts/security-tests.mjs -- -t 'ATK-SCHEMA'   with Jest arguments
 *
 *   --summary      print totals only (see below)
 *   --if-present   exit with 0 instead of 2 where the submodule is not checked out
 *
 * --summary is for logs that are public, such as the CI of this repository. Nothing a test prints
 * reaches the output: Jest runs as a child process whose output is discarded, and reports through a
 * result file. What is printed is a count. No name, no document, no value, no path.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootRequire = createRequire(path.join(root, 'package.json'));
const project = rootRequire('./package.json').name;
const specs = path.join(root, 'security-tests', 'specs', project);

const argv = process.argv.slice(2);
const separator = argv.indexOf('--');
const own = separator < 0 ? argv : argv.slice(0, separator);
const forwarded = separator < 0 ? [] : argv.slice(separator + 1);
const summary = own.includes('--summary');
const optional = own.includes('--if-present');

const say = (line) => process.stdout.write(`${line}\n`);

const unknown = own.filter((argument) => argument !== '--summary' && argument !== '--if-present');
if (unknown.length > 0) {
  console.error(`Unknown argument ${unknown.join(' ')}: arguments for Jest go after "--"`);
  process.exit(2);
}

const holdsSpecs = (directory) =>
  existsSync(directory) &&
  readdirSync(directory, { withFileTypes: true }).some((entry) =>
    entry.isDirectory() ? holdsSpecs(path.join(directory, entry.name)) : entry.name.endsWith('.spec.ts'),
  );

if (!holdsSpecs(specs)) {
  console.error(
    'The security tests are not checked out.\n\n' +
      'They live in a private repository (agentfront/mcp-from-openapi-security-tests), included here\n' +
      'as the git submodule `security-tests`. With access to it:\n\n' +
      '  git submodule update --init security-tests\n',
  );
  process.exit(optional ? 0 : 2);
}

function readReport(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

const scratch = path.join(root, 'tmp', 'security-tests');
mkdirSync(scratch, { recursive: true });
// Named by this process, so two runs at once do not read each other's result
const report = path.join(scratch, `report-${process.pid}.json`);
const args = [
  rootRequire.resolve('jest/bin/jest'),
  '--config',
  path.join(root, 'jest.security.config.js'),
  // The counts are read in both modes: an exit code of 0 also means "nothing failed because nothing
  // ran" (every test skipped, or a name filter that matches none).
  '--json',
  '--outputFile',
  report,
];
if (summary) args.push('--silent');

const { status } = spawnSync(process.execPath, [...args, ...forwarded], {
  cwd: root,
  stdio: summary ? 'ignore' : 'inherit',
});
const result = readReport(report);
rmSync(report, { force: true });

let failed = status !== 0;
if (!result || typeof result.numTotalTestSuites !== 'number') {
  say(`security tests: the run did not produce a result (exit code ${status})`);
  failed = true;
} else {
  if (summary) {
    say(
      `security tests: ${result.numPassedTestSuites} of ${result.numTotalTestSuites} suites passed; ` +
        `${result.numTotalTests} tests: ${result.numPassedTests} passed, ${result.numFailedTests} failed, ` +
        `${result.numPendingTests + (result.numTodoTests ?? 0)} skipped`,
    );
  }
  if (result.numFailedTestSuites > 0 || result.numFailedTests > 0) failed = true;
  // A run in which no test passed has checked nothing, whatever its exit code
  if (!(result.numPassedTests > 0)) {
    say('security tests: no test passed');
    failed = true;
  }
}

if (summary && failed) {
  say(
    'Details are not written to this log. Run it locally with the private submodule checked out:\n' +
      '  git submodule update --init security-tests && yarn test:security',
  );
}
process.exit(failed ? 1 : 0);
