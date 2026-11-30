import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { SettingsStore, setSettings, validateSettings } from './ai-settings.js';
import { includedOrigins, paidOriginAllowed } from './included-quota.js';
import { resolveIncludedModel, resolveModels } from './model-providers.js';

afterEach(() => setSettings(null));

test('validation: models, free list and origins', () => {
  assert.deepEqual(validateSettings({}).value, {
    simple: null, included: null, complex: null, free: null, includedOrigins: null,
  });
  assert.equal(validateSettings({ simple: 'deepseek/deepseek-v4-flash' }).value.simple, 'deepseek/deepseek-v4-flash');
  assert.equal(validateSettings({ simple: '~deepseek/deepseek-v4-flash-latest' }).value.simple, '~deepseek/deepseek-v4-flash-latest');
  assert.equal(validateSettings({ simple: 'not a model' }).error, 'invalid_model');
  assert.equal(validateSettings({ complex: 42 }).error, 'invalid_model');
  // The free list runs on the free key: paid slugs are refused there.
  assert.equal(validateSettings({ free: ['deepseek/deepseek-v4-flash'] }).error, 'invalid_free_models');
  assert.deepEqual(validateSettings({ free: ['a/b:free', 'a/b:free', ' c/d:free '] }).value.free, ['a/b:free', 'c/d:free']);
  assert.equal(validateSettings({ free: [] }).value.free, null);
  assert.deepEqual(
    validateSettings({ includedOrigins: ['https://app.linkforce.in/x', 'APPLICATION.magileads.io'] }).value.includedOrigins,
    ['app.linkforce.in', 'application.magileads.io'],
  );
  assert.equal(validateSettings({ includedOrigins: ['bad host!'] }).error, 'invalid_origins');
  assert.equal(validateSettings([]).error, 'invalid_settings');
});

test('stored settings come before the environment, field by field', () => {
  const env = { ...process.env };
  process.env.AI_MODEL = 'env/simple';
  process.env.AI_MODEL_COMPLEX = 'env/complex';
  process.env.AI_MODEL_FREE = 'env/free:free';
  delete process.env.AI_MODEL_INCLUDED;
  try {
    assert.deepEqual(resolveModels('openrouter', 'simple'), ['env/simple']);
    assert.equal(resolveIncludedModel(), 'env/simple');

    setSettings({ simple: 'admin/simple', free: ['admin/a:free', 'admin/b:free'] });
    assert.deepEqual(resolveModels('openrouter', 'simple'), ['admin/simple']);
    // Complex keeps its own env value; included follows the admin's simple.
    assert.deepEqual(resolveModels('openrouter', 'complex'), ['env/complex']);
    assert.equal(resolveIncludedModel(), 'admin/simple');
    assert.deepEqual(resolveModels('openrouter', 'free'), ['admin/a:free', 'admin/b:free']);

    setSettings({ included: 'admin/included' });
    assert.equal(resolveIncludedModel(), 'admin/included');
    assert.deepEqual(resolveModels('openrouter', 'free'), ['env/free:free']);
  } finally {
    process.env = env;
  }
});

test('stored included domains replace the environment list', () => {
  setSettings({ includedOrigins: ['app.linkforce.in'] });
  assert.deepEqual(includedOrigins(), ['app.linkforce.in']);
  assert.equal(paidOriginAllowed('https://app.linkforce.in'), true);
  assert.equal(paidOriginAllowed('https://application.magileads.io'), false);
  // An explicit value (tests, the env default shown to the admin) is not overridden.
  assert.deepEqual(includedOrigins('https://a.example'), ['a.example']);
});

test('a store without Redis keeps the settings in memory', async () => {
  const store = new SettingsStore(null);
  assert.equal(store.shared, false);
  assert.equal(await store.load(), null);
  await store.save({ simple: 'x/y' });
  assert.deepEqual(await store.load(), { simple: 'x/y' });
});

test('a Redis store reads and writes one JSON value under its key', async () => {
  const sent = [];
  const client = {
    async send(command, args) {
      sent.push([command, ...args]);
      return command === 'GET' ? JSON.stringify({ simple: 'x/y' }) : 'OK';
    },
  };
  const store = new SettingsStore(client, 'ai:settings:test');
  assert.equal(store.shared, true);
  assert.deepEqual(await store.load(), { simple: 'x/y' });
  await store.save({ complex: 'a/b' });
  assert.deepEqual(sent, [['GET', 'ai:settings:test'], ['SET', 'ai:settings:test', '{"complex":"a/b"}']]);
});
