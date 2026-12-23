/**
 * User story: an API that accepts bytes, any JSON or a free form, and
 * documents its media types without a schema, as OpenAPI allows ("Content
 * transferred in binary (octet-stream) MAY omit `schema`"; `application/json:
 * {}` is "arbitrary JSON without constraints"). Each tool is called for real
 * and the bytes the loopback server received are compared with what was given.
 * One test is about the choice of a media type: JSON before XML, however the
 * document writes it.
 */
import { OpenAPIToolGenerator, buildHttpRequest } from '../src';
import { createLoopbackServer } from '../src/__tests__/helpers/loopback';
import { sendBuiltRequest } from './helpers/http';

describe('story: request bodies without a schema on the wire', () => {
  const loopback = createLoopbackServer(() => (_req, res) => {
    res.writeHead(204);
    res.end();
  });
  let baseUrl: string;
  beforeAll(async () => {
    baseUrl = await loopback.listen();
  });
  afterAll(() => loopback.close());
  beforeEach(() => loopback.reset());

  const toolFor = async (openapi: string, content: object, required = true, method = 'post') => {
    const generator = await OpenAPIToolGenerator.fromJSON({
      openapi,
      info: { title: 'Open bodies', version: '1.0.0' },
      servers: [{ url: baseUrl }],
      paths: { '/items': { [method]: { operationId: 'send', requestBody: { required, content }, responses: { '204': { description: 'OK' } } } } },
    });
    const [tool] = await generator.generateTools();
    expect(generator.getDiagnostics()).toEqual([]);
    return tool;
  };
  const send = async (openapi: string, content: object, body: unknown) => {
    await sendBuiltRequest(buildHttpRequest(await toolFor(openapi, content), { body }));
    const { headers, body: received } = loopback.requests.at(-1)!;
    return { contentType: String(headers['content-type']), received };
  };
  const BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

  describe.each(['3.0.4', '3.1.1', '3.2.0'])('OpenAPI %s', (openapi) => {
    it.each(['application/octet-stream', 'image/png', 'application/pdf'])('sends the bytes of %s untouched', async (contentType) => {
      const { contentType: sent, received } = await send(openapi, { [contentType]: {} }, BYTES);

      expect(sent).toBe(contentType);
      expect(received.equals(Buffer.from(BYTES))).toBe(true);
    });

    it.each([[{ a: [1, null] }], [[1, 'x']], ['text'], [7], [null]])('sends %j as JSON text for application/json', async (value) => {
      const { contentType, received } = await send(openapi, { 'application/json': {} }, value);

      expect(contentType).toBe('application/json');
      expect(received.toString()).toBe(JSON.stringify(value));
    });

    it('sends text and XML as they are given', async () => {
      expect((await send(openapi, { 'text/csv': {} }, 'a,b\r\n1,2')).received.toString()).toBe('a,b\r\n1,2');
      expect((await send(openapi, { 'application/xml': {} }, '<a/>')).received.toString()).toBe('<a/>');
    });

    it('sends the fields of a form', async () => {
      const form = await send(openapi, { 'application/x-www-form-urlencoded': {} }, { name: 'a b', tags: ['x', 'y'] });
      expect(form.contentType).toBe('application/x-www-form-urlencoded');
      expect(form.received.toString()).toBe('name=a+b&tags=x&tags=y');

      const multipart = await send(openapi, { 'multipart/form-data': {} }, { name: 'a b', file: new File([BYTES], 'a.png', { type: 'image/png' }) });
      const parsed = await new Response(multipart.received, { headers: { 'content-type': multipart.contentType } }).formData();
      expect([...parsed.keys()]).toEqual(['name', 'file']);
      expect(new Uint8Array(await (parsed.get('file') as File).arrayBuffer())).toEqual(BYTES);
    });
  });

  it('reads the first of several binary media types, as the document lists them', async () => {
    // 3.1.1 4.8.14.3: "a binary file of type png or jpeg", `image/jpeg: {}` and `image/png: {}`
    expect((await send('3.1.1', { 'image/jpeg': {}, 'image/png': {} }, BYTES)).contentType).toBe('image/jpeg');
  });

  it.each(['application/json; charset=utf-8', 'application/vnd.api+json'])('sends an object as JSON labelled %s, not as XML', async (json) => {
    const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
    const tool = await toolFor('3.1.1', { 'application/xml': { schema }, [json]: { schema } });
    await sendBuiltRequest(buildHttpRequest(tool, { name: 'Rex' }));

    const { headers, body } = loopback.requests.at(-1)!;
    expect(headers['content-type']).toBe(json);
    expect(JSON.parse(body.toString())).toEqual({ name: 'Rex' });
  });

  it('sends no body for an optional one that is not given', async () => {
    const tool = await toolFor('3.1.1', { 'image/png': {} }, false);
    await sendBuiltRequest(buildHttpRequest(tool, {}));

    expect(loopback.requests.at(-1)!.body).toHaveLength(0);
  });

  it.each(['get', 'head'])('calls a %s operation without its body, which fetch would refuse', async (method) => {
    const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
    for (const content of [{ 'application/json': {} }, { 'application/json': {}, 'application/xml': { schema } }]) {
      const tool = await toolFor('3.1.1', content, true, method);
      expect(tool.inputSchema.properties).toEqual({});
      expect((await sendBuiltRequest(buildHttpRequest(tool, {}))).status).toBe(204);
      expect(loopback.requests.at(-1)).toMatchObject({ method: method.toUpperCase(), url: '/items' });
    }
  });
});
