/**
 * Score: can an agent use this API?
 *
 * Prints how well an agent can use the tools of a spec, what to fix first and
 * which tools need it most. Give a minimum to exit with 1 below it, in CI (2
 * is for a spec it cannot read):
 *
 *   node example.mjs ./openapi.yaml
 *   node example.mjs https://petstore3.swagger.io/api/v3/openapi.json 80
 */
import { OpenAPIToolGenerator } from 'mcp-from-openapi';

// The library escapes what a terminal obeys. A CI runner also obeys `##[command]` or `##vso[command]`, anywhere in a line
for (const method of ['log', 'warn', 'error']) {
  const print = console[method];
  console[method] = (...texts) => print(...texts.map((text) => String(text).replace(/##(?=\w*\[)/g, '## ')));
}

const [source, minimum = '0'] = process.argv.slice(2);
// An empty minimum, from a variable a CI job does not set, must not count as 0
if (source === undefined || !/^(100|\d{1,2})$/.test(minimum)) {
  console.error('Usage: node example.mjs <file or URL> [minimum score, 0 to 100]');
  process.exit(2);
}

const load = /^https?:\/\//i.test(source) ? 'fromURL' : 'fromFile';
const report = await OpenAPIToolGenerator[load](source)
  // Pass the options you generate with: they change the tools, and so the score
  .then((generator) => generator.score())
  .catch((error) => {
    // Not the error itself: its cause quotes the spec as it is, with what a terminal or a CI log obeys
    console.error(error.message);
    process.exit(2);
  });

const { score, grade, toolCount, tokens, categories, issues, fixes, tools } = report;
console.log(`${score} of 100, grade ${grade}: ${toolCount} tool(s), about ${tokens} tokens`);
for (const [category, points] of Object.entries(categories)) console.log(`  ${category.padEnd(10)} ${points}`);

for (const { message, hint } of issues) console.log(`\n${message}\n  ${hint}`);

if (fixes.length > 0) console.log('\nWhat to fix first:');
for (const { code, tools: affected, gain, hint } of fixes.slice(0, 5)) {
  console.log(`  +${gain} ${code}, ${affected} tool(s)\n    ${hint}`);
}

const weakest = tools.filter((tool) => tool.issues.length > 0).sort((a, b) => a.score - b.score);
if (weakest.length > 0) console.log('\nThe tools that need it most:');
for (const { name, pointer, score, issues } of weakest.slice(0, 5)) {
  // Not `path`: it is as the spec has it, and could hold what a terminal or a CI log obeys
  console.log(`  ${score} ${name ?? 'no tool'} (${pointer})`);
  for (const { points, message } of issues) console.log(`    -${points} ${message}`);
}

if (score < Number(minimum)) {
  console.error(`\nThe score is below ${minimum}.`);
  process.exit(1);
}
