/**
 * Score: can an agent use this API?
 *
 * Prints how well an agent can use the tools of a spec, what to fix first and
 * which tools need it most. Give a minimum to exit with 1 below it, in CI:
 *
 *   node example.mjs ./openapi.yaml
 *   node example.mjs https://petstore3.swagger.io/api/v3/openapi.json 80
 */
import { OpenAPIToolGenerator } from 'mcp-from-openapi';

const [source, minimum = '0'] = process.argv.slice(2);
if (source === undefined || Number.isNaN(Number(minimum))) {
  console.error('Usage: node example.mjs <file or URL> [minimum score]');
  process.exit(2);
}

const generator = /^https?:\/\//.test(source)
  ? await OpenAPIToolGenerator.fromURL(source)
  : await OpenAPIToolGenerator.fromFile(source);

// Pass the options you generate with: they change the tools, and so the score
const report = await generator.score();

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
for (const { name, method, path, pointer, score, issues } of weakest.slice(0, 5)) {
  console.log(`  ${score} ${name ?? 'no tool'}, ${method.toUpperCase()} ${path} (${pointer})`);
  for (const { points, message } of issues) console.log(`    -${points} ${message}`);
}

if (score < Number(minimum)) {
  console.error(`\nThe score is below ${minimum}.`);
  process.exit(1);
}
