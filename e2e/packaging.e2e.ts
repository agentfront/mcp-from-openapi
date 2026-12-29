/**
 * Packaging story: the BUILT artifacts work exactly as consumers see them.
 *
 * - CJS (`require('dist/index.js')`), ESM (`import('dist/esm/index.mjs')`),
 *   and in-process src produce identical tools from the same spec.
 * - The exports map resolves for both module systems when dist/ is mounted
 *   as an installed `node_modules/mcp-from-openapi` package (dist/package.json
 *   is the stripped publishable manifest).
 * - The declarations import nothing a consumer would have to install beyond
 *   the peer dependency (`zod`) and Node built-ins, reference only ES libs
 *   (never `dom`) and declare no ambient modules.
 * - `mcp-from-openapi/request` builds the requests of the main entry, in a
 *   bundle for the browser platform that is made without settings and runs
 *   without Node, and its types resolve in every module resolution.
 * - The main entry generates tools in a browser too, also from a document
 *   in several files. Its bundle leaves the Node modules out.
 *
 * Requires `yarn build` first — fails loudly otherwise.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createContext, runInContext } from 'vm';
import * as ts from 'typescript';
import { OpenAPIToolGenerator, buildHttpRequest, toSdkTool } from '../src';

const repoRoot = join(__dirname, '..');
const cjsPath = join(repoRoot, 'dist', 'index.js');
const esmPath = join(repoRoot, 'dist', 'esm', 'index.mjs');
const distDir = join(repoRoot, 'dist');

/** Bare specifiers the published declarations may import: the peer dependency and Node built-ins. */
const ALLOWED_DECLARATION_IMPORTS = ['zod/v4/core', 'node:http', 'node:https', 'openapi-spec'];

/**
 * What a declaration file asks of its consumer. Walks the syntax tree, so
 * text that only appears in comments (JSDoc `@example` blocks) is ignored.
 */
interface DeclarationScan {
  /**
   * Bare (non-relative) specifiers: `import`/`export ... from`,
   * `import x = require()`, `import('...')` type expressions and
   * `/// <reference types>` directives.
   */
  specifiers: string[];
  /** `/// <reference lib>` names. */
  libs: string[];
  /** Names declared by ambient `declare module '...'` blocks. */
  ambientModules: string[];
}

const scanDeclaration = (fileName: string, text: string): DeclarationScan => {
  const sourceFile = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022);
  const specifiers = sourceFile.typeReferenceDirectives.map((directive) => directive.fileName);
  const ambientModules: string[] = [];
  const addSpecifier = (node: ts.Node | undefined): void => {
    if (node && ts.isStringLiteral(node)) specifiers.push(node.text);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) addSpecifier(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) addSpecifier(node.expression);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) addSpecifier(node.argument.literal);
    else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) ambientModules.push(node.name.text);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return {
    specifiers: specifiers.filter((specifier) => !specifier.startsWith('.')),
    libs: sourceFile.libReferenceDirectives.map((directive) => directive.fileName),
    ambientModules,
  };
};

/** The build targets ES2022: `es5`, `es2015` ... `es2022` and their parts (`es2022.array`) are fine; `dom` is not. */
const isTargetedEsLib = (lib: string): boolean => {
  const match = /^es(\d+)(\.[a-z.]+)?$/i.exec(lib);
  return match !== null && Number(match[1]) <= 2022;
};

/** Scans every `dist/**\/*.d.ts`; keys are paths relative to dist/. */
const scanBuiltDeclarations = (): Map<string, DeclarationScan> => {
  const files = readdirSync(distDir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.d.ts'))
    .sort();
  return new Map(files.map((file) => [file, scanDeclaration(file, readFileSync(join(distDir, file), 'utf8'))]));
};

/** Groups `value -> files` pairs, one line per value, for failure messages. */
const groupByValue = (scans: Map<string, DeclarationScan>, pick: (scan: DeclarationScan) => string[]): string[] => {
  const files = new Map<string, Set<string>>();
  for (const [file, scan] of scans) {
    for (const value of pick(scan)) files.set(value, (files.get(value) ?? new Set()).add(file));
  }
  return [...files].map(([value, where]) => `${value} (in ${[...where].join(', ')})`);
};

const spec = {
  openapi: '3.0.0',
  info: { title: 'Packaging API', version: '1.0.0' },
  paths: {
    '/things/{id}': {
      get: {
        operationId: 'getThing',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'OK',
            content: {
              'application/json': { schema: { type: 'object', properties: { name: { type: 'string' } } } },
            },
          },
        },
      },
    },
  },
};

/**
 * Static consumer script — no string-built code (inputs arrive via env), so
 * there is nothing to sanitize. Loads the entry as CJS or ESM by extension.
 */
const CONSUMER_SCRIPT = `
const { pathToFileURL } = require('url');
const spec = JSON.parse(process.env.MCP_E2E_SPEC);
const entry = process.env.MCP_E2E_ENTRY;
const load = entry.endsWith('.mjs') ? import(pathToFileURL(entry).href) : Promise.resolve(require(entry));
load
  .then((mcp) => mcp.OpenAPIToolGenerator.fromJSON(spec))
  .then((generator) => generator.generateTools())
  .then((tools) => process.stdout.write(JSON.stringify(tools)))
  .catch((error) => { console.error(error); process.exit(1); });
`;

const runConsumer = (scriptPath: string, entry: string): string =>
  execFileSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    env: { ...process.env, MCP_E2E_ENTRY: entry, MCP_E2E_SPEC: JSON.stringify(spec) },
  });

/** Runs `check` in a new folder that has the built package installed */
const withInstalledPackage = (check: (consumerDir: string) => void): void => {
  const consumerDir = mkdtempSync(join(tmpdir(), 'mcp-e2e-request-'));
  try {
    mkdirSync(join(consumerDir, 'node_modules'));
    symlinkSync(distDir, join(consumerDir, 'node_modules', 'mcp-from-openapi'), 'dir');
    check(consumerDir);
  } finally {
    rmSync(consumerDir, { recursive: true, force: true });
  }
};

/** Bundles as a user of esbuild does who sets nothing but the platform. In a process of its own: esbuild refuses Jest's realm */
const BUNDLE_SCRIPT = `
const { buildSync } = require('esbuild');
const [entry, outfile] = process.argv.slice(1);
buildSync({ entryPoints: [entry], outfile, bundle: true, platform: 'browser', format: 'iife', globalName: 'bundle', logLevel: 'error' });
`;

/** The same for the main entry, which imports Node modules when it needs them: they are left out */
const MAIN_BUNDLE_SCRIPT = BUNDLE_SCRIPT.replace(
  `platform: 'browser',`,
  `platform: 'browser', external: ['node:*', 'fs', 'path', 'url'],`,
);

/** The globals of a browser or a worker this library uses; no `process`, `require` or `Buffer` */
const webGlobals = () => ({
  Blob,
  FormData,
  TextDecoder,
  TextEncoder,
  URL,
  URLSearchParams,
  crypto: globalThis.crypto,
});

describe('packaging: the main entry point in a browser', () => {
  const pets = {
    openapi: '3.1.0',
    info: { title: 'Pets', version: '1.0.0' },
    servers: [{ url: 'https://api.example.com' }],
    paths: {
      '/pets': {
        post: {
          operationId: 'addPet',
          requestBody: { content: { 'application/json': { schema: { $ref: 'https://docs.example.com/pet.json#/Pet' } } } },
          responses: { 204: { description: 'Added' } },
        },
      },
    },
  };
  const files: Record<string, unknown> = {
    'https://docs.example.com/pets.json': JSON.parse(JSON.stringify(pets).replace('https://docs.example.com/pet.json', 'pet.json')),
    'https://docs.example.com/pet.json': { Pet: { type: 'object', properties: { name: { type: 'string' } } } },
  };

  it.each([
    ['fromURL', `'https://docs.example.com/pets.json'`],
    ['fromJSON', JSON.stringify(pets)],
  ])('%s reads a document in several files', async (method, source) => {
    const bundled = mkdtempSync(join(tmpdir(), 'mcp-e2e-browser-'));
    try {
      const outfile = join(bundled, 'bundle.js');
      execFileSync(process.execPath, ['-e', MAIN_BUNDLE_SCRIPT, esmPath, outfile], { cwd: repoRoot, encoding: 'utf8' });
      const context = createContext({
        ...webGlobals(),
        AbortController,
        AbortSignal,
        Headers,
        Response,
        clearTimeout,
        queueMicrotask,
        setTimeout,
        fetch: async (url: string) => new Response(JSON.stringify(files[url])),
      });
      runInContext(readFileSync(outfile, 'utf8'), context);
      expect(runInContext('[typeof process, typeof Buffer].join()', context)).toBe('undefined,undefined');

      const tools = await (runInContext(
        `bundle.OpenAPIToolGenerator.${method}(${source}).then((generator) => generator.generateTools()).then(JSON.stringify)`,
        context,
      ) as Promise<string>);
      expect(JSON.parse(tools)).toMatchObject([
        { name: 'addPet', inputSchema: { properties: { name: { type: 'string' } } } },
      ]);
    } finally {
      rmSync(bundled, { recursive: true, force: true });
    }
  });
});

describe('packaging: the request entry point', () => {
  const load = async () => (await OpenAPIToolGenerator.fromJSON(spec)).generateTools();

  it.each(['import', 'require'])(
    'is bundled for a browser through %s without settings, and runs there',
    async (kind) => {
      const [tool] = await load();
      withInstalledPackage((consumerDir) => {
        const entry = join(consumerDir, 'entry.js');
        const outfile = join(consumerDir, 'bundle.js');
        writeFileSync(
          entry,
          kind === 'import'
            ? `export { buildHttpRequest, toSdkTool, RequestBuildError } from 'mcp-from-openapi/request';`
            : `module.exports = require('mcp-from-openapi/request');`,
        );
        execFileSync(process.execPath, ['-e', BUNDLE_SCRIPT, entry, outfile], { cwd: repoRoot, encoding: 'utf8' });

        const context = createContext({ ...webGlobals(), tool: JSON.stringify(tool) });
        runInContext(readFileSync(outfile, 'utf8'), context);
        const run = (code: string): unknown => JSON.parse(runInContext(`JSON.stringify(${code})`, context) as string);
        const options = { baseUrl: 'https://api.example.com' };

        expect(run(`bundle.buildHttpRequest(JSON.parse(tool), { id: 'a b' }, ${JSON.stringify(options)})`)).toEqual(
          JSON.parse(JSON.stringify(buildHttpRequest(tool, { id: 'a b' }, options))),
        );
        expect(run('bundle.toSdkTool(JSON.parse(tool))')).toEqual(JSON.parse(JSON.stringify(toSdkTool(tool))));
        expect(
          run(
            `(() => { try { bundle.buildHttpRequest(JSON.parse(tool), {}) } catch (e) { return e instanceof bundle.RequestBuildError } })()`,
          ),
        ).toBe(true);
      });
    },
  );

  it('exports the same from require and import', () => {
    withInstalledPackage((cwd) => {
      const names = `Object.keys(m).filter((name) => name !== 'default' && name !== 'module.exports').sort().join()`;
      const run = (...args: string[]) => execFileSync(process.execPath, args, { encoding: 'utf8', cwd });
      const cjs = run('-e', `const m = require('mcp-from-openapi/request'); process.stdout.write(${names})`);
      const esm = run(
        '--input-type=module',
        '-e',
        `import * as m from 'mcp-from-openapi/request'; process.stdout.write(${names})`,
      );
      expect(cjs).toBe('OpenAPIToolError,RequestBuildError,buildHttpRequest,toSdkTool');
      expect(esm).toBe(cjs);
    });
  });

  it.each([
    ['node10', ts.ModuleKind.CommonJS, ts.ModuleResolutionKind.Node10, 'consumer.ts'],
    ['node16, CommonJS', ts.ModuleKind.Node16, ts.ModuleResolutionKind.Node16, 'consumer.cts'],
    ['node16, ESM', ts.ModuleKind.Node16, ts.ModuleResolutionKind.Node16, 'consumer.mts'],
    ['bundler', ts.ModuleKind.ESNext, ts.ModuleResolutionKind.Bundler, 'consumer.ts'],
  ])('has types under %s', (_name, module, moduleResolution, file) => {
    withInstalledPackage((consumerDir) => {
      const consumer = join(consumerDir, file);
      writeFileSync(
        consumer,
        [
          `import { buildHttpRequest, toSdkTool, RequestBuildError } from 'mcp-from-openapi/request';`,
          `import type { BuiltHttpRequest, McpOpenAPITool, RequestBuildErrorCode } from 'mcp-from-openapi/request';`,
          `import type { McpOpenAPITool as MainTool } from 'mcp-from-openapi';`,
          `export const send = (tool: MainTool): BuiltHttpRequest => buildHttpRequest(tool, {});`,
          `export const name = (tool: McpOpenAPITool): string => toSdkTool(tool)[0];`,
          `export const refused = (error: unknown): boolean => error instanceof RequestBuildError;`,
          `export const codeOf = (error: RequestBuildError): RequestBuildErrorCode => error.code;`,
          `// @ts-expect-error a tool is no text: the types are read, not \`any\``,
          `buildHttpRequest('tool', {});`,
        ].join('\n'),
      );
      const program = ts.createProgram([consumer], {
        module,
        moduleResolution,
        target: ts.ScriptTarget.ES2022,
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
        types: [],
        strict: true,
        skipLibCheck: true,
        noEmit: true,
      });
      const problems = ts
        .getPreEmitDiagnostics(program)
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, ' '));
      expect(problems).toEqual([]);
    });
  });
});

describe('packaging: built artifacts', () => {
  beforeAll(() => {
    if (!existsSync(cjsPath) || !existsSync(esmPath)) {
      throw new Error('dist/ not found — run "yarn build" before "yarn test:e2e"');
    }
  });

  it('produces identical tools from CJS, ESM, and source entrypoints', async () => {
    const inProcess = await (await OpenAPIToolGenerator.fromJSON(spec)).generateTools();

    const scriptDir = mkdtempSync(join(tmpdir(), 'mcp-e2e-consumer-'));
    try {
      const scriptPath = join(scriptDir, 'consumer.cjs');
      writeFileSync(scriptPath, CONSUMER_SCRIPT);
      const cjsOut = runConsumer(scriptPath, cjsPath);
      const esmOut = runConsumer(scriptPath, esmPath);

      expect(JSON.parse(cjsOut)).toEqual(JSON.parse(JSON.stringify(inProcess)));
      expect(JSON.parse(esmOut)).toEqual(JSON.parse(cjsOut));
    } finally {
      rmSync(scriptDir, { recursive: true, force: true });
    }
  });

  it('resolves the exports map for require and import consumers of the installed package', () => {
    const consumerDir = mkdtempSync(join(tmpdir(), 'mcp-e2e-'));
    try {
      mkdirSync(join(consumerDir, 'node_modules'));
      symlinkSync(join(repoRoot, 'dist'), join(consumerDir, 'node_modules', 'mcp-from-openapi'), 'dir');

      const cjs = execFileSync(
        process.execPath,
        ['-e', `const m = require('mcp-from-openapi'); process.stdout.write(typeof m.OpenAPIToolGenerator);`],
        { encoding: 'utf8', cwd: consumerDir },
      );
      expect(cjs).toBe('function');

      const esm = execFileSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import('mcp-from-openapi').then((m) => process.stdout.write(typeof m.OpenAPIToolGenerator));`,
        ],
        { encoding: 'utf8', cwd: consumerDir },
      );
      expect(esm).toBe('function');
    } finally {
      rmSync(consumerDir, { recursive: true, force: true });
    }
  });

  it('built declarations import nothing outside the allowlist', () => {
    const scans = scanBuiltDeclarations();
    expect([...scans.keys()]).toContain('index.d.ts');

    const unexpected = groupByValue(scans, (scan) =>
      scan.specifiers.filter((specifier) => !ALLOWED_DECLARATION_IMPORTS.includes(specifier)),
    );
    expect(unexpected).toEqual([]);
  });

  it('built declarations reference only ES libs and declare no ambient modules', () => {
    const scans = scanBuiltDeclarations();

    expect([
      ...groupByValue(scans, (scan) =>
        scan.libs.filter((lib) => !isTargetedEsLib(lib)).map((lib) => `reference lib="${lib}"`),
      ),
      ...groupByValue(scans, (scan) => scan.ambientModules.map((name) => `declare module '${name}'`)),
    ]).toEqual([]);
  });

  it('the declaration scan flags every kind of dependency it guards against', () => {
    const scan = scanDeclaration(
      'sample.d.ts',
      [
        '/// <reference lib="dom" />',
        '/// <reference lib="es2022.array" />',
        '/// <reference types="node" />',
        '/** @example import { ignored } from "in-a-comment"; */',
        "import type { A } from 'pkg-a';",
        "export type { B } from 'pkg-b';",
        "import C = require('pkg-c');",
        "export type D = import('pkg-d').D;",
        "export type E = typeof import('node:http');",
        "export * from './relative';",
        "declare module 'ambient' {}",
      ].join('\n'),
    );
    expect(scan.specifiers.sort()).toEqual(['node', 'node:http', 'pkg-a', 'pkg-b', 'pkg-c', 'pkg-d']);
    expect(scan.libs.filter((lib) => !isTargetedEsLib(lib))).toEqual(['dom']);
    expect(['es5', 'es2015.promise', 'es2022', 'es2023', 'esnext'].filter((lib) => !isTargetedEsLib(lib))).toEqual([
      'es2023',
      'esnext',
    ]);
    expect(scan.ambientModules).toEqual(['ambient']);
  });
});
