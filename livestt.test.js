// 실행: node --test
const test = require('node:test');
const assert = require('node:assert');
const WebSocket = require('ws');
const { createServer } = require('./server.js');
const { openLiveStream, streamUrl } = require('./livestt.js');

function fakeOpen({ finalText = '내가 언제 그랬어', failFinal = false } = {}) {
  return (o) => {
    if (o.model === 'chirp_3' && failFinal) setImmediate(() => o.onError(new Error('boom')));
    let bytes = 0;
    return {
      write(buf) { bytes += buf.length; if (o.model === 'long') o.onResults([{ isFinal: false, alternatives: [`들림${bytes}`] }]); },
      end() { if (o.model === 'chirp_3') setImmediate(() => { o.onResults([{ isFinal: true, alternatives: [finalText] }]); o.onEnd(); }); },
      close() {},
    };
  };
}

async function withServer(opts, fn) {
  const server = createServer({ langfuse: null, scorer: null, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try { await fn(streamUrl(`http://127.0.0.1:${server.address().port}/`)); } finally { server.closeAllConnections(); server.close(); }
}

test('streamUrl turns the page address into a ws(s) stream address', () => {
  assert.strictEqual(streamUrl('https://a.run.app/index.html'), 'wss://a.run.app/api/stt/stream');
  assert.strictEqual(streamUrl('http://localhost:8080/'), 'ws://localhost:8080/api/stt/stream');
  assert.strictEqual(streamUrl('https://a.run.app/app/?x=1#y'), 'wss://a.run.app/app/api/stt/stream');
  assert.strictEqual(streamUrl('https://acting-practice-1.asia-northeast3.run.app/'), 'wss://acting-practice-1.asia-northeast3.run.app/api/stt/stream');
});

test('live stream sends audio queued before ready, reports partials, and resolves the final', async () => {
  await withServer({ openRecognizer: fakeOpen() }, async (url) => {
    const partials = [];
    const live = openLiveStream({ url, WebSocketImpl: WebSocket, hint: '내가 언제 그랬어?', onPartial: (t) => partials.push(t) });
    live.send(new Int16Array(1600));   // 서버가 준비되기 전 → 쌓였다가 보냄
    const final = await live.end();
    assert.deepStrictEqual(final, { text: '내가 언제 그랬어', segments: [['내가 언제 그랬어']] });
    assert.deepStrictEqual(partials, ['들림3200']);
    assert.strictEqual(live.heard, '들림3200');
  });
});

test('live stream resolves null and reports failure when the server errors', async () => {
  await withServer({ openRecognizer: fakeOpen({ failFinal: true }) }, async (url) => {
    let failed = 0;
    const live = openLiveStream({ url, WebSocketImpl: WebSocket, onFail: () => failed++ });
    for (let i = 0; i < 100 && live.live; i++) await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(live.live, false);
    assert.strictEqual(await live.end(), null);
    assert.strictEqual(failed, 1);
  });
});

test('live stream gives up when the server cannot be reached in time', async () => {
  let failed = 0;
  const live = openLiveStream({ url: 'ws://127.0.0.1:9/api/stt/stream', WebSocketImpl: WebSocket, openTimeoutMs: 200, onFail: () => failed++ });
  live.send(new Int16Array(160));
  assert.strictEqual(await live.end(), null);
  assert.strictEqual(live.live, false);
  assert.strictEqual(failed, 1);
});

test('live stream final times out to null so the caller can upload instead', async () => {
  const silentFinal = (o) => ({ write() {}, end() {}, close() {} });
  await withServer({ openRecognizer: silentFinal }, async (url) => {
    const live = openLiveStream({ url, WebSocketImpl: WebSocket, finalTimeoutMs: 100 });
    live.send(new Int16Array(160));
    assert.strictEqual(await live.end(), null);
  });
});

test('closing a live stream resolves a pending end with null', async () => {
  await withServer({ openRecognizer: (o) => ({ write() {}, end() {}, close() {} }) }, async (url) => {
    const live = openLiveStream({ url, WebSocketImpl: WebSocket });
    const pending = live.end();
    live.close();
    assert.strictEqual(await pending, null);
    assert.strictEqual(live.live, false);
  });
});
