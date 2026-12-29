import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { SsrfError } from '../errors';
import { OpenAPIToolGenerator } from '../generator';
import type { LoadOptions } from '../types';
import { withUserAgent } from './helpers/user-agent';

const PETS = 'https://docs.example.com/pets.json';
const pets = {
  openapi: '3.1.0',
  info: { title: 'Pets', version: '1.0.0' },
  servers: [{ url: 'https://api.example.com' }],
  paths: {
    '/pets': {
      post: {
        operationId: 'addPet',
        requestBody: { content: { 'application/json': { schema: { $ref: 'pet.json#/Pet' } } } },
        responses: { 204: { description: 'Added' } },
      },
    },
  },
};
const pet = { Pet: { type: 'object', properties: { name: { type: 'string' } } } };

const ADDRESSES: Record<string, string> = {
  'docs.example.com': '93.184.216.34',
  'files.example.com': '93.184.216.35',
  'internal.example.com': '10.0.0.5',
};

const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } });
const json = (value: unknown) => () => new Response(JSON.stringify(value));

let answers: Record<string, () => Response | Promise<Response>>;
let fetchSpy: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  answers = { [PETS]: json(pets), 'https://docs.example.com/pet.json': json(pet) };
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => answers[String(url)]());
  const lookup = async (host: string) => {
    if (!ADDRESSES[host]) throw new Error(`queryA ENOTFOUND ${host}`);
    return [{ address: ADDRESSES[host], family: 4 }];
  };
  jest.spyOn(dns.promises, 'lookup').mockImplementation(lookup as unknown as typeof dns.promises.lookup);
  for (const module of [http, https]) {
    jest.spyOn(module, 'request').mockImplementation(() => {
      throw new Error('The options.lookup option is not implemented');
    });
  }
});

afterEach(() => {
  jest.restoreAllMocks();
});

const load = (url = PETS, options: LoadOptions = {}) =>
  withUserAgent('Cloudflare-Workers', async () => (await OpenAPIToolGenerator.fromURL(url, options)).generateTools());
const reasonOf = async (loading: Promise<unknown>) => {
  const error = await loading.catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(SsrfError);
  return (error as SsrfError).context?.['reason'];
};
const fetched = () => fetchSpy.mock.calls.map(([url]) => String(url));

describe('fromURL on Cloudflare Workers', () => {
  it('reads a document and the files its references lead to with fetch', async () => {
    expect(await load()).toMatchObject([{ name: 'addPet', inputSchema: { properties: { name: { type: 'string' } } } }]);
    expect(fetched()).toEqual([PETS, 'https://docs.example.com/pet.json']);
    expect(http.request).not.toHaveBeenCalled();
    expect(https.request).not.toHaveBeenCalled();
  });

  it.each<[string, string, LoadOptions['refResolution']]>([
    ['protocol', 'ftp://docs.example.com/pets.json', {}],
    ['host-not-allowed', PETS, { allowedHosts: ['files.example.com'] }],
    ['host-blocked', PETS, { blockedHosts: ['docs.example.com'] }],
    ['host-blocked', PETS, { blockedHosts: ['93.184.216.34'] }],
    ['internal-address', 'http://127.0.0.1/pets.json', {}],
    ['resolved-address', 'https://internal.example.com/pets.json', {}],
    ['dns-failed', 'https://gone.example.com/pets.json', {}],
  ])('refuses a URL before the request: %s, %s', async (reason, url, refResolution) => {
    expect(await reasonOf(load(url, { refResolution }))).toBe(reason);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('follows a redirect, and leaves the headers out at another host', async () => {
    answers[PETS] = redirectTo('https://files.example.com/pets.json');
    answers['https://files.example.com/pets.json'] = json({ ...pets, paths: {} });
    await load(PETS, { headers: { Authorization: 'Bearer docs' } });
    expect(fetchSpy.mock.calls.map(([url, init]) => [url, init?.redirect, init?.headers])).toEqual([
      [PETS, 'manual', { Authorization: 'Bearer docs' }],
      ['https://files.example.com/pets.json', 'manual', undefined],
    ]);
  });

  it.each([
    ['internal-address', 'http://169.254.169.254/latest'],
    ['resolved-address', 'https://internal.example.com/pets.json'],
    ['protocol', 'ftp://docs.example.com/pets.json'],
    ['too-many-redirects', PETS],
  ])('checks where a redirect leads: %s', async (reason, location) => {
    answers[PETS] = redirectTo(location);
    expect(await reasonOf(load())).toBe(reason);
    expect(new Set(fetched())).toEqual(new Set([PETS]));
  });

  it('checks a reference as it checks the document', async () => {
    answers[PETS] = () => new Response(JSON.stringify(pets).replace('pet.json', 'https://internal.example.com/pet.json'));
    await expect(load()).rejects.toMatchObject({ context: { rule: 'resolved-address' } });
    expect(fetched()).toEqual([PETS]);
  });

  it('holds the limits of size and time', async () => {
    answers[PETS] = () => new Response(' '.repeat(10 * 1024 * 1024 + 1));
    expect(await reasonOf(load())).toBe('too-large');
    answers[PETS] = () => new Promise(() => undefined);
    await expect(load(PETS, { timeout: 20 })).rejects.toThrow('no answer within 20 ms');
  });

  it('says that there is no fetch', async () => {
    const original = globalThis.fetch;
    (globalThis as { fetch?: typeof fetch }).fetch = undefined;
    try {
      expect(await reasonOf(load())).toBe('no-transport');
    } finally {
      globalThis.fetch = original;
    }
  });
});
