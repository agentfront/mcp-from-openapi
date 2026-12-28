/**
 * Score changes: did a change to this API make it better or worse for agents?
 *
 * Prints what is new, worse, solved and still open between two versions of a
 * spec, and exits with 1 when an issue is new or costs more than before, so a
 * CI job can keep those out without asking anybody to fix the old ones first
 * (2 is for a spec it cannot read):
 *
 *   git show origin/main:openapi.yaml > before.yaml
 *   node changes.mjs before.yaml openapi.yaml
 */
import { compareScores, OpenAPIToolGenerator } from 'mcp-from-openapi';

// The library escapes what a terminal obeys. A CI runner also obeys `##[command]` or `##vso[command]`, anywhere in a line
for (const method of ['log', 'warn', 'error']) {
  const print = console[method];
  console[method] = (...texts) => print(...texts.map((text) => String(text).replace(/##(?=\w*\[)/g, '## ')));
}

const files = process.argv.slice(2);
if (files.length !== 2) {
  console.error('Usage: node changes.mjs <spec before> <spec after>');
  process.exit(2);
}

// Both are scored here, by the same rules. Pass the options you generate with
const load = async (file) => (await OpenAPIToolGenerator.fromFile(file)).score();
const [before, after] = await Promise.all(files.map(load)).catch((error) => {
  // Not the error itself: its cause quotes the spec as it is, with what a terminal or a CI log obeys
  console.error(error.message);
  process.exit(2);
});

const { new: found, solved, open } = compareScores(before, after);
console.log(
  `${before.score} -> ${after.score} of 100: ${found.length} new, ${solved.length} solved, ${open.length} still open`,
);

// One tool can have more inputs without a type than before, say, under the code it already had
const worse = open.filter(({ points, pointsBefore }) => points > pointsBefore);
for (const [title, changes] of Object.entries({ New: found, Worse: worse, Solved: solved })) {
  if (changes.length > 0) console.log(`\n${title}:`);
  for (const { code, name, pointer, message, hint } of changes) {
    // Not `path`: it is as the spec has it, and could hold what a terminal or a CI log obeys
    console.log(`  ${code}, ${pointer === undefined ? 'the whole API' : `${name ?? 'no tool'} (${pointer})`}`);
    if (changes !== solved) console.log(`    ${message}\n    ${hint}`);
  }
}

if (found.length > 0 || worse.length > 0) process.exitCode = 1;
