/**
 * The limits for the references of an API: following them can take more work and memory than the size of its
 * documents tells.
 *
 * Internal: not part of the barrel.
 *
 * @module
 */

/** Values that the references of an API may copy: real ones copy a few thousand */
export const MAX_COPIED_VALUES = 1_000_000;

/** A reference that is not followed as that passes a limit */
export class ReferenceLimitError extends Error {
  constructor(reason: string, isOfSeveralDocuments = true) {
    const inOne = '. There is no such limit when the whole API is in one document, without a $ref to another one.';
    super(`Its references are too complex: ${reason}${isOfSeveralDocuments ? inOne : ''}`);
    this.name = 'ReferenceLimitError';
  }
}
