/**
 * The security tests. They are not in this repository: they live in a private one, included as the
 * git submodule `security-tests` (see SECURITY-TESTS.md). Run them with `yarn test:security`.
 * No coverage: the 100% gate is a unit-suite contract owned by jest.config.js.
 */
const base = require('./jest.config.js');

module.exports = {
  displayName: 'mcp-from-openapi-security',
  testEnvironment: 'node',
  roots: ['<rootDir>/security-tests/specs/mcp-from-openapi'],
  testMatch: ['**/*.spec.ts'],
  moduleNameMapper: { '^mcp-from-openapi$': '<rootDir>/src/index.ts' },
  transform: base.transform,
  moduleFileExtensions: base.moduleFileExtensions,
  // An attempt runs in a process of its own with a CPU limit; this is the time to wait for one
  testTimeout: 180_000,
  maxWorkers: '50%',
};
