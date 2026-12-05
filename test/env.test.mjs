import assert from 'node:assert/strict';
import test from 'node:test';
import { keepaliveEnv } from '../src/supervisor.mjs';

const control = {
  endpoint: 'http://127.0.0.1:18765/keepalive',
  proxyPort: 10808,
};

test('points the app at the relay and leaves no stray proxy variables', () => {
  const env = keepaliveEnv(control, {
    PATH: 'C:\\Windows',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    CLOUD_CODE_URL: 'http://old.example/keepalive',
    ELECTRON_RUN_AS_NODE: '1',
  });

  assert.equal(env.CLOUD_CODE_URL, control.endpoint);
  assert.equal(env.PATH, 'C:\\Windows');
  assert.equal(env.ELECTRON_RUN_AS_NODE, undefined);

  // The stale proxy settings are replaced with the configured one, not dropped.
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:10808');
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:10808');
  assert.equal(env.ALL_PROXY, 'http://127.0.0.1:10808');
  assert.equal(env.https_proxy, undefined);

  assert.equal(env.NO_PROXY, '127.0.0.1,localhost,::1');
  assert.equal(env.no_proxy, env.NO_PROXY);
});

test('does not mutate the base environment', () => {
  const base = { HTTP_PROXY: 'http://127.0.0.1:7890' };
  keepaliveEnv(control, base);
  assert.equal(base.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(base.CLOUD_CODE_URL, undefined);
});
