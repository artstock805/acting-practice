// 실행: node --test
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { createServer, recognitionConfig } = require('./server.js');
const { createLiveText, sameOrigin, MAX_STREAM_SECONDS } = require('./sttstream.js');

// Google 대신 쓰는 가짜 인식기: 받은 소리·설정을 기록하고, 테스트가 결과를 흘려보냄
function fakeRecognizers({ finalText = '내가 언제 그랬어', failFinal = false, failLive = false, endFinal = true } = {}) {
  const opened = {};
  const openRecognizer = (o) => {
    const r = { ...o, bytes: 0, ended: false, closed: false };
    opened[o.model] = r;
    if (o.model === 'chirp_3' && failFinal) setImmediate(() => o.onError(new Error('boom')));
    if (o.model === 'long' && failLive) setImmediate(() => o.onError(new Error('live boom')));
    return {
      write(buf) {
        r.bytes += buf.length;
        if (o.model === 'long') o.onResults([{ isFinal: false, alternatives: [`들림${r.bytes}`] }]);
      },
      end() {
        r.ended = true;
        if (o.model === 'chirp_3' && endFinal) setImmediate(() => { o.onResults([{ isFinal: true, alternatives: [finalText, '내가 언제 그래써'] }]); o.onEnd(); });
      },
      close() { r.closed = true; },
    };
  };
  return { opened, openRecognizer };
}

async function withServer(opts, fn) {
  const server = createServer({ langfuse: null, scorer: null, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}/api/stt/stream`;
  try { await fn(url, server); } finally { server.closeAllConnections && server.closeAllConnections(); server.close(); }
}

// 연결해서 메시지를 모으는 클라이언트
function connect(url, headers) {
  const ws = new WebSocket(url, { headers });
  const messages = [];
  const waiters = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); messages.push(m); waiters.splice(0).forEach((w) => w()); });
  const next = (type) => new Promise((resolve, reject) => {
    const check = () => { const m = messages.find((x) => x.type === type); if (m) resolve(m); else waiters.push(check); };
    ws.once('close', () => setImmediate(() => { const m = messages.find((x) => x.type === type); if (m) resolve(m); else reject(new Error(`closed before ${type}`)); }));
    check();
  });
  const opened = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error('rejected'), { status: res.statusCode }))); ws.once('error', reject); });
  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  return { ws, messages, next, opened, closed };
}

const pcm = (seconds) => Buffer.alloc(Math.round(seconds * 32000));

test('stream relays partial text while speaking and returns the chirp_3 final on end', async () => {
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer }, async (url) => {
    const c = connect(url);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '내가 언제 그랬어?' }));
    await c.next('ready');
    c.ws.send(pcm(0.1));
    const partial = await c.next('partial');
    assert.strictEqual(partial.text, '들림3200');
    c.ws.send(JSON.stringify({ type: 'end' }));
    const final = await c.next('final');
    assert.strictEqual(final.text, '내가 언제 그랬어');
    assert.deepStrictEqual(final.segments, [['내가 언제 그랬어', '내가 언제 그래써']]);
    assert.strictEqual(await c.closed, 1000);
    // 채점 갈래는 chirp_3 + 대본 힌트, 실시간 갈래는 long + 중간 결과 (힌트 없음)
    assert.strictEqual(fake.opened.chirp_3.hint, '내가 언제 그랬어?');
    assert.strictEqual(fake.opened.chirp_3.interim, false);
    assert.strictEqual(fake.opened.long.hint, '');
    assert.strictEqual(fake.opened.long.interim, true);
    assert.strictEqual(fake.opened.chirp_3.bytes, 3200);
    assert.ok(fake.opened.chirp_3.ended && fake.opened.long.closed);
  });
});

test('stream falls back to Korean for unknown languages and strips control characters from the hint', async () => {
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer }, async (url) => {
    const c = connect(url);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'start', lang: 'xx', hint: '네\n\u0007  응' }));
    await c.next('ready');
    assert.strictEqual(fake.opened.chirp_3.languageCode, 'ko-KR');
    assert.strictEqual(fake.opened.chirp_3.hint, '네 응');
    c.ws.close();
  });
});

test('stream keeps scoring when the live branch fails', async () => {
  const fake = fakeRecognizers({ failLive: true });
  await withServer({ openRecognizer: fake.openRecognizer }, async (url) => {
    const c = connect(url);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '' }));
    await c.next('ready');
    await new Promise((r) => setTimeout(r, 20));
    c.ws.send(pcm(0.1));
    c.ws.send(JSON.stringify({ type: 'end' }));
    assert.strictEqual((await c.next('final')).text, '내가 언제 그랬어');
  });
});

test('stream reports an error when the scoring branch fails (client then uploads the recording)', async () => {
  const fake = fakeRecognizers({ failFinal: true });
  await withServer({ openRecognizer: fake.openRecognizer }, async (url) => {
    const c = connect(url);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '' }));
    assert.match((await c.next('error')).error, /오류/);
    assert.strictEqual(await c.closed, 1011);
    assert.ok(fake.opened.long.closed);
  });
});

test('stream sends an empty final if chirp_3 never answers in time', async () => {
  const fake = fakeRecognizers({ endFinal: false });
  await withServer({ openRecognizer: fake.openRecognizer, streamOptions: { finalWaitMs: 30 } }, async (url) => {
    const c = connect(url);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '' }));
    await c.next('ready');
    c.ws.send(pcm(0.1));
    c.ws.send(JSON.stringify({ type: 'end' }));
    const final = await c.next('final');
    assert.strictEqual(final.text, '');
    assert.strictEqual(final.liveText, '들림3200');
  });
});

test('stream stops forwarding audio past the length limit and ends by itself', async () => {
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer }, async (url) => {
    const c = connect(url);
    await c.opened;
    c.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '' }));
    await c.next('ready');
    const chunk = pcm(1);   // 32KB < 64KB 조각 한도
    for (let i = 0; i < MAX_STREAM_SECONDS + 3; i++) c.ws.send(chunk);
    await c.next('final');
    assert.strictEqual(fake.opened.chirp_3.bytes, MAX_STREAM_SECONDS * 32000);
  });
});

test('stream closes on oversized frames, bad messages and idle connections', async () => {
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer, streamOptions: { idleMs: 50 } }, async (url) => {
    const big = connect(url);
    await big.opened;
    big.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '' }));
    await big.next('ready');
    big.ws.send(Buffer.alloc(65 * 1024));
    assert.strictEqual(await big.closed, 1009);   // 너무 큰 조각

    const bad = connect(url);
    await bad.opened;
    bad.ws.send('not json');
    assert.match((await bad.next('error')).error, /잘못된/);

    const idle = connect(url);
    await idle.opened;
    assert.strictEqual(await idle.closed, 1000);
  });
});

test('stream upgrade is refused for other paths, other sites, rate limits and too many streams', async () => {
  const fake = fakeRecognizers();
  let allowed = true;
  await withServer({ openRecognizer: fake.openRecognizer, streamAllow: () => allowed, streamOptions: { maxStreams: 1 } }, async (url) => {
    await assert.rejects(connect(url.replace('/api/stt/stream', '/api/other')).opened, (e) => e.status === 404);
    await assert.rejects(connect(url, { Origin: 'https://evil.example' }).opened, (e) => e.status === 403);
    const host = new URL(url).host;
    const ok = connect(url, { Origin: `http://${host}` });
    await ok.opened;
    await assert.rejects(connect(url).opened, (e) => e.status === 503);   // 동시 스트림 한도 1
    ok.ws.close();
    await ok.closed;
    await new Promise((r) => setTimeout(r, 20));
    allowed = false;
    await assert.rejects(connect(url).opened, (e) => e.status === 429);
  });
});

test('health check tells clients that streaming is available', async () => {
  await withServer({}, async (url) => {
    const res = await fetch(url.replace('ws://', 'http://').replace('/stream', '/health'));
    assert.deepStrictEqual(await res.json(), { ok: true, stream: true });
  });
});

test('createLiveText joins settled sentences with the current interim one', () => {
  const live = createLiveText();
  assert.strictEqual(live.update([{ isFinal: false, alternatives: ['내가'] }]), '내가');
  assert.strictEqual(live.update([{ isFinal: false, alternatives: ['내가 언제'] }, { isFinal: false, alternatives: [' 그런 말'] }]), '내가 언제 그런 말');
  assert.strictEqual(live.update([{ isFinal: true, alternatives: ['내가 언제 그런 말을 했어'] }]), '내가 언제 그런 말을 했어');
  assert.strictEqual(live.update([{ isFinal: false, alternatives: ['기억도'] }]), '내가 언제 그런 말을 했어 기억도');
});

test('sameOrigin accepts missing or matching Origin only', () => {
  assert.ok(sameOrigin({ headers: { host: 'a.run.app' } }));
  assert.ok(sameOrigin({ headers: { host: 'a.run.app', origin: 'https://a.run.app' } }));
  assert.ok(!sameOrigin({ headers: { host: 'a.run.app', origin: 'https://b.example' } }));
  assert.ok(!sameOrigin({ headers: { host: 'a.run.app', origin: 'null' } }));
});

test('recognitionConfig adds hint phrases only when there is a hint', () => {
  assert.ok(!('adaptation' in recognitionConfig(16000, '', 'ko-KR', 'long')));
  const withHint = recognitionConfig(16000, '네. 알겠어요', 'ko-KR');
  assert.strictEqual(withHint.model, 'chirp_3');
  assert.deepStrictEqual(withHint.adaptation.phraseSets[0].inlinePhraseSet.phrases.map((p) => p.value), ['네', '알겠어요']);
});

test('a rejected upgrade whose client resets the connection does not crash the server', async () => {
  const net = require('node:net');
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer }, async (url) => {
    const { port } = new URL(url);
    for (const path of ['/api/other', '/api/stt/stream']) {
      await new Promise((resolve) => {
        const sock = net.connect({ port: Number(port), host: '127.0.0.1', allowHalfOpen: true }, () => {
          sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: https://evil.example\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
          setTimeout(() => { sock.resetAndDestroy(); resolve(); }, 5);
        });
        sock.on('error', () => resolve());
      });
    }
    await new Promise((r) => setTimeout(r, 50));
    const res = await fetch(url.replace('ws://', 'http://').replace('/stream', '/health'));
    assert.strictEqual(res.status, 200);   // 서버가 살아 있음
  });
});

test('one client cannot hold more than its share of streams', async () => {
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer, streamOptions: { maxPerClient: 2 } }, async (url) => {
    const a = connect(url); await a.opened;
    const b = connect(url); await b.opened;
    await assert.rejects(connect(url).opened, (e) => e.status === 503);
    a.ws.close(); await a.closed;
    await new Promise((r) => setTimeout(r, 20));
    const c = connect(url); await c.opened;
    b.ws.close(); c.ws.close();
  });
});

test('empty or early binary frames do not keep a stream alive', async () => {
  const fake = fakeRecognizers();
  await withServer({ openRecognizer: fake.openRecognizer, streamOptions: { idleMs: 80, maxStreamMs: 300 } }, async (url) => {
    const early = connect(url);
    await early.opened;
    const t = setInterval(() => early.ws.readyState === 1 && early.ws.send(Buffer.alloc(2)), 30);   // 설정 전 소리 조각
    assert.strictEqual(await early.closed, 1000);
    clearInterval(t);

    const empty = connect(url);
    await empty.opened;
    empty.ws.send(JSON.stringify({ type: 'start', lang: 'ko-KR', hint: '' }));
    await empty.next('ready');
    const t2 = setInterval(() => empty.ws.readyState === 1 && empty.ws.send(Buffer.alloc(0)), 30);
    await empty.closed;
    clearInterval(t2);
  });
});
