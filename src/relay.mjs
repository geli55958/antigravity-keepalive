import http from 'node:http';
import http2 from 'node:http2';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

export const MODEL_HOST = 'daily-cloudcode-pa.googleapis.com';

const HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'host',
];

function forwardedHeaders(headers) {
  const omitted = new Set([
    ...HOP_HEADERS,
    ...String(headers.connection ?? '')
      .toLowerCase()
      .split(/\s*,\s*/),
  ]);
  return Object.fromEntries(
    Object.entries(headers).filter(
      ([key, value]) => value !== undefined && !key.startsWith(':') && !omitted.has(key)
    )
  );
}

/**
 * Opens an HTTP/2-capable TLS socket to the model endpoint through a local
 * HTTP proxy. We do the TLS handshake ourselves instead of using
 * http2.connect's built-in TLS because we need to tunnel through CONNECT.
 */
export async function openModelConnection(signal, localProxy) {
  const target = MODEL_HOST + ':443';
  const tunnel = http.request(localProxy, {
    method: 'CONNECT',
    path: target,
    headers: { host: target },
    agent: false,
    signal,
  });
  const connected = once(tunnel, 'connect');
  tunnel.setTimeout(12000, () => tunnel.destroy(new Error('proxy CONNECT timeout')));
  tunnel.end();

  const [response, socket, head] = await connected;
  if (response.statusCode !== 200 || signal.aborted) {
    socket.destroy();
    throw new Error('proxy CONNECT failed (' + response.statusCode + ')');
  }
  if (head.length) socket.unshift(head);

  const secure = tls.connect({
    socket,
    servername: MODEL_HOST,
    ALPNProtocols: ['h2'],
    rejectUnauthorized: true,
  });
  const deadline = setTimeout(() => secure.destroy(new Error('TLS handshake timeout')), 12000);
  const abort = () => secure.destroy(new Error('client disconnected'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    await once(secure, 'secureConnect');
    if (secure.alpnProtocol !== 'h2') throw new Error('upstream did not negotiate HTTP/2');
    return secure;
  } catch (error) {
    secure.destroy();
    throw error;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', abort);
  }
}

/**
 * Starts the relay.
 *
 * The relay accepts requests on 127.0.0.1, forwards them to the model endpoint
 * over a single HTTP/2 connection, and sends an HTTP/2 PING on that same
 * connection whenever it has been idle for `idleMs`. This is what keeps
 * intermediaries from dropping a long-running generation: the connection
 * carries traffic, so it never looks dead.
 *
 * `port: 0` picks a random free port. `prefix` defaults to a random path so
 * that other local processes cannot accidentally reach the relay.
 */
export async function startRelay({
  authority = 'https://' + MODEL_HOST,
  connect,
  idleMs = 35000,
  ackMs = 15000,
  port = 0,
  prefix = null,
  log = () => {},
} = {}) {
  const routePrefix = prefix ?? '/' + randomBytes(24).toString('hex');
  const destination = new URL(authority);
  let serial = 0;

  const server = http.createServer(async (request, response) => {
    const expectedHost = '127.0.0.1:' + server.address().port;
    if (
      request.headers.host !== expectedHost ||
      request.headers.origin ||
      !request.url?.startsWith(routePrefix + '/') ||
      !['GET', 'HEAD', 'POST'].includes(request.method)
    ) {
      response.writeHead(404).end();
      return;
    }

    const target = request.url.slice(routePrefix.length);
    const id = ++serial;
    const isGeneration = /^\/v1internal:streamGenerateContent(?:\?|$)/.test(target);
    const start = performance.now();

    const client = new AbortController();
    let session;
    let upstreamSocket;
    let upstream;
    let pingTimer;
    let ackTimer;
    let cleaned = false;
    let lastActivity = performance.now();
    let lastResponseAt = start;
    let acknowledgements = 0;
    let status;
    let bytes = 0;
    let longestGap = 0;

    function cleanup() {
      if (cleaned) return;
      cleaned = true;
      clearTimeout(pingTimer);
      clearTimeout(ackTimer);
      client.abort();
      request.unpipe(upstream);
      if (session) session.destroy();
      else upstreamSocket?.destroy();
    }

    function fail(reason) {
      if (cleaned) return;
      log('request ' + id + ' failed ' + reason);
      cleanup();
      if (response.headersSent) response.destroy();
      else
        response
          .writeHead(502, { 'content-type': 'text/plain' })
          .end('upstream connection failed');
    }

    function pingWhenIdle() {
      if (cleaned) return;
      const remaining = idleMs - (performance.now() - lastActivity);
      if (remaining > 1) {
        pingTimer = setTimeout(pingWhenIdle, remaining);
        return;
      }
      ackTimer = setTimeout(() => fail('HTTP/2 PING timeout'), ackMs);
      const queued = session.ping((error, duration) => {
        clearTimeout(ackTimer);
        if (cleaned) return;
        if (error) {
          fail('HTTP/2 PING failed');
          return;
        }
        acknowledgements++;
        lastActivity = performance.now();
        log('request ' + id + ' PING ACK ' + Math.round(duration) + 'ms');
        pingTimer = setTimeout(pingWhenIdle, idleMs);
      });
      if (!queued) fail('HTTP/2 PING not sent');
    }

    response.once('close', cleanup);
    request.once('error', () => fail('client request interrupted'));

    try {
      upstreamSocket = await connect(client.signal);
      if (cleaned) {
        upstreamSocket.destroy();
        return;
      }

      // A TCP/TLS EOF before the HTTP/2 response ends is a failed transfer.
      upstreamSocket.prependOnceListener('end', () => {
        if (!upstream?.readableEnded) fail('upstream socket ended');
      });
      upstreamSocket.prependOnceListener('close', () => {
        if (!upstream?.readableEnded) fail('upstream socket closed');
      });

      session = http2.connect(destination.origin, {
        createConnection: () => upstreamSocket,
        settings: { enablePush: false },
        maxOutstandingPings: 1,
      });
      session.on('error', () => fail('HTTP/2 session failed'));
      session.once('close', () => {
        if (!upstream?.readableEnded) fail('HTTP/2 session closed');
      });

      upstream = session.request({
        ...forwardedHeaders(request.headers),
        ':method': request.method,
        ':path': target,
        ':scheme': destination.protocol.slice(0, -1),
        ':authority': destination.host,
      });
      upstream.on('error', () => fail('HTTP/2 stream failed'));
      upstream.once('aborted', () => fail('HTTP/2 stream interrupted'));
      upstream.once('close', () => {
        if (!upstream.readableEnded || upstream.rstCode !== 0) fail('HTTP/2 stream closed');
      });

      upstream.once('response', headers => {
        status = headers[':status'];
        response.writeHead(status, forwardedHeaders(headers));
        response.flushHeaders();
        upstream.pipe(response, { end: false });
      });

      upstream.on('data', chunk => {
        const now = performance.now();
        longestGap = Math.max(longestGap, now - lastResponseAt);
        lastResponseAt = now;
        bytes += chunk.length;
        lastActivity = now;
      });

      upstream.once('end', () => {
        if (cleaned) return;
        if (!response.headersSent || upstream.rstCode !== 0) {
          fail('HTTP/2 response interrupted');
          return;
        }
        log(
          'request ' +
            id +
            (isGeneration ? ' generation' : ' metadata') +
            ' HTTP ' +
            status +
            ' ' +
            Math.round(performance.now() - start) +
            'ms bytes=' +
            bytes +
            ' max_gap_ms=' +
            Math.round(longestGap) +
            ' pings=' +
            acknowledgements
        );
        response.end();
        cleanup();
      });

      const startPinging = () => {
        lastActivity = performance.now();
        pingTimer = setTimeout(pingWhenIdle, idleMs);
        if (isGeneration) log('request ' + id + ' generation started');
      };
      if (upstream.pending) upstream.once('ready', startPinging);
      else startPinging();

      upstream.on('drain', () => {
        lastActivity = performance.now();
      });
      request.pipe(upstream);
    } catch (error) {
      fail(error.code ?? 'upstream connection failed');
    }
  });

  server.listen(port, '127.0.0.1');
  await once(server, 'listening');

  return {
    endpoint: 'http://127.0.0.1:' + server.address().port + routePrefix,
    port: server.address().port,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
