/**
 * How much the objects of a document its caller made share: the lists, the
 * maps of schemas and the long texts that several of them hold.
 *
 * Validation reads an object once, however many places hold it, but a part of
 * one, such as the `enum` of a schema, with each object that has it. In a
 * document read from a text every part is there once. One that was parsed
 * with its YAML aliases kept, or dereferenced by the caller, can be small and
 * hold one list in ten thousand schemas.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */
import { ParseError } from './errors';
import { MAX_REPEATED_VALUES } from './json-copy';
import { RepeatedEntries } from './repeated-entries';
import { SCHEMA_MAP_KEYWORDS } from './types';

/** Keys whose value is a map of schemas or of lists: it is read with the schema that has it. Any list is too */
const MAPS: ReadonlySet<string> = new Set(['properties', 'dependentRequired', ...SCHEMA_MAP_KEYWORDS]);

/** Reading an entry of a schema costs this much of reading a value of an operation, so 2,000,000 of them may repeat */
const OF_AN_ENTRY = 1 / 4;

/** Keys whose text validation reads through. A key itself is read through too, such as a path or a media type */
const TEXTS: ReadonlySet<string> = new Set(['operationId', 'name', 'in', 'url', '$ref', '$id', '$anchor', 'pattern']);

/** Reading this many characters costs as much as reading a value of an operation. A pattern is compiled: a quarter */
const CHARACTERS = 100;

/** A text of up to this many characters does not count: the object that has it costs as much */
const SHORT_TEXT = 1_000;

/**
 * Refuses a `document` whose objects share so much that validating it could
 * take minutes: more than `MAX_REPEATED_VALUES`, each part counted for every
 * object that holds it after the first. In the real APIs we know, dereferenced,
 * no two schemas hold one list.
 */
export function assertBoundedParts(document: object): void {
  const parts = new RepeatedEntries();
  const texts = new Set<string>();
  let repeatedText = 0;
  const repeat = (text: string, characters: number): boolean => {
    if (text.length > SHORT_TEXT) {
      // Its length and both ends tell it from another. To compare or hash all of it is the work this bounds
      const known = `${text.length} ${text.slice(0, 100)} ${text.slice(-100)}`;
      if (texts.has(known)) repeatedText += text.length / characters;
      texts.add(known);
    }
    return repeatedText <= MAX_REPEATED_VALUES;
  };
  // A set grows while it is read, and holds an object once
  const objects = new Set<object>([document]);
  for (const object of objects) {
    for (const [key, value] of Object.entries(object)) {
      let bounded = repeat(key, CHARACTERS);
      if (typeof value === 'string') {
        if (TEXTS.has(key)) bounded = repeat(value, key === 'pattern' ? CHARACTERS / 4 : CHARACTERS);
      } else if (typeof value === 'object' && value !== null) {
        objects.add(value);
        if (Array.isArray(value) || MAPS.has(key)) bounded &&= parts.add(value, OF_AN_ENTRY);
      }
      if (bounded) continue;
      throw new ParseError(
        `The objects of the document share more than ${MAX_REPEATED_VALUES} values, which are read again for each of ` +
          'them: what many of them hold, such as an enum, the properties of a schema or a long name',
        { maxRepeatedValues: MAX_REPEATED_VALUES },
      );
    }
  }
}
