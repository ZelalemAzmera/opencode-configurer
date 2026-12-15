import assert from 'node:assert/strict';
import test from 'node:test';
import { parseJsonc } from '../src/core/jsonc.mjs';

test('parseJsonc strips line comments, block comments, and trailing commas', () => {
  const raw = `
  {
    // single line comment
    "$schema": "https://opencode.ai/config.json",
    /* multi-line
       comment */
    "provider": {
      "experiential": {
        "name": "Experiential Labs",
        "options": {
          "baseURL": "https://api.experientiallabs.ai/v1", // inline comment
        },
      },
    },
  }
  `;

  const parsed = parseJsonc(raw);
  assert.equal(parsed.provider.experiential.name, 'Experiential Labs');
  assert.equal(parsed.provider.experiential.options.baseURL, 'https://api.experientiallabs.ai/v1');
});

test('parseJsonc preserves // inside string literals', () => {
  const raw = '{"url": "https://example.com/v1//test"}';
  const parsed = parseJsonc(raw);
  assert.equal(parsed.url, 'https://example.com/v1//test');
});
