import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.js';

test('provider config export is secret-safe and marks key slots only', async (t) => {
  const env = await setup('config-export');
  t.after(() => env.cleanup());
  env.providers.createProvider({
    name: 'Export Groq', kind: 'openai', base_url: 'https://api.groq.com/openai/v1',
    model: 'openai/gpt-oss-120b', api_key: 'sk-test-000000000000', priority: 10,
  });
  env.providers.createProvider({
    name: 'Export Ollama', kind: 'ollama', base_url: 'http://127.0.0.1:11434', model: 'qwen3:8b',
  });

  const exported = env.providers.exportProviderConfig();
  const json = JSON.stringify(exported);
  assert.equal(exported.format, 'nexvanta-provider-config-v1');
  assert.ok(exported.providers.some((p) => p.name === 'Export Groq' && p.key_configured === true));
  assert.ok(exported.providers.some((p) => p.name === 'Export Ollama' && p.key_configured === false));
  assert.equal(json.includes('sk-test-000000000000'), false);
  assert.equal('api_key' in exported.providers[0], false);
});

test('import is idempotent, never imports keys, and reports setup needs', async (t) => {
  const first = await setup('config-import-source');
  const exported = (() => {
    first.providers.createProvider({
      name: 'Transfer Groq', kind: 'openai', base_url: 'https://api.groq.com/openai/v1',
      model: 'openai/gpt-oss-120b', api_key: 'sk-secret-000000000000', priority: 10,
    });
    return first.providers.exportProviderConfig();
  })();
  first.cleanup();

  const env = await setup('config-import-target');
  t.after(() => env.cleanup());
  const before = env.providers.listProviders().length;
  const result = env.providers.importProviderConfig(exported);
  assert.equal(result.created > 0, true);
  assert.equal(result.needs_key.some((p) => p.name === 'Transfer Groq'), true);
  assert.equal(env.providers.listProviders().length > before, true);
  assert.equal(env.providers.listProviders().find((p) => p.name === 'Transfer Groq').has_key, false);

  const second = env.providers.importProviderConfig(exported);
  assert.equal(second.created, 0);
  assert.ok(second.updated > 0);
  assert.equal(env.providers.listProviders().length > before, true);
});

test('import rejects payloads that try to carry API keys', async (t) => {
  const env = await setup('config-import-reject');
  t.after(() => env.cleanup());
  assert.throws(
    () => env.providers.importProviderConfig({
      providers: [{ name: 'Bad', kind: 'openai', base_url: 'https://api.example.com', model: 'x', api_key: 'sk-should-not-import' }],
    }),
    /API keys are never imported/,
  );
  assert.equal(env.providers.listProviders().some((p) => p.name === 'Bad'), false);
});
