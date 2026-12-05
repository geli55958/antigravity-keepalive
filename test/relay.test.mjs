import assert from 'node:assert/strict';
import { once } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import test from 'node:test';
import { startRelay } from '../src/relay.mjs';

/**
 * Builds a fake model endpoint that drops any connection which goes silent for
 * `idleMs`, exactly like the real one does. PING frames reset that timer.
 */
function fakeUpstream({ idleMs = 400, respondAfterMs = 1300 } = {}) {
  const sockets = new Map();
  const origin = http2.createServer();
  const stats = { sessions: 0, pings: 0 };

  origin.prependListener('connection', socket => {
    const remote = socket.remotePort;
    sockets.set(remote, socket);
    socket.once('close', () => sockets.delete(remote));
  });

  origin.on('session', session => {
    stats.sessions++;
    const socket = sockets.get(session.socket.remotePort);
    let idle = setTimeout(() => socket.destroy(), idleMs);
    session.on('ping', () => {
      stats.pings++;
      clearTimeout(idle);
      idle = setTimeout(() => socket.destroy(), idleMs);
    });
    session.once('close', () => clearTimeout(idle));
  });

  origin.on('stream', async (stream, headers) => {
    try {
      let body = '';
      for await (const chunk of stream) body += chunk;
      stream.respond({ ':status': 200, 'content-type': 'text/event-stream' });
      stream.write('data: ' + headers.authorization + ' ' + body + '\n\n');
      const timer = setTimeout(() => stream.end('data: done\n\n'), respondAfterMs);
      stream.once('close', () => clearTimeout(timer));
    } catch {
      stream.destroy();
    }
  });

  return {
    origin,
    stats,
    close() {
      for (const socket of sockets.values()) socket.destroy();
      origin.close();
    },
  };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

test('keeps a silent streaming response alive on the original upstream connection', async () => {
  const upstream = fakeUpstream();
  const port = await listen(upstream.origin);
  try {
    for (const idleMs of [5000, 180]) {
      const relay = await startRelay({
        authority: 'http://127.0.0.1:' + port,
        async connect() {
          const socket = net.connect(port, '127.0.0.1');
          await once(socket, 'connect');
          return socket;
        },
        idleMs,
        ackMs: 200,
      });

      try {
        const response = await fetch(relay.endpoint + '/v1internal:streamGenerateContent?alt=sse', {
          method: 'POST',
          headers: { authorization: 'Bearer test' },
          body: 'fixture',
          signal: AbortSignal.timeout(3500),
        });
        assert.equal(response.status, 200);

        if (idleMs === 5000) {
          // The relay never pings, so the upstream drops the connection.
          await assert.rejects(response.text(), /terminated|aborted/);
          assert.equal(upstream.stats.sessions, 1);
          assert.equal(upstream.stats.pings, 0);
        } else {
          // The relay pings, so the connection survives and the body arrives whole.
          assert.equal(await response.text(), 'data: Bearer test fixture\n\ndata: done\n\n');
          assert.equal(upstream.stats.sessions, 2);
          assert(upstream.stats.pings >= 5);
        }
      } finally {
        relay.close();
      }
    }
  } finally {
    upstream.close();
  }
});

test('rejects requests that do not match the relay prefix', async () => {
  const relay = await startRelay({
    connect: async () => {
      throw new Error('should not connect');
    },
  });
  try {
    const foreign = await fetch(relay.endpoint + '/', { headers: { origin: 'https://example.com' } });
    assert.equal(foreign.status, 404);

    const wrongPrefix = await fetch('http://127.0.0.1:' + relay.port + '/nope', {
      headers: { host: '127.0.0.1:' + relay.port },
    });
    assert.equal(wrongPrefix.status, 404);
  } finally {
    relay.close();
  }
});

test('uses a random prefix so other local processes cannot reach it', async () => {
  const relay = await startRelay({ connect: async () => { throw new Error('unused'); } });
  try {
    assert.match(relay.endpoint, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}$/);
  } finally {
    relay.close();
  }
});
