import {
  copyReferenceSites,
  isExtensionKey,
  recordDescribed,
  recordReferenceSite,
  recordReferenceValue,
  referenceAt,
  textsBeside,
  textsOf,
  undescribed,
} from '../reference-sites';

describe('reference sites', () => {
  it('gives the $ref text of a site while it holds the value put there, an array index read as its text', () => {
    const owner = { type: 'object' };
    const container: Record<string, unknown> = { a: owner, flag: false };
    const list = [{}, owner];
    recordReferenceSite(container, 'a', '#/components/schemas/Owner', owner);
    recordReferenceSite(container, 'flag', '#/components/schemas/Never', false);
    recordReferenceSite(list, 1, 'other.yaml#/Owner', owner);

    expect(referenceAt(container, 'a', owner)).toBe('#/components/schemas/Owner');
    expect(referenceAt(container, 'flag', false)).toBe('#/components/schemas/Never');
    expect(referenceAt(list, 1, owner)).toBe('other.yaml#/Owner');
    expect(referenceAt(list, '1', owner)).toBe('other.yaml#/Owner');
    // A site that now holds another value is not the reference
    expect(referenceAt(container, 'flag', true)).toBeUndefined();
    expect(referenceAt(container, 'a', { type: 'object' })).toBeUndefined();
  });

  it('finds an object recorded by itself, anywhere, with the first text recorded for it', () => {
    const owner = { type: 'object' };
    recordReferenceValue(owner, '#/components/schemas/Owner');
    recordReferenceValue(owner, './owner.json');

    expect(referenceAt({ copy: owner }, 'copy', owner)).toBe('#/components/schemas/Owner');
    // A primitive is found only at its site; an object nobody put anywhere is not found
    recordReferenceValue(false, '#/Never');
    recordReferenceValue(null, '#/Never');
    expect(referenceAt({ c: false }, 'c', false)).toBeUndefined();
    expect(referenceAt({ d: {} }, 'd', {})).toBeUndefined();
    expect(referenceAt({ e: null }, 'e', null)).toBeUndefined();
  });

  it('does not take an object for a reference that is recorded for another place only', () => {
    const owner = { type: 'object' };
    recordReferenceSite({}, 'a', '#/components/schemas/Owner', owner);
    expect(referenceAt({ inline: owner }, 'inline', owner)).toBeUndefined();
  });

  it('gives a copy of a container the sites of it', () => {
    const container = { a: true, b: true };
    recordReferenceSite(container, 'a', '#/A', true);
    const copy = { ...container, description: 'Here' };
    copyReferenceSites(container, copy);
    copyReferenceSites({}, copy);
    expect(referenceAt(copy, 'a', true)).toBe('#/A');
    expect(referenceAt(copy, 'b', true)).toBeUndefined();
  });

  it('reads the texts beside a $ref, and nothing else there', () => {
    const texts = { title: 'T', summary: 'S', description: '' };
    expect(textsBeside({ $ref: '#/A', ...texts, type: 'string', 'x-note': 'N' })).toEqual(texts);
    expect(textsBeside({ $ref: '#/A', title: 5, summary: null, description: { of: 'it' } })).toEqual({});
  });

  it('knows which schema a described copy is of, and all texts that count for it', () => {
    const schema = { type: 'string', title: 'Code' };
    const first = { ...schema, description: 'A code' };
    recordDescribed(first, schema, { description: 'A code', summary: 'No keyword of a schema' });
    const second = { ...first, title: 'Voucher' };
    recordDescribed(second, first, { title: 'Voucher' });

    expect([first, second].map(undescribed)).toEqual([schema, schema]);
    expect(undescribed(second)).toBe(schema);
    expect(textsOf(first)).toEqual({ description: 'A code' });
    expect(textsOf(second)).toEqual({ title: 'Voucher', description: 'A code' });
    // Whatever no text was put on is itself
    for (const value of [schema, true, null, undefined, 'text']) {
      expect(undescribed(value)).toBe(value);
      expect(textsOf(value)).toBeUndefined();
    }
  });

  it('reads a specification extension by its x- prefix, as written', () => {
    expect(isExtensionKey('x-expansionResources')).toBe(true);
    expect(isExtensionKey('x-')).toBe(true);
    expect(isExtensionKey('X-Upper')).toBe(false);
    expect(isExtensionKey('properties')).toBe(false);
  });
});
