import dns from 'node:dns';
import * as httpMod from 'node:http';
import * as httpsMod from 'node:https';
import { createLoopbackServer, type LoopbackHandler } from './helpers/loopback';
import {
  assertUrlSafe,
  safeFetch,
  safeFetchWithFinalUrl,
  isBlockedAddress,
  isBlockedHostname,
  decodeIpv4MappedIpv6,
  normalizeSsrfOptions,
  normalizeHostname,
  blockListIncludes,
  defaultLookup,
  makePinnedLookup,
  pickHttpModule,
  nodePinnedTransport,
  SsrfResolverUnavailableError,
  type ResolvedSsrfOptions,
  type ResolvedAddress,
  type NodeHttpModules,
  type SafeFetchOptions,
} from '../ssrf';
import { SsrfError } from '../errors';

const OPEN: ResolvedSsrfOptions = { allowedHosts: [], blockedHosts: [], allowInternalIPs: false };

const lookupTo = (...addresses: string[]) => {
  return jest.fn(async (): Promise<ResolvedAddress[]> => addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));
};

interface MockRes {
  status?: number;
  ok?: boolean;
  location?: string;
  body?: string;
}
const mockResponse = (r: MockRes) =>
  ({
    status: r.status,
    ok: r.ok ?? (typeof r.status === 'number' ? r.status >= 200 && r.status < 300 : true),
    headers: { get: (k: string) => (k.toLowerCase() === 'location' ? r.location ?? null : null) },
    text: async () => r.body ?? '',
  }) as unknown as Response;

// A shared real HTTP server on loopback, used by the connection-pinning tests.
let serverPort: number;
let serverHandler: LoopbackHandler = (_req, res) => {
  res.writeHead(200);
  res.end('default');
};
const loopback = createLoopbackServer(() => serverHandler);

beforeAll(async () => {
  const baseUrl = await loopback.listen();
  serverPort = Number(new URL(baseUrl).port);
});

afterAll(async () => {
  await loopback.close();
});

beforeEach(() => {
  loopback.reset();
});

describe('ssrf: isBlockedAddress (IP literal ranges)', () => {
  it.each([
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '168.63.129.16', // Azure's service for its virtual machines
    '100.64.0.1', // CGNAT
    '0.0.0.0',
    '192.0.0.1', // 192.0.0.0/24 IETF protocol assignments
    '198.18.0.1', // benchmarking
    '198.19.255.1', // benchmarking (upper half of 198.18.0.0/15)
    '224.0.0.1', // multicast
    '255.255.255.255',
  ])('blocks internal/reserved IPv4 %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.0.1', '172.32.0.1', '100.63.0.1', '100.128.0.1', '192.0.1.1', '198.20.0.1'])(
    'allows public IPv4 %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );

  it.each(['::1', '[::1]', '::', 'fd00::1', 'fc00::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1'])('blocks internal IPv6 %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['2606:4700:4700::1111', '[2001:4860:4860::8888]'])('allows public IPv6 %s', (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it('blocks IPv4-mapped IPv6 (dotted and hex) to loopback/metadata', () => {
    expect(isBlockedAddress('[::ffff:127.0.0.1]')).toBe(true);
    expect(isBlockedAddress('[::ffff:7f00:1]')).toBe(true); // hex form of 127.0.0.1
    expect(isBlockedAddress('[::ffff:169.254.169.254]')).toBe(true);
    expect(isBlockedAddress('[::ffff:a9fe:a9fe]')).toBe(true); // hex form of 169.254.169.254
  });

  it.each([
    '::127.0.0.1', // IPv4-compatible (deprecated)
    '[::7f00:1]', // IPv4-compatible, as new URL() spells it
    '::ffff:0:127.0.0.1', // IPv4-translated (SIIT)
    '::ffff:0:a00:1',
    '64:ff9b::127.0.0.1', // NAT64 well-known prefix (RFC 6052)
    '[64:ff9b::a9fe:a9fe]', // NAT64 → 169.254.169.254
    '64:ff9b::a00:1', // NAT64 → 10.0.0.1
    '64:ff9b:1::808:808', // local-use NAT64 prefix (RFC 8215): never global
    '2002:7f00:1::1', // 6to4 → 127.0.0.1
    '2002:a9fe:a9fe::', // 6to4 → 169.254.169.254
    '2002:c0a8:101::1', // 6to4 → 192.168.1.1
    '0:0:0:0:0:0:0:1', // uncompressed loopback
    '0:0:0:0:0:ffff:7f00:1', // uncompressed IPv4-mapped loopback
  ])('blocks IPv6 transition form %s that embeds a non-public IPv4', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    'fd00::ffff:808:808', // ULA
    'fe80::ffff:808:808', // link-local
    '2002:a00:1::ffff:808:808', // 6to4 → 10.0.0.1
  ])('blocks %s even though its ::ffff: tail spells a public IPv4', (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['64:ff9b::808:808', '2002:808:808::1', '::ffff:0:808:808', '[64:ff9b::1.1.1.1]'])(
    'allows IPv6 transition form %s that embeds a public IPv4',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );

  it.each(['1::2::3', '1:2:3', '1:2:3:4:5:6:7:8::', 'g::1', '::ffff:999.1.1.1'])(
    'returns false for malformed IPv6 %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );

  it('returns false for non-IP hostnames', () => {
    expect(isBlockedAddress('example.com')).toBe(false);
    expect(isBlockedAddress('127.0.0.1.nip.io')).toBe(false); // string is not an IP literal
    expect(isBlockedAddress('256.1.1.1')).toBe(false); // octet out of range -> not a valid IPv4 literal
  });
});

describe('ssrf: an IPv4 address in a Teredo or ISATAP address', () => {
  it.each([
    ['2001:0:4136:e378:8000:63bf:80ff:fffe', true], // Teredo: the address of the client, inverted
    ['2001:0:a00:1:8000:63bf:f7f7:f7f7', true], // that of its server
    ['2001:0:808:808:8000:63bf:f7f7:f7f7', false],
    ['2001:1::80ff:fffe', false], // no Teredo address
    ['2606:4700::5efe:10.0.0.1', true], // ISATAP
    ['2606:4700::200:5efe:10.0.0.1', true],
    ['2606:4700::5efe:8.8.8.8', false],
    ['2606:4700::1:5efe:10.0.0.1', false], // no ISATAP address
  ])('%s is internal: %p', (address, isInternal) => {
    expect(isBlockedAddress(address)).toBe(isInternal);
  });

  it('is the one a block list names', () => {
    expect(blockListIncludes(['8.8.8.8'], '[2001:0:101:101:0:0:f7f7:f7f7]')).toBe(true);
    expect(blockListIncludes(['8.8.8.8'], '[2606:4700::5efe:808:808]')).toBe(true);
    expect(blockListIncludes(['1.1.1.1'], '[2001:0:101:101:0:0:f7f7:f7f7]')).toBe(false);
  });
});

describe('ssrf: options of another type', () => {
  it.each([
    [{ allowedHosts: new Set(['a.example']) }, 'ssrf.allowedHosts must be a list of strings, found an object'],
    [{ blockedHosts: 'a.example' }, 'ssrf.blockedHosts must be a list of strings, found "a.example"'],
    [{ allowedHosts: ['a.example', 5] }, 'ssrf.allowedHosts must be a list of strings, found an array'],
    [{ allowInternalIPs: 'false' }, 'ssrf.allowInternalIPs must be a boolean, found "false"'],
  ])('%j is refused', async (option, message) => {
    const ssrf = { ...OPEN, ...option } as unknown as ResolvedSsrfOptions;
    await expect(assertUrlSafe('https://93.184.216.34/', ssrf)).rejects.toMatchObject({ name: 'LoadError', message });
  });

  it('is not one that is absent', async () => {
    const ssrf = { ...OPEN, allowInternalIPs: null } as unknown as ResolvedSsrfOptions;
    await expect(assertUrlSafe('https://93.184.216.34/', ssrf)).resolves.toEqual([]);
  });
});

describe('ssrf: decodeIpv4MappedIpv6', () => {
  it('decodes dotted and hex mapped forms', () => {
    expect(decodeIpv4MappedIpv6('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(decodeIpv4MappedIpv6('[::ffff:7f00:1]')).toBe('127.0.0.1');
    expect(decodeIpv4MappedIpv6('::ffff:a9fe:a9fe')).toBe('169.254.169.254');
  });
  it('returns null for non-mapped hosts', () => {
    expect(decodeIpv4MappedIpv6('::1')).toBeNull();
    expect(decodeIpv4MappedIpv6('example.com')).toBeNull();
  });
  it('returns null when the ::ffff: marker is present but the tail is not an IPv4', () => {
    expect(decodeIpv4MappedIpv6('::ffff:not-an-ip')).toBeNull();
    expect(decodeIpv4MappedIpv6('[::ffff:xyz]')).toBeNull();
  });
});

describe('ssrf: isBlockedHostname', () => {
  it('blocks known internal names + literal IPs by default', () => {
    expect(isBlockedHostname('localhost', OPEN)).toBe(true);
    expect(isBlockedHostname('metadata.google.internal', OPEN)).toBe(true);
    expect(isBlockedHostname('127.0.0.1', OPEN)).toBe(true);
    expect(isBlockedHostname('api.example.com', OPEN)).toBe(false);
  });
  it('honors blockedHosts and allowInternalIPs', () => {
    expect(isBlockedHostname('api.example.com', { ...OPEN, blockedHosts: ['api.example.com'] })).toBe(true);
    // allowInternalIPs disables built-in ranges but still honors explicit blockedHosts
    expect(isBlockedHostname('127.0.0.1', { ...OPEN, allowInternalIPs: true })).toBe(false);
    expect(isBlockedHostname('127.0.0.1', { ...OPEN, allowInternalIPs: true, blockedHosts: ['127.0.0.1'] })).toBe(true);
  });
  it.each([false, true])(
    'matches blockedHosts regardless of case, trailing root dots, or IPv6 brackets (allowInternalIPs=%s)',
    (allowInternalIPs) => {
      const cfg: ResolvedSsrfOptions = { ...OPEN, allowInternalIPs, blockedHosts: ['Internal.Corp.', '2001:db8::1'] };
      expect(isBlockedHostname('internal.corp', cfg)).toBe(true);
      expect(isBlockedHostname('internal.corp.', cfg)).toBe(true);
      expect(isBlockedHostname('INTERNAL.CORP..', cfg)).toBe(true);
      expect(isBlockedHostname('[2001:db8::1]', cfg)).toBe(true);
      expect(isBlockedHostname('public.example', cfg)).toBe(false);
    },
  );
  it('blocks the fully-qualified (trailing-dot) form of built-in internal names', () => {
    expect(isBlockedHostname('localhost.', OPEN)).toBe(true);
    expect(isBlockedHostname('metadata.google.internal.', OPEN)).toBe(true);
    expect(isBlockedHostname('[::1]', OPEN)).toBe(true);
  });
});

describe('ssrf: normalizeHostname / blockListIncludes', () => {
  it.each([
    ['Example.COM', 'example.com'],
    ['example.com.', 'example.com'],
    ['example.com..', 'example.com'],
    [' api.example.com ', 'api.example.com'],
    ['[::1]', '::1'],
    ['[2001:DB8::1]', '2001:db8::1'],
    ['a..b', 'a..b'],
    ['...', ''],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeHostname(input)).toBe(expected);
  });

  it('compares the hostname and every entry in normalized form', () => {
    expect(blockListIncludes(['API.Example.com.'], 'api.example.com')).toBe(true);
    expect(blockListIncludes(['api.example.com'], 'api.example.com.')).toBe(true);
    expect(blockListIncludes(['::1'], '[::1]')).toBe(true);
    expect(blockListIncludes(['api.example.com'], 'api.example.org')).toBe(false);
    expect(blockListIncludes([], 'api.example.com')).toBe(false);
  });
});

describe('ssrf: normalizeSsrfOptions', () => {
  it('fills defaults', () => {
    expect(normalizeSsrfOptions(undefined)).toEqual({ allowedHosts: [], blockedHosts: [], allowInternalIPs: false });
    expect(normalizeSsrfOptions({ allowInternalIPs: true })).toEqual({
      allowedHosts: [],
      blockedHosts: [],
      allowInternalIPs: true,
    });
  });
});

describe('ssrf: assertUrlSafe', () => {
  it('rejects non-http(s) protocols', async () => {
    await expect(assertUrlSafe('file:///etc/passwd', OPEN, lookupTo())).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('ftp://example.com/x', OPEN, lookupTo())).rejects.toThrow(SsrfError);
  });

  it('rejects literal internal IPs without resolving DNS', async () => {
    const lookup = lookupTo('8.8.8.8');
    await expect(assertUrlSafe('http://127.0.0.1/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('http://[::1]/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    expect(lookup).not.toHaveBeenCalled(); // literal IPs are decided synchronously
  });

  it('returns [] (nothing to pin) for a public literal IP', async () => {
    const lookup = lookupTo('8.8.8.8');
    await expect(assertUrlSafe('http://93.184.216.34/x', OPEN, lookup)).resolves.toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('returns [] for a public bracketed IPv6 literal (no DNS)', async () => {
    const lookup = lookupTo('::1');
    await expect(assertUrlSafe('http://[2606:4700:4700::1111]/x', OPEN, lookup)).resolves.toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects DNS names that resolve to internal addresses (nip.io class)', async () => {
    const lookup = lookupTo('127.0.0.1');
    await expect(assertUrlSafe('http://127.0.0.1.nip.io/schema.json', OPEN, lookup)).rejects.toThrow(SsrfError);
    expect(lookup).toHaveBeenCalledWith('127.0.0.1.nip.io');
  });

  it('rejects when ANY resolved address is internal (mixed records)', async () => {
    const lookup = lookupTo('93.184.216.34', '10.0.0.5');
    await expect(assertUrlSafe('http://rebind.example/x', OPEN, lookup)).rejects.toThrow(SsrfError);
  });

  it('returns the validated addresses (to pin) for public DNS names', async () => {
    const lookup = lookupTo('93.184.216.34');
    await expect(assertUrlSafe('https://api.example.com/openapi.json', OPEN, lookup)).resolves.toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
  });

  it('rejects a name that resolves to no address (fail closed)', async () => {
    const lookup = lookupTo(); // resolves to []
    await expect(assertUrlSafe('https://empty.example/x', OPEN, lookup)).rejects.toThrow(/did not resolve/i);
  });

  it('enforces allowedHosts allow-list', async () => {
    const cfg: ResolvedSsrfOptions = { ...OPEN, allowedHosts: ['api.example.com'] };
    await expect(assertUrlSafe('https://evil.example/x', cfg, lookupTo('93.184.216.34'))).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('https://api.example.com/x', cfg, lookupTo('93.184.216.34'))).resolves.toEqual([
      { address: '93.184.216.34', family: 4 },
    ]);
  });

  it('honors blockedHosts', async () => {
    const cfg: ResolvedSsrfOptions = { ...OPEN, blockedHosts: ['api.example.com'] };
    await expect(assertUrlSafe('https://api.example.com/x', cfg, lookupTo('93.184.216.34'))).rejects.toThrow(SsrfError);
  });

  it('allowInternalIPs bypasses range + DNS checks (no pinning)', async () => {
    const lookup = lookupTo('127.0.0.1');
    await expect(assertUrlSafe('http://localhost:3000/openapi.json', { ...OPEN, allowInternalIPs: true }, lookup)).resolves.toEqual([]);
    await expect(assertUrlSafe('http://127.0.0.1/x', { ...OPEN, allowInternalIPs: true }, lookup)).resolves.toEqual([]);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('allowInternalIPs still honors explicit blockedHosts', async () => {
    const cfg: ResolvedSsrfOptions = { ...OPEN, allowInternalIPs: true, blockedHosts: ['blocked.internal'] };
    await expect(assertUrlSafe('http://blocked.internal/x', cfg, lookupTo())).rejects.toThrow(SsrfError);
  });

  it.each([false, true])(
    'blockedHosts also blocks the trailing-dot (FQDN) form of the host (allowInternalIPs=%s)',
    async (allowInternalIPs) => {
      const cfg: ResolvedSsrfOptions = { ...OPEN, allowInternalIPs, blockedHosts: ['api.example.com'] };
      const lookup = lookupTo('93.184.216.34');
      await expect(assertUrlSafe('https://api.example.com./x', cfg, lookup)).rejects.toThrow(/blocked/);
      await expect(assertUrlSafe('https://API.example.com../x', cfg, lookup)).rejects.toThrow(/blocked/);
      expect(lookup).not.toHaveBeenCalled();
    },
  );

  it('matches allowedHosts / blockedHosts entries regardless of case or trailing dots', async () => {
    const lookup = lookupTo('93.184.216.34');
    const allow: ResolvedSsrfOptions = { ...OPEN, allowedHosts: ['API.Example.com.'] };
    await expect(assertUrlSafe('https://api.example.com/x', allow, lookup)).resolves.toHaveLength(1);
    await expect(assertUrlSafe('https://api.example.com./x', allow, lookup)).resolves.toHaveLength(1);
    await expect(assertUrlSafe('https://api.example.org/x', allow, lookup)).rejects.toThrow(/allowed-hosts/);

    const block: ResolvedSsrfOptions = { ...OPEN, allowInternalIPs: true, blockedHosts: ['Blocked.Internal.'] };
    await expect(assertUrlSafe('http://blocked.internal/x', block, lookup)).rejects.toThrow(/blocked/);
  });

  it('rejects the trailing-dot form of a built-in internal name before resolving it', async () => {
    const lookup = lookupTo('93.184.216.34'); // even if DNS lied, the name list decides first
    await expect(assertUrlSafe('http://localhost./x', OPEN, lookup)).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('http://metadata.google.internal./x', OPEN, lookup)).rejects.toThrow(SsrfError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects IPv6 literals that embed an internal IPv4 (NAT64 / 6to4 / IPv4-compatible)', async () => {
    const lookup = lookupTo('93.184.216.34');
    await expect(assertUrlSafe('http://[64:ff9b::169.254.169.254]/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('http://[2002:a00:1::1]/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('http://[::127.0.0.1]/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('http://[fd00::ffff:8.8.8.8]/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    await expect(assertUrlSafe('http://[2002:a00:1::ffff:808:808]/x', OPEN, lookup)).rejects.toThrow(SsrfError);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects DNS names that resolve to a NAT64 address embedding an internal IPv4', async () => {
    const lookup = lookupTo('64:ff9b::a00:5');
    await expect(assertUrlSafe('https://nat64.attacker.example/x', OPEN, lookup)).rejects.toThrow(
      'Host "nat64.attacker.example" resolves to a blocked internal address',
    );
  });

  it('fails CLOSED when the resolver errors (no silent fail-open)', async () => {
    const lookup = jest.fn(async () => {
      throw new Error('ENOTFOUND');
    });
    await expect(assertUrlSafe('https://does-not-exist.invalid/x', OPEN, lookup)).rejects.toThrow(SsrfError);
  });

  it('includes the resolver failure detail for a non-Error throw', async () => {
    const lookup = jest.fn(async () => {
      throw 'boom-string';
    });
    await expect(assertUrlSafe('https://weird.example/x', OPEN, lookup)).rejects.toThrow(/boom-string/);
  });

  it('is best-effort (returns []) when no resolver is available on the runtime', async () => {
    const lookup = jest.fn(async () => {
      throw new SsrfResolverUnavailableError('no resolver');
    });
    await expect(assertUrlSafe('https://edge.example/x', OPEN, lookup)).resolves.toEqual([]);
  });

  it('rejects invalid URLs', async () => {
    await expect(assertUrlSafe('not a url', OPEN, lookupTo())).rejects.toThrow(SsrfError);
  });
});

describe('ssrf: a URL with a user name and a password, in an error', () => {
  const refusalOf = (work: Promise<unknown>): Promise<SsrfError> =>
    work.then(
      () => Promise.reject(new Error('nothing was refused')),
      (error: SsrfError) => error,
    );
  const checked = (url: string, ssrf: Partial<ResolvedSsrfOptions> = {}, lookup = lookupTo('93.184.216.34')) =>
    refusalOf(assertUrlSafe(url, { ...OPEN, ...ssrf }, lookup));

  it.each<[string, string, string, Promise<SsrfError>]>([
    [
      'host-not-allowed',
      'h.test',
      '/x@1.json?...',
      checked('https://us3r:s3cr3t@h.test/x@1.json?api_key=s3cr3t', { allowedHosts: ['a.test'] }),
    ],
    ['host-blocked', 'h.test', '', checked('https://us3r:s3cr3t@h.test', { blockedHosts: ['h.test'] })],
    ['internal-address', '127.0.0.1', '/x', checked('https://us3r:s3cr3t@127.0.0.1/x')],
    ['dns-failed', 'h.test', '/x', checked('https://us3r:s3cr3t@h.test/x', {}, lookupTo())],
    [
      'dns-failed',
      'h.test',
      '/x',
      checked('https://us3r:s3cr3t@h.test/x', {}, jest.fn().mockRejectedValue(new Error('ENOTFOUND'))),
    ],
    ['host-blocked', 'h.test', '/x', checked('https://us3r:s3cr3t@h.test/x', { blockedHosts: ['93.184.216.34'] })],
    ['resolved-address', 'h.test', '/x', checked('https://us3r:s3cr3t@h.test/x', {}, lookupTo('10.0.0.1'))],
    [
      'too-many-redirects',
      'h.test',
      '/x',
      refusalOf(
        safeFetch('https://us3r:s3cr3t@h.test/x', {
          ssrf: OPEN,
          lookup: lookupTo('93.184.216.34'),
          fetchImpl: jest.fn(async () => mockResponse({ status: 302, location: '/x' })),
        }),
      ),
    ],
  ])('is shown without them: %s of %s', async (reason, host, rest, refusal) => {
    const { message, context } = await refusal;

    expect(message).not.toMatch(/us3r|s3cr3t/);
    expect(context).toEqual({ url: `https://***@${host}${rest}`, reason });
  });

  it('is shown without them, and without its query, when it is the target of a redirect', async () => {
    const error = await refusalOf(
      safeFetch('https://h.test/x', {
        ssrf: OPEN,
        lookup: lookupTo('93.184.216.34'),
        fetchImpl: jest.fn(async () =>
          mockResponse({ status: 302, location: 'https://us3r:s3cr3t@127.0.0.1/x?signature=s3cr3t' }),
        ),
      }),
    );

    expect(error.message).not.toMatch(/us3r|s3cr3t/);
    expect(error.context).toEqual({ url: 'https://***@127.0.0.1/x?...', reason: 'internal-address' });
  });

  it('is shown without them when the body is too large', async () => {
    const error = await refusalOf(
      safeFetch(`http://us3r:s3cr3t@127.0.0.1:${serverPort}/x`, {
        ssrf: { ...OPEN, allowInternalIPs: true },
        maxResponseBytes: 1,
      }),
    );

    expect(error.context).toEqual({ url: `http://***@127.0.0.1:${serverPort}/x`, reason: 'too-large' });
  });

  it.each([
    ['https://us3r:s3cr3t@/x?api_key=s3cr3t', 'https://***@/x?...', 'invalid-url'],
    ['https://us3r:s3cr3t@h.test:99999/x', 'https://***@h.test:99999/x', 'invalid-url'],
    // A `/` in the password ends the host for a URL parser, and it looks no further
    ['https://us3r:s3cr3t/s3cr3t@h.test/x', 'https://***@h.test/x', 'invalid-url'],
    ['https://us3r:s3cr3t@s3cr3t:s3cr3t/s3cr3t@h.test', 'https://***@h.test', 'invalid-url'],
    ['//us3r:s3cr3t@h.test/x', '//***@h.test/x', 'invalid-url'],
    ['us3r@corp.test:s3cr3t@h.test/x', '***@h.test/x', 'invalid-url'],
    // Without a scheme, the user name is read as one
    ['us3r:s3cr3t@h.test/x', '***@h.test/x', 'protocol'],
    ['ftp://us3r:s3cr3t@h.test/x', 'ftp://***@h.test/x', 'protocol'],
    // Nothing to hide
    ['https://h.test:99999/x', 'https://h.test:99999/x', 'invalid-url'],
    ['openapi.json', 'openapi.json', 'invalid-url'],
    ['file:///srv/openapi.json', 'file:///srv/openapi.json', 'protocol'],
  ])('%s is shown as %s when it is no URL to fetch', async (url, shown, reason) => {
    const { message, context } = await checked(url);

    expect(message).not.toMatch(/us3r|s3cr3t/);
    expect(message).toContain(reason === 'invalid-url' ? `Invalid spec URL: ${shown}` : 'Protocol "');
    expect(context).toEqual({ url: shown, reason });
  });
});

describe('ssrf: safeFetchWithFinalUrl', () => {
  it('reports the URL itself when there is no redirect', async () => {
    const fetchImpl = jest.fn(async () => mockResponse({ status: 200, body: '{}' }));
    const result = await safeFetchWithFinalUrl('https://api.example.com/openapi.json', {
      ssrf: OPEN,
      fetchImpl,
      lookup: lookupTo('93.184.216.34'),
    });
    expect(result.url).toBe('https://api.example.com/openapi.json');
    expect(result.response.status).toBe(200);
  });

  it('reports the last hop after redirects, relative ones resolved', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(mockResponse({ status: 301, location: 'https://cdn.example.com/v1/spec.json' }))
      .mockResolvedValueOnce(mockResponse({ status: 302, location: '../v2/./spec.json?x=1' }))
      .mockResolvedValueOnce(mockResponse({ status: 200, body: '{}' }));
    const result = await safeFetchWithFinalUrl('https://api.example.com/openapi.json', {
      ssrf: OPEN,
      fetchImpl,
      lookup: lookupTo('93.184.216.34'),
    });
    expect(result.url).toBe('https://cdn.example.com/v2/spec.json?x=1');
    expect(fetchImpl.mock.calls.map((call) => call[0])).toEqual([
      'https://api.example.com/openapi.json',
      'https://cdn.example.com/v1/spec.json',
      'https://cdn.example.com/v2/spec.json?x=1',
    ]);
  });

  it('reports the URL of a redirect it does not follow, or one without a location', async () => {
    const unfollowed = await safeFetchWithFinalUrl('https://api.example.com/a.json', {
      ssrf: OPEN,
      followRedirects: false,
      fetchImpl: jest.fn(async () => mockResponse({ status: 302, location: 'https://cdn.example.com/b.json' })),
      lookup: lookupTo('93.184.216.34'),
    });
    expect([unfollowed.url, unfollowed.response.status]).toEqual(['https://api.example.com/a.json', 302]);
    const noLocation = await safeFetchWithFinalUrl('https://api.example.com/a.json', {
      ssrf: OPEN,
      fetchImpl: jest.fn(async () => mockResponse({ status: 302 })),
      lookup: lookupTo('93.184.216.34'),
    });
    expect(noLocation.url).toBe('https://api.example.com/a.json');
  });

  it('reports the final hop over the pinned Node transport', async () => {
    const previous = serverHandler;
    serverHandler = (req, res) => {
      if (req.url === '/start') {
        res.writeHead(302, { location: '/end.json' });
        res.end();
      } else {
        res.writeHead(200);
        res.end('{}');
      }
    };
    try {
      const result = await safeFetchWithFinalUrl(`http://127.0.0.1:${serverPort}/start`, {
        ssrf: { ...OPEN, allowInternalIPs: true },
      });
      expect(result.url).toBe(`http://127.0.0.1:${serverPort}/end.json`);
      // A Node-built Response has no URL of its own
      expect(result.response.url).toBe('');
    } finally {
      serverHandler = previous;
    }
  });
});

describe('ssrf: safeFetch (fetch-transport path via injected fetchImpl)', () => {
  it('validates the initial URL before fetching', async () => {
    const fetchImpl = jest.fn();
    await expect(safeFetch('http://127.0.0.1/openapi.json', { ssrf: OPEN, fetchImpl, lookup: lookupTo() })).rejects.toThrow(SsrfError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('issues a manual-redirect GET with the provided headers', async () => {
    const fetchImpl = jest.fn(async () => mockResponse({ status: 200, body: '{}' }));
    await safeFetch('https://api.example.com/openapi.json', {
      ssrf: OPEN,
      headers: { 'X-Custom': 'v' },
      fetchImpl,
      lookup: lookupTo('93.184.216.34'),
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.com/openapi.json',
      expect.objectContaining({ redirect: 'manual', headers: { 'X-Custom': 'v' } }),
    );
  });

  describe('the body of the response', () => {
    const get = (response: unknown, options: Partial<SafeFetchOptions> = {}) => {
      const fetchImpl = (async () => response) as unknown as typeof fetch;
      return safeFetch('https://93.184.216.34/openapi.json', { ssrf: OPEN, fetchImpl, ...options });
    };

    it('is read up to maxResponseBytes', async () => {
      const response = new Response('{"ok":true}', { status: 404, statusText: 'None', headers: { 'x-a': 'b' } });
      Object.defineProperty(response, 'url', { value: 'https://93.184.216.34/openapi.json' });
      const read = await get(response, { maxResponseBytes: 11 });
      expect([read.status, read.statusText, read.ok, read.headers.get('x-a')]).toEqual([404, 'None', false, 'b']);
      expect(read.url).toBe('https://93.184.216.34/openapi.json');
      expect(await read.text()).toBe('{"ok":true}');
      const large = new Response('{"ok":true}');
      await expect(get(large, { maxResponseBytes: 10 })).rejects.toMatchObject({
        name: 'SsrfError',
        message: 'Response body exceeds 10 bytes',
        context: { reason: 'too-large', url: 'https://93.184.216.34/openapi.json' },
      });
    });

    it('has the time of the request, and is given up on after it', async () => {
      const cancel = jest.fn(async () => {
        throw new Error('cannot stop');
      });
      const pull = () => new Promise<void>(() => undefined);
      const body = new ReadableStream<Uint8Array>({ pull, cancel });
      await expect(get(new Response(body), { timeoutMs: 20 })).rejects.toMatchObject({ name: 'AbortError' });
      expect(cancel).toHaveBeenCalledTimes(1);
      const neverAnswers = (() => new Promise(() => undefined)) as typeof fetch;
      await expect(get(null, { timeoutMs: 20, fetchImpl: neverAnswers })).rejects.toMatchObject({ name: 'AbortError' });
    });

    it('is made of bytes: a piece of another type is an error', async () => {
      const start = (controller: ReadableStreamDefaultController) => {
        controller.enqueue('{"ok":true}');
        controller.close();
      };
      const body = new ReadableStream({ start });
      await expect(get(new Response(body))).rejects.toThrow(new TypeError('The body of the response holds a piece that is no Uint8Array'));
    });

    it('is taken from a fetch that gives no promise too', async () => {
      const other = { status: 200, text: async () => 'a' };
      const fetchImpl = (() => other) as unknown as typeof fetch;
      expect(await get(null, { fetchImpl })).toBe(other);
    });

    it('stays as it is if there is none, or it is no web stream', async () => {
      const empty = new Response(null, { status: 204 });
      expect(await get(empty)).toBe(empty);
      const other = { status: 200, body: { pipe: () => undefined } };
      expect(await get(other)).toBe(other);
    });
  });

  it('follows redirects and re-validates each hop', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(mockResponse({ status: 302, location: 'https://cdn.example.com/spec.json' }))
      .mockResolvedValueOnce(mockResponse({ status: 200, body: '{"ok":true}' }));
    const lookup = lookupTo('93.184.216.34');
    const res = await safeFetch('https://api.example.com/openapi.json', { ssrf: OPEN, fetchImpl, lookup });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // both hops resolved/validated
    expect(lookup).toHaveBeenCalledWith('api.example.com');
    expect(lookup).toHaveBeenCalledWith('cdn.example.com');
  });

  it('gives a name lookup no longer than the request, at any hop, and ignores what it says later', async () => {
    const late: Array<(error: Error) => void> = [];
    const slow = (slowHost: string) => (host: string) =>
      host === slowHost
        ? new Promise<ResolvedAddress[]>((_, reject) => late.push(reject))
        : Promise.resolve([{ address: '93.184.216.34', family: 4 }]);
    const fetchImpl = jest.fn(async () => mockResponse({ status: 302, location: 'https://slow.example.com/spec.json' }));
    const load = (url: string) =>
      safeFetch(url, { ssrf: OPEN, fetchImpl, lookup: slow('slow.example.com'), timeoutMs: 30 });

    await expect(load('https://slow.example.com/openapi.json')).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(load('https://api.example.com/openapi.json')).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    expect(late).toHaveLength(2);
    for (const reject of late) reject(new Error('the name server gave up'));
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('refuses a redirect to an internal target', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(mockResponse({ status: 302, location: 'http://169.254.169.254/latest/meta-data/' }));
    await expect(
      safeFetch('https://api.example.com/openapi.json', { ssrf: OPEN, fetchImpl, lookup: lookupTo('93.184.216.34') }),
    ).rejects.toThrow(SsrfError);
  });

  it('refuses a redirect to a DNS name that resolves internal', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(mockResponse({ status: 302, location: 'http://127.0.0.1.nip.io/spec.json' }));
    const lookup = jest.fn(async (host: string): Promise<ResolvedAddress[]> =>
      host === 'api.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }],
    );
    await expect(safeFetch('https://api.example.com/openapi.json', { ssrf: OPEN, fetchImpl, lookup })).rejects.toThrow(
      SsrfError,
    );
  });

  it('does not follow redirects when followRedirects=false (returns the 3xx)', async () => {
    const fetchImpl = jest.fn(async () => mockResponse({ status: 302, location: 'https://cdn.example.com/spec.json' }));
    const res = await safeFetch('https://api.example.com/openapi.json', {
      ssrf: OPEN,
      followRedirects: false,
      fetchImpl,
      lookup: lookupTo('93.184.216.34'),
    });
    expect(res.status).toBe(302);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns the response when a redirect has no Location header', async () => {
    const fetchImpl = jest.fn(async () => mockResponse({ status: 302 }));
    const res = await safeFetch('https://api.example.com/openapi.json', {
      ssrf: OPEN,
      fetchImpl,
      lookup: lookupTo('93.184.216.34'),
    });
    expect(res.status).toBe(302);
  });

  it('treats a response with a non-numeric status as non-redirect', async () => {
    const fetchImpl = jest.fn(async () => mockResponse({ body: 'ok' })); // status undefined
    const res = await safeFetch('https://api.example.com/openapi.json', {
      ssrf: OPEN,
      fetchImpl,
      lookup: lookupTo('93.184.216.34'),
    });
    expect(await res.text()).toBe('ok');
  });

  describe('caller headers across redirects', () => {
    const AUTH = { Authorization: 'Bearer SECRET-TOKEN', 'X-API-Key': 'SECRET-KEY' };
    const sentHeaders = (fetchImpl: jest.Mock) =>
      fetchImpl.mock.calls.map(([, init]: [string, RequestInit]) => init.headers);

    it('keeps caller headers on same-origin redirect hops', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(mockResponse({ status: 302, location: '/v2/openapi.json' }))
        .mockResolvedValueOnce(mockResponse({ status: 200, body: '{}' }));
      await safeFetch('https://api.example.com/openapi.json', {
        ssrf: OPEN,
        headers: AUTH,
        fetchImpl,
        lookup: lookupTo('93.184.216.34'),
      });
      expect(sentHeaders(fetchImpl)).toEqual([AUTH, AUTH]);
    });

    it.each([
      ['another host', 'https://cdn.example.com/spec.json'],
      ['another port', 'https://api.example.com:8443/spec.json'],
      ['a scheme downgrade', 'http://api.example.com/openapi.json'],
    ])('drops caller headers when a redirect leaves the origin (%s)', async (_label, location) => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(mockResponse({ status: 302, location }))
        .mockResolvedValueOnce(mockResponse({ status: 200, body: '{}' }));
      await safeFetch('https://api.example.com/openapi.json', {
        ssrf: OPEN,
        headers: AUTH,
        fetchImpl,
        lookup: lookupTo('93.184.216.34'),
      });
      expect(sentHeaders(fetchImpl)).toEqual([AUTH, undefined]);
    });

    it('never restores caller headers once the chain has left the origin', async () => {
      const fetchImpl = jest
        .fn()
        .mockResolvedValueOnce(mockResponse({ status: 302, location: 'https://cdn.example.com/spec.json' }))
        .mockResolvedValueOnce(mockResponse({ status: 302, location: 'https://api.example.com/openapi.json?again' }))
        .mockResolvedValueOnce(mockResponse({ status: 200, body: '{}' }));
      await safeFetch('https://api.example.com/openapi.json', {
        ssrf: OPEN,
        headers: AUTH,
        fetchImpl,
        lookup: lookupTo('93.184.216.34'),
      });
      expect(sentHeaders(fetchImpl)).toEqual([AUTH, undefined, undefined]);
    });
  });

  it('throws on redirect loops exceeding maxRedirects', async () => {
    const fetchImpl = jest.fn(async () => mockResponse({ status: 302, location: 'https://api.example.com/again' }));
    await expect(
      safeFetch('https://api.example.com/openapi.json', {
        ssrf: OPEN,
        maxRedirects: 2,
        fetchImpl,
        lookup: lookupTo('93.184.216.34'),
      }),
    ).rejects.toThrow(SsrfError);
  });
});

describe('ssrf: pickHttpModule', () => {
  const modules: NodeHttpModules = { http: httpMod, https: httpsMod };
  it('selects the https module for https: and http otherwise', () => {
    expect(pickHttpModule('https:', modules)).toBe(httpsMod);
    expect(pickHttpModule('http:', modules)).toBe(httpMod);
  });
});

describe('ssrf: makePinnedLookup (connection pin)', () => {
  const pinned: ResolvedAddress[] = [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:4700::1', family: 6 },
  ];

  const answered = () => new Promise((resolve) => process.nextTick(resolve));

  it('answers later, as dns.lookup does', async () => {
    const cb = jest.fn();
    makePinnedLookup(pinned)('ignored.example', { all: true }, cb);
    expect(cb).not.toHaveBeenCalled();
    await answered();
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it('returns all pinned addresses when options.all is set', async () => {
    const cb = jest.fn();
    makePinnedLookup(pinned)('ignored.example', { all: true }, cb);
    await answered();
    expect(cb).toHaveBeenCalledWith(null, [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1', family: 6 },
    ]);
  });

  it('returns the first pinned address when all is not set', async () => {
    const cb = jest.fn();
    makePinnedLookup(pinned)('ignored.example', {}, cb);
    await answered();
    expect(cb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });

  it('supports the (hostname, callback) two-arg form', async () => {
    const cb = jest.fn();
    makePinnedLookup(pinned)('ignored.example', cb);
    await answered();
    expect(cb).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });
});

describe('ssrf: defaultLookup', () => {
  it('resolves a hostname via node:dns', async () => {
    const addresses = await defaultLookup('localhost');
    expect(addresses.some((a) => a.address === '127.0.0.1' || a.address === '::1')).toBe(true);
  });
});

describe('ssrf: nodePinnedTransport (real server, connection pinning)', () => {
  const transport = nodePinnedTransport({ http: httpMod, https: httpsMod });
  const freshSignal = () => new AbortController().signal;

  it('pins the socket to the validated IP while preserving the Host header', async () => {
    serverHandler = (req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ host: req.headers.host }));
    };
    // The hostname does NOT resolve to our server; the pin forces the socket to
    // 127.0.0.1. This is the exact primitive the fix guarantees.
    const res = await transport(`http://internal.pinned.invalid:${serverPort}/spec`, {
      headers: { 'x-test': 'yes' },
      signal: freshSignal(),
      pinned: [{ address: '127.0.0.1', family: 4 }],
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(await res.text());
    expect(body.host).toBe(`internal.pinned.invalid:${serverPort}`);
    expect(loopback.requests[0].url).toBe('/spec');
    expect(loopback.requests[0].headers['x-test']).toBe('yes');
  });

  it('connects directly (no pin) to a literal-IP URL', async () => {
    serverHandler = (_req, res) => {
      res.writeHead(200);
      res.end('ok');
    };
    const res = await transport(`http://127.0.0.1:${serverPort}/x`, { signal: freshSignal(), pinned: [] });
    expect(await res.text()).toBe('ok');
  });

  it('returns a null-body Response for a 204', async () => {
    serverHandler = (_req, res) => {
      res.writeHead(204);
      res.end();
    };
    const res = await transport(`http://127.0.0.1:${serverPort}/x`, { signal: freshSignal(), pinned: [] });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe('');
  });

  it('surfaces multi-value (set-cookie) response headers', async () => {
    serverHandler = (_req, res) => {
      res.setHeader('set-cookie', ['a=1', 'b=2']);
      res.writeHead(200);
      res.end('x');
    };
    const res = await transport(`http://127.0.0.1:${serverPort}/x`, { signal: freshSignal(), pinned: [] });
    expect(res.headers.get('set-cookie')).toContain('a=1');
  });

  it('returns the raw 3xx without following it', async () => {
    serverHandler = (_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/next' });
      res.end();
    };
    const res = await transport(`http://127.0.0.1:${serverPort}/x`, { signal: freshSignal(), pinned: [] });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('http://127.0.0.1:1/next');
  });

  it('rejects on a connection error', async () => {
    await expect(transport('http://127.0.0.1:1/x', { signal: freshSignal(), pinned: [] })).rejects.toBeDefined();
  });

  it('aborts and rejects when the response body exceeds maxBytes', async () => {
    serverHandler = (_req, res) => {
      res.writeHead(200);
      res.end('x'.repeat(1000));
    };
    await expect(
      transport(`http://127.0.0.1:${serverPort}/big`, { signal: freshSignal(), pinned: [], maxBytes: 100 }),
    ).rejects.toThrow(SsrfError);
  });

  it('gives a body the server sends in many pieces, up to maxBytes', async () => {
    const pieces = Array.from({ length: 300 }, (_, index) => `${index},`);
    const body = pieces.join('');
    serverHandler = (_req, res) => {
      res.writeHead(200);
      for (const piece of pieces) res.write(piece);
      res.end();
    };
    const get = async (maxBytes: number) => {
      const url = `http://127.0.0.1:${serverPort}/pieces`;
      const response = await transport(url, { signal: freshSignal(), pinned: [], maxBytes });
      return response.text();
    };
    expect(await get(body.length)).toBe(body);
    await expect(get(body.length - 1)).rejects.toThrow(`Response body exceeds ${body.length - 1} bytes`);
  });

  it('never reuses a pooled keep-alive socket that was connected to another address', async () => {
    serverHandler = (_req, res) => {
      res.writeHead(200);
      res.end('internal');
    };
    const pooledOrigin = `http://pooled.pinned.invalid:${serverPort}`;
    await new Promise<void>((resolve, reject) => {
      httpMod
        .get(`${pooledOrigin}/warm`, { lookup: makePinnedLookup([{ address: '127.0.0.1', family: 4 }]) }, (res) => {
          res.resume();
          res.on('end', () => resolve());
        })
        .on('error', reject);
    });

    await expect(
      transport(`${pooledOrigin}/spec`, {
        signal: AbortSignal.timeout(300),
        pinned: [{ address: '203.0.113.7', family: 4 }],
      }),
    ).rejects.toBeDefined();
    expect(loopback.requests.map((request) => request.url)).toEqual(['/warm']);
  });
});

describe('ssrf: safeFetch over the Node transport (real server)', () => {
  it('loads over node:http even when globalThis.fetch is unavailable', async () => {
    serverHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    };
    const originalFetch = globalThis.fetch;
    (globalThis as { fetch?: typeof fetch }).fetch = undefined;
    try {
      const res = await safeFetch(`http://127.0.0.1:${serverPort}/spec`, {
        ssrf: { allowedHosts: [], blockedHosts: [], allowInternalIPs: true },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('{"ok":true}');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('sends caller headers to the spec origin but not to a cross-origin redirect target', async () => {
    const other = createLoopbackServer(() => (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const otherBase = await other.listen();
    serverHandler = (_req, res) => {
      res.writeHead(302, { location: `${otherBase}/spec.json` });
      res.end();
    };
    try {
      const res = await safeFetch(`http://127.0.0.1:${serverPort}/spec.json`, {
        ssrf: { ...OPEN, allowInternalIPs: true },
        headers: { Authorization: 'Bearer SECRET-TOKEN', 'X-API-Key': 'SECRET-KEY' },
      });
      expect(res.status).toBe(200);
      expect(loopback.requests[0].headers.authorization).toBe('Bearer SECRET-TOKEN');
      expect(other.requests).toHaveLength(1);
      expect(other.requests[0].headers.authorization).toBeUndefined();
      expect(other.requests[0].headers['x-api-key']).toBeUndefined();
    } finally {
      await other.close();
    }
  });

  it('dials the validated address instead of re-resolving the host at connect time (DNS rebinding)', async () => {
    const connectTimeLookup = jest
      .spyOn(dns, 'lookup')
      .mockImplementation(makePinnedLookup([{ address: '127.0.0.1', family: 4 }]) as unknown as typeof dns.lookup);
    try {
      await expect(
        safeFetch(`http://rebind.attacker.invalid:${serverPort}/openapi.json`, {
          ssrf: OPEN,
          lookup: lookupTo('203.0.113.7'),
          timeoutMs: 300,
        }),
      ).rejects.toBeDefined();
      expect(connectTimeLookup).not.toHaveBeenCalled();
      expect(loopback.requests).toHaveLength(0);
    } finally {
      connectTimeLookup.mockRestore();
    }
  });
});
