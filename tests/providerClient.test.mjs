import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchRemoteModels, testProviderConnection } from '../src/core/providerClient.mjs';
import { parseSelectionExpression } from '../src/cli/ui.mjs';

test('fetchRemoteModels parses and sorts OpenAI-compatible /models response', async () => {
  const fakeFetch = async (url) => {
    assert.equal(url, 'https://api.example.com/v1/models');
    return new Response(
      JSON.stringify({
        data: [
          { id: 'zeta-model', context_length: 64000 },
          { id: 'alpha-model', owned_by: 'org' },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const res = await fetchRemoteModels({
    baseURL: 'https://api.example.com/v1/',
    apiKey: 'sk-test',
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(
    res.models.map((m) => m.id),
    ['alpha-model', 'zeta-model']
  );
  assert.equal(res.models[1].contextWindow, 64000);
});

test('testProviderConnection reports HTTP errors cleanly', async () => {
  const fakeFetch = async () =>
    new Response(JSON.stringify({ error: { message: 'Invalid API key' } }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });

  const res = await testProviderConnection({
    baseURL: 'https://api.example.com/v1',
    apiKey: 'bad-key',
    modelId: 'my-model',
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, false);
  assert.equal(res.stage, 'chat');
  assert.match(res.error, /HTTP 401: Invalid API key/);
});

test('parseSelectionExpression supports singles, commas, and ranges', () => {
  assert.deepEqual(parseSelectionExpression('1, 3-5, 3', 10), [0, 2, 3, 4]);
  assert.throws(() => parseSelectionExpression('0', 5), /Invalid selection/);
  assert.throws(() => parseSelectionExpression('4-2', 5), /Invalid range/);
});

test('fetchRemoteModels with probeUnknown separates free vs billing-locked paid models', async () => {
  const fakeFetch = async (url, init) => {
    if (url === 'https://custom.example.com/v1/models') {
      return new Response(
        JSON.stringify({
          data: [
            { id: 'free-chat-model' },
            { id: 'paid-chat-model' },
            { id: 'tts-only-model' },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const body = JSON.parse(init.body);
    if (body.model === 'free-chat-model') {
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
      });
    }
    if (body.model === 'paid-chat-model') {
      return new Response(
        JSON.stringify({
          error: { message: 'Please configure your billing or purchase credits to use this model.' },
        }),
        { status: 402 }
      );
    }
    return new Response(
      JSON.stringify({
        error: { message: 'This model does not serve chat. POST /v1/audio/speech' },
      }),
      { status: 400 }
    );
  };

  const res = await fetchRemoteModels({
    baseURL: 'https://custom.example.com/v1',
    apiKey: 'sk-test',
    probeUnknown: true,
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  const byId = new Map(res.models.map((m) => [m.id, m]));
  assert.equal(byId.get('free-chat-model').pricingTier, 'free');
  assert.equal(byId.get('paid-chat-model').pricingTier, 'paid');
  assert.equal(byId.get('tts-only-model').pricingTier, 'unknown');
  assert.ok(byId.get('tts-only-model').natures.includes('audio'));
});

test('probeUnknownModelTiers marks remaining untagged non-chat models paid on billing-only accounts', async () => {
  const fakeFetch = async (url, init) => {
    if (url === 'https://paid-only.example.com/v1/models') {
      return new Response(
        JSON.stringify({ data: [{ id: 'locked-chat' }, { id: 'tts-model' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    const body = JSON.parse(init.body);
    if (body.model === 'locked-chat') {
      return new Response(JSON.stringify({ error: { message: 'model_requires_purchase' } }), {
        status: 429,
      });
    }
    return new Response(
      JSON.stringify({ error: { message: 'This model does not serve chat. POST /v1/audio/speech' } }),
      { status: 400 }
    );
  };

  const res = await fetchRemoteModels({
    baseURL: 'https://paid-only.example.com/v1',
    apiKey: 'sk-test',
    probeUnknown: true,
    fetchImpl: fakeFetch,
  });

  const byId = new Map(res.models.map((m) => [m.id, m]));
  assert.equal(byId.get('locked-chat').pricingTier, 'paid');
  assert.equal(byId.get('tts-model').pricingTier, 'paid');
  assert.ok(byId.get('tts-model').natures.includes('audio'));
});

test('fetchRemoteModels and testProviderConnection support Anthropic-Compatible endpoints (/v1/models + /v1/messages)', async () => {
  const seen = [];
  const fakeFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, method: init.method });
    if (url === 'https://claude.proxy.local/v1/models') {
      assert.equal(init.headers['x-api-key'], 'sk-ant-test');
      assert.equal(init.headers['anthropic-version'], '2023-06-01');
      return new Response(
        JSON.stringify({
          data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', type: 'model' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url === 'https://claude.proxy.local/v1/messages') {
      const body = JSON.parse(init.body);
      assert.equal(body.model, 'claude-sonnet-4-5');
      return new Response(
        JSON.stringify({ content: [{ type: 'text', text: 'OK from Claude' }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await testProviderConnection({
    baseURL: 'https://claude.proxy.local/v1',
    apiKey: 'sk-ant-test',
    modelId: 'claude-sonnet-4-5',
    apiFormat: 'anthropic',
    fetchImpl: fakeFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.stage, 'chat');
  assert.equal(res.modelCount, 1);
  assert.equal(res.replyPreview, 'OK from Claude');
  assert.equal(seen.length, 2);
});
