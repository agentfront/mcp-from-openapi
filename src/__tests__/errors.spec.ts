/**
 * Tests for error classes
 */

import {
  OpenAPIToolError,
  LoadError,
  ParseError,
  ValidationError,
  GenerationError,
  RequestBuildError,
  SchemaError,
  ArazzoError,
} from '../errors';

describe('OpenAPIToolError', () => {
  it('should create error with message', () => {
    const error = new OpenAPIToolError('Test error');

    expect(error.message).toBe('Test error');
    expect(error.name).toBe('OpenAPIToolError');
    expect(error.context).toBeUndefined();
  });

  it('should create error with context', () => {
    const error = new OpenAPIToolError('Test error', { key: 'value', num: 42 });

    expect(error.message).toBe('Test error');
    expect(error.context).toEqual({ key: 'value', num: 42 });
  });

  it.each([
    ['a line break', 'a\r\nb', 'a\\u000d\\u000ab'],
    ['a terminal escape', '\u001b[2Jx', '\\u001b[2Jx'],
    ['a character that turns the text around', 'a\u202eb', 'a\\u202eb'],
    ['an invisible character', 'a\u200bb', 'a\\u200bb'],
    ['a soft hyphen', 'a\u00adb', 'a\\u00adb'],
    ['a filler', 'a\u3164b', 'a\\u3164b'],
    ['a tag character', 'a\u{e0041}b', 'a\\udb40\\udc41b'],
    ['a lone surrogate', '\ud800x\udc00', '\\ud800x\\udc00'],
  ])('writes %s of a message as its escape, and leaves the context as it is', (_, text, shown) => {
    for (const Kind of [OpenAPIToolError, SchemaError, RequestBuildError, GenerationError]) {
      const error = new Kind(`names '${text}'`, { name: text });
      expect(error.message).toBe(`names '${shown}'`);
      expect(error.context).toEqual({ name: text });
    }
  });

  it('leaves other text of a message as it is', () => {
    const text = `'é' "😀" \\ /a/{b} \u00a0 日本 \u2764\ufe0f 1\ufe0f\u20e3 e\u0301 \u0939\u093f\u0928\u094d\u0926\u0940`;
    expect(new OpenAPIToolError(text).message).toBe(text);
  });

  it('should be instance of Error', () => {
    const error = new OpenAPIToolError('Test error');

    expect(error).toBeInstanceOf(Error);
  });

  it('should capture stack trace', () => {
    const error = new OpenAPIToolError('Test error');

    expect(error.stack).toBeDefined();
    expect(error.stack).toContain('OpenAPIToolError');
  });
});

describe('LoadError', () => {
  it('should create error with message', () => {
    const error = new LoadError('Failed to load');

    expect(error.message).toBe('Failed to load');
    expect(error.name).toBe('LoadError');
  });

  it('should create error with context', () => {
    const error = new LoadError('Failed to load', { path: '/api/spec.yaml' });

    expect(error.context).toEqual({ path: '/api/spec.yaml' });
  });

  it('should be instance of OpenAPIToolError', () => {
    const error = new LoadError('Failed to load');

    expect(error).toBeInstanceOf(OpenAPIToolError);
  });
});

describe('ParseError', () => {
  it('should create error with message', () => {
    const error = new ParseError('Invalid JSON');

    expect(error.message).toBe('Invalid JSON');
    expect(error.name).toBe('ParseError');
  });

  it('should create error with context', () => {
    const error = new ParseError('Invalid YAML', { line: 10, column: 5 });

    expect(error.context).toEqual({ line: 10, column: 5 });
  });

  it('should be instance of OpenAPIToolError', () => {
    const error = new ParseError('Parse failed');

    expect(error).toBeInstanceOf(OpenAPIToolError);
  });
});

describe('ValidationError', () => {
  it('should create error with message', () => {
    const error = new ValidationError('Validation failed');

    expect(error.message).toBe('Validation failed');
    expect(error.name).toBe('ValidationError');
    expect(error.errors).toBeUndefined();
  });

  it('should create error with errors array in context', () => {
    const validationErrors = [
      { path: '/paths', message: 'Invalid path' },
      { path: '/info', message: 'Missing title' },
    ];
    const error = new ValidationError('Validation failed', {
      errors: validationErrors,
    });

    expect(error.errors).toEqual(validationErrors);
  });

  it('should handle context without errors key', () => {
    const error = new ValidationError('Validation failed', { someOther: 'data' });

    expect(error.errors).toBeUndefined();
    expect(error.context).toEqual({ someOther: 'data' });
  });

  it('should be instance of OpenAPIToolError', () => {
    const error = new ValidationError('Validation failed');

    expect(error).toBeInstanceOf(OpenAPIToolError);
  });
});

describe('GenerationError', () => {
  it('should create error with message', () => {
    const error = new GenerationError('Generation failed');

    expect(error.message).toBe('Generation failed');
    expect(error.name).toBe('GenerationError');
  });

  it('should create error with context', () => {
    const error = new GenerationError('Tool generation failed', {
      path: '/users',
      method: 'get',
    });

    expect(error.context).toEqual({ path: '/users', method: 'get' });
  });

  it('should be instance of OpenAPIToolError', () => {
    const error = new GenerationError('Failed');

    expect(error).toBeInstanceOf(OpenAPIToolError);
  });
});

describe('SchemaError', () => {
  it('should create error with message', () => {
    const error = new SchemaError('Invalid schema');

    expect(error.message).toBe('Invalid schema');
    expect(error.name).toBe('SchemaError');
  });

  it('should create error with context', () => {
    const error = new SchemaError('Schema validation failed', {
      schema: { type: 'invalid' },
    });

    expect(error.context).toEqual({ schema: { type: 'invalid' } });
  });

  it('should be instance of OpenAPIToolError', () => {
    const error = new SchemaError('Failed');

    expect(error).toBeInstanceOf(OpenAPIToolError);
  });
});

describe('Error Inheritance Chain', () => {
  it('should have correct inheritance for all error types', () => {
    const errors = [
      new LoadError('Load'),
      new ParseError('Parse'),
      new ValidationError('Validation'),
      new GenerationError('Generation'),
      new SchemaError('Schema'),
    ];

    for (const error of errors) {
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(OpenAPIToolError);
    }
  });

  it('should preserve stack traces', () => {
    function throwLoadError() {
      throw new LoadError('From function');
    }

    expect(throwLoadError).toThrow(LoadError);

    try {
      throwLoadError();
    } catch (e) {
      expect((e as LoadError).stack).toContain('throwLoadError');
    }
  });
});

describe('ArazzoError', () => {
  it('promotes the document path from context and keeps the hierarchy', () => {
    const error = new ArazzoError('bad step', { path: '/workflows/0/steps/1', stepId: 's' });
    expect(error).toBeInstanceOf(OpenAPIToolError);
    expect(error.path).toBe('/workflows/0/steps/1');
    expect(error.context?.stepId).toBe('s');
    expect(new ArazzoError('no context').path).toBeUndefined();
  });
});
