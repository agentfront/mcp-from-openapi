import { withUserAgent } from './helpers/user-agent';
import { byteLength, currentDirectory, isWindows, isWorkersRuntime } from '../runtime';

/** What `check` returns while `process` is `value` */
const withProcess = <T>(value: unknown, check: () => T): T => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'process') as PropertyDescriptor;
  Object.defineProperty(globalThis, 'process', { value, configurable: true, writable: true });
  try {
    return check();
  } finally {
    Object.defineProperty(globalThis, 'process', original);
  }
};

describe('runtime', () => {
  it('tells what Node knows', () => {
    expect(currentDirectory()).toBe(process.cwd());
    expect(isWindows()).toBe(process.platform === 'win32');
    expect(withProcess({ platform: 'win32' }, isWindows)).toBe(true);
  });

  it.each([
    ['no process, as in a browser', undefined],
    ['a process without a directory, as some bundlers add it', { env: {} }],
  ])('has the root as the directory with %s', (_name, value) => {
    expect(withProcess(value, () => [currentDirectory(), isWindows()])).toEqual(['/', false]);
  });

  it.each([
    ['Cloudflare-Workers', true],
    ['Node.js/24', false],
    [undefined, false],
  ])('knows Workers by the user agent: %s', async (userAgent, isWorkers) => {
    expect(await withUserAgent(userAgent, async () => isWorkersRuntime())).toBe(isWorkers);
  });

  it.each(['', 'text', 'é€😀', '\ud800'])('counts the bytes of %j as Node does', (text) => {
    expect(byteLength(text)).toBe(Buffer.byteLength(text));
    expect(byteLength(Buffer.from(text))).toBe(Buffer.byteLength(text));
  });
});
