// 실시간 음성 인식 중계 (WebSocket /api/stt/stream): 휴대폰·태블릿·앱이 말하는 동안 16kHz PCM을 흘려보내면
// Google Speech-to-Text v2 StreamingRecognize 두 갈래로 그대로 넘김
//  - live(long 모델): 중간 결과를 바로 줌 → 말한 낱말을 칠하고, 대사를 끝까지 말했는지 판단 (힌트 지원 안 함)
//  - final(chirp_3 + 대본 힌트): 채점용. 실측(2026-12-23, us)으로 chirp_3 스트리밍은 중간 결과를 주지 않고
//    끝에 한 번만 줌 → 클라이언트가 'end'를 보내면 0.5~0.9초 안에 최종 결과가 옴
// 프로토콜: 클라이언트 → 글자 {type:'start', lang, hint} · 바이너리(16bit LE 모노 16kHz) · 글자 {type:'end'}
//           서버 → {type:'ready'} · {type:'partial', text} · {type:'final', text, segments} · {type:'error', error}
// 로그에는 길이·시간만 남기고 대본·인식된 말은 남기지 않음
'use strict';
const { WebSocketServer } = require('ws');

const STREAM_PATH = '/api/stt/stream';
const SAMPLE_RATE = 16000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const MAX_STREAM_SECONDS = 55;            // /api/stt 녹음 한도와 같게
const MAX_FRAME_BYTES = 64 * 1024;        // 한 번에 보내는 조각 한도 (보통 0.1~0.25초 = 3~8KB)
const MAX_CONFIG_BYTES = 4 * 1024;
const MAX_STREAMS = 20;                   // 인스턴스에서 동시에 여는 스트림 수 (스트림 하나 = Google 연결 두 개)
const IDLE_MS = 10_000;                   // 이만큼 받을 만한 것(설정·소리)이 안 오면 닫음
const MAX_STREAM_MS = (MAX_STREAM_SECONDS + 5) * 1000;   // 빈 조각만 보내며 버티지 못하게 시간으로도 끊음
const MAX_STREAMS_PER_CLIENT = 3;         // 한 사람(IP)이 동시에 여는 스트림 수
const FINAL_WAIT_MS = 4000;               // 'end' 뒤 chirp_3 최종 결과를 기다리는 시간
const LIVE_MODEL = 'long';                // us에서 ko-KR·en-US 중간 결과를 주는 모델 (chirp_2는 us에 없음)
const FINAL_MODEL = 'chirp_3';

// Origin이 없거나(앱) 같은 주소에서 연 페이지만 받음 (다른 사이트가 사용자 브라우저로 인식 비용을 쓰지 못하게)
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function rejectUpgrade(socket, status, text) {
  socket.on('error', () => {});   // 거절한 연결이 끊겨도(ECONNRESET) 서버가 멈추지 않게
  if (socket.writable) socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  else socket.destroy();
}

// results: [{ isFinal, alternatives: [문장…] }] (Google 응답 한 번)
// live: 확정된 문장들 + 지금 듣고 있는 문장(중간 결과)을 이은 글자
function createLiveText() {
  const settled = [];
  let pending = '';
  return {
    update(results) {
      pending = '';
      results.forEach((r) => {
        const text = (r.alternatives[0] || '').trim();
        if (!text) return;
        if (r.isFinal) settled.push(text);
        else pending = `${pending} ${text}`.trim();
      });
      return this.text;
    },
    get text() { return [...settled, pending].filter(Boolean).join(' '); },
  };
}

function createSttStreamHandler({ allow, allowGlobal, clientIp, openRecognizer, cleanHint, languageOf, maxStreams = MAX_STREAMS,
  maxPerClient = MAX_STREAMS_PER_CLIENT, idleMs = IDLE_MS, maxStreamMs = MAX_STREAM_MS, finalWaitMs = FINAL_WAIT_MS }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  let active = 0;
  const perClient = new Map();

  function handleUpgrade(req, socket, head) {
    socket.on('error', () => {});   // upgrade 뒤에는 Node가 소켓 오류를 받지 않음 → 끊긴 연결 하나가 서버를 멈추지 않게
    let pathname = '';
    try { pathname = new URL(req.url, 'http://x').pathname; } catch { /* 아래에서 404 */ }
    if (pathname !== STREAM_PATH) return rejectUpgrade(socket, 404, 'Not Found');
    if (!sameOrigin(req)) return rejectUpgrade(socket, 403, 'Forbidden');
    const ip = clientIp(req);
    // 자리가 없어서 거절할 때는 요청 한도를 깎지 않음
    if (active >= maxStreams || (perClient.get(ip) || 0) >= maxPerClient) return rejectUpgrade(socket, 503, 'Service Unavailable');
    if (!allowGlobal('all') || !allow(ip)) return rejectUpgrade(socket, 429, 'Too Many Requests');
    active++;
    perClient.set(ip, (perClient.get(ip) || 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active--;
      const left = (perClient.get(ip) || 1) - 1;
      if (left > 0) perClient.set(ip, left); else perClient.delete(ip);
    };
    socket.once('close', release);
    wss.handleUpgrade(req, socket, head, (ws) => { ws.once('close', release); runSession(ws); });
  }

  function runSession(ws) {
    const startedAt = Date.now();
    let live = null;
    let final = null;
    let lang = 'ko-KR';
    let bytes = 0;
    let partials = 0;
    let state = 'config';   // config → audio → ending → closed
    let endedBy = 'client';
    let endAt = 0;
    let idle = null;
    let finalTimer = null;
    let lifeTimer = null;
    const liveText = createLiveText();
    const segments = [];

    const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
    const touch = () => { clearTimeout(idle); idle = setTimeout(() => finish('idle'), idleMs); };
    touch();

    function closeUpstreams() {
      [live, final].forEach((u) => { if (u) u.close(); });
    }

    function finish(reason, error) {
      if (state === 'closed') return;
      state = 'closed';
      clearTimeout(idle);
      clearTimeout(finalTimer);
      clearTimeout(lifeTimer);
      closeUpstreams();
      if (error) send({ type: 'error', error });
      const finalMs = endAt ? Date.now() - endAt : -1;
      console.log(`[stt-stream] audio=${(bytes / BYTES_PER_SECOND).toFixed(1)}s partials=${partials} final=${finalMs}ms total=${Date.now() - startedAt}ms lang=${lang} end=${reason}`);
      ws.close(error ? 1011 : 1000);
    }

    function sendFinal() {
      if (state === 'closed') return;
      send({ type: 'final', text: segments.map((alts) => alts[0]).join(' ').trim(), segments, liveText: liveText.text });
      finish(endedBy);
    }

    // 말이 길어 한도에 닿았거나 클라이언트가 다 말했다고 알리면: 두 갈래 모두 입력을 닫고 chirp_3 최종 결과를 기다림
    function beginEnd(reason) {
      if (state !== 'audio') return;
      state = 'ending';
      endedBy = reason;
      endAt = Date.now();
      final.end();
      if (live) live.close();   // 중간 결과는 이제 필요 없음
      finalTimer = setTimeout(sendFinal, finalWaitMs);
    }

    function start(msg) {
      lang = languageOf(msg.lang);
      const hint = cleanHint(msg.hint);
      final = openRecognizer({
        model: FINAL_MODEL, languageCode: lang, hint, interim: false,
        onResults: (results) => results.forEach((r) => { if (r.isFinal && r.alternatives.length) segments.push(r.alternatives); }),
        onEnd: () => { if (state === 'ending') sendFinal(); },
        // Google 오류 문구에는 대본 힌트가 섞일 수 있어 코드만 남김
        onError: (err) => { console.error('[stt-stream] final error', err.code ?? '?'); finish('upstream', '음성 인식 서버에서 오류가 났습니다.'); },
      });
      // 중간 결과 갈래가 실패해도 채점은 이어 감 (낱말 칠하기만 멈춤)
      live = openRecognizer({
        model: LIVE_MODEL, languageCode: lang, hint: '', interim: true,
        onResults: (results) => {
          if (state !== 'audio') return;
          partials++;
          send({ type: 'partial', text: liveText.update(results) });
        },
        onEnd: () => {},
        onError: (err) => { console.error('[stt-stream] live error', err.code ?? '?'); live = null; },
      });
      state = 'audio';
      lifeTimer = setTimeout(() => beginEnd('max'), maxStreamMs);
      send({ type: 'ready' });
    }

    ws.on('message', (data, isBinary) => {
      if (state === 'closed') return;
      if (isBinary) {
        if (state !== 'audio') return;   // 설정 전·끝낸 뒤의 소리는 버림 (닫힘 시계도 늦추지 않음)
        const chunk = Buffer.isBuffer(data) ? data : Buffer.concat(data);
        const room = MAX_STREAM_SECONDS * BYTES_PER_SECOND - bytes;
        const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
        bytes += piece.length;
        if (piece.length) { touch(); final.write(piece); if (live) live.write(piece); }
        if (bytes >= MAX_STREAM_SECONDS * BYTES_PER_SECOND) beginEnd('max');
        return;
      }
      let msg;
      try { msg = data.length <= MAX_CONFIG_BYTES ? JSON.parse(String(data)) : null; } catch { msg = null; }
      if (!msg || typeof msg !== 'object') return finish('bad-message', '잘못된 요청입니다.');
      touch();
      if (msg.type === 'start' && state === 'config') {
        try { start(msg); } catch (err) { console.error('[stt-stream] start error', err.code ?? '?'); finish('upstream', '음성 인식 서버에 연결하지 못했습니다.'); }
        return;
      }
      if (msg.type === 'end') return state === 'audio' ? beginEnd('client') : finish('client');
      return finish('bad-message', '잘못된 요청입니다.');
    });
    ws.on('close', () => finish(state === 'ending' ? endedBy : 'client-closed'));
    ws.on('error', () => finish('socket'));
  }

  return { handleUpgrade, get active() { return active; } };
}

// ---------- Google StreamingRecognize ----------
// Cloud Run은 서비스 계정(메타데이터)으로 인증. 로컬은 GCP_ACCESS_TOKEN을 그대로 씀 (server.js와 같게)
function createGoogleRecognizerFactory({ location, getProjectId, recognitionConfig }) {
  let client = null;
  function getClient() {
    if (client) return client;
    const { v2 } = require('@google-cloud/speech');
    const opts = { apiEndpoint: `${location}-speech.googleapis.com` };
    if (process.env.GCP_ACCESS_TOKEN) {
      const { OAuth2Client } = require('google-auth-library');
      const auth = new OAuth2Client();
      auth.setCredentials({ access_token: process.env.GCP_ACCESS_TOKEN });
      opts.authClient = auth;
    }
    client = new v2.SpeechClient(opts);
    return client;
  }

  function openRecognizer({ model, languageCode, hint, interim, onResults, onEnd, onError }) {
    const stream = getClient()._streamingRecognize();
    let closed = false;
    const queue = [];   // 프로젝트 ID를 받기 전에 온 소리
    let ready = false;
    stream.on('data', (reply) => {
      const results = (reply.results || []).map((r) => ({
        isFinal: !!r.isFinal,
        alternatives: (r.alternatives || []).map((a) => (a.transcript || '').trim()).filter(Boolean),
      }));
      if (results.length) onResults(results);
    });
    stream.on('error', (err) => { if (!closed) { closed = true; onError(err); } });
    stream.on('end', () => { if (!closed) { closed = true; onEnd(); } });
    getProjectId().then((project) => {
      if (closed) return;
      stream.write({
        recognizer: `projects/${project}/locations/${location}/recognizers/_`,
        streamingConfig: {
          config: recognitionConfig(SAMPLE_RATE, hint, languageCode, model),
          streamingFeatures: { interimResults: interim },
        },
      });
      ready = true;
      queue.splice(0).forEach((item) => (item === null ? stream.end() : stream.write({ audio: item })));
    }).catch((err) => { if (!closed) { closed = true; stream.destroy(); onError(err); } });
    return {
      write(buf) { if (closed) return; if (ready) stream.write({ audio: buf }); else queue.push(buf); },
      end() { if (closed) return; if (ready) stream.end(); else queue.push(null); },
      close() { if (closed) return; closed = true; stream.destroy(); },
    };
  }
  // 라이브러리를 처음 불러오는 데 4초 넘게 걸려(실측) 첫 스트림이 클라이언트 준비 시간(3초)을 넘겼음 → 서버가 켜질 때 미리 불러 둠
  openRecognizer.warm = getClient;
  return openRecognizer;
}

module.exports = { createSttStreamHandler, createGoogleRecognizerFactory, createLiveText, sameOrigin, STREAM_PATH, MAX_STREAM_SECONDS, LIVE_MODEL, FINAL_MODEL };
