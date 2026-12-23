// 실시간 음성 인식 클라이언트 (웹 cloudstt.js와 안드로이드 앱이 같이 씀): 서버 /api/stt/stream(WebSocket)에
// 16kHz 16bit PCM을 흘려보내고, 말하는 동안 들린 말(partial)과 끝낸 뒤 채점용 최종 결과(final)를 받음
// 어떤 이유로든 실패하면 live가 false가 되고 end()가 null로 풀림 → 부른 쪽이 녹음 파일 업로드(/api/stt)로 채점
(function (root) {
  'use strict';

  const OPEN_TIMEOUT_MS = 3000;    // 이 안에 서버가 준비되지 않으면 실시간 인식 없이 녹음으로 채점
  const FINAL_TIMEOUT_MS = 3500;   // 'end' 뒤 최종 결과를 기다리는 시간 (서버는 4초까지 기다리지만 그 전에 업로드로 넘어감)
  const MAX_QUEUE = 64;            // 준비 전에 쌓아 두는 소리 조각 수 (약 3초)
  const MAX_HINT_CHARS = 300;      // 서버 힌트 한도와 같게

  // 페이지 주소(https://…/)에서 스트림 주소(wss://…/api/stt/stream)를 만듦
  // URL 객체를 쓰지 않음: 안드로이드 앱(React Native)의 URL은 protocol 바꾸기 등이 빠져 있음
  function streamUrl(base) {
    const m = /^(https?):\/\/([^/?#]+)(\/[^?#]*)?/i.exec(String(base));
    if (!m) throw new Error('bad base url');
    const dir = (m[3] || '/').replace(/[^/]*$/, '');
    return `${m[1].toLowerCase() === 'https' ? 'wss' : 'ws'}://${m[2]}${dir}api/stt/stream`;
  }

  // onPartial(text): 지금까지 들린 말 전체 · onFail(): 실시간 인식이 끊겼을 때 (한 번)
  function openLiveStream({ url, WebSocketImpl, hint = '', lang = 'ko-KR', onPartial, onFail,
    openTimeoutMs = OPEN_TIMEOUT_MS, finalTimeoutMs = FINAL_TIMEOUT_MS }) {
    const WS = WebSocketImpl || root.WebSocket;
    let ws;
    try { ws = new WS(url); } catch (_) { return null; }
    ws.binaryType = 'arraybuffer';
    let failed = false;
    let ready = false;
    let heard = '';
    let finalResolve = null;
    let finalTimer = null;
    let gotFinal = false;
    let openTimer = null;
    const queue = [];

    const settle = (value) => {
      clearTimeout(finalTimer);
      if (finalResolve) { const r = finalResolve; finalResolve = null; r(value); }
    };
    const fail = () => {
      if (failed) return;
      failed = true;
      clearTimeout(openTimer);
      queue.length = 0;
      settle(null);
      try { ws.close(); } catch (_) { /* 이미 닫힘 */ }
      if (onFail) onFail();
    };
    // 준비 시간은 소리를 보내기 시작할 때부터 잼 (처음 마이크 허용 창이 떠 있는 동안 실패로 치지 않게)
    const armOpenTimer = () => { if (!openTimer && !ready) openTimer = setTimeout(() => { if (!ready) fail(); }, openTimeoutMs); };
    const sendNow = (item) => { try { ws.send(item); } catch (_) { fail(); } };

    ws.onopen = () => sendNow(JSON.stringify({ type: 'start', lang, hint: Array.from(String(hint)).slice(0, MAX_HINT_CHARS).join('') }));
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : ''); } catch (_) { return; }
      if (msg.type === 'ready') {
        ready = true;
        clearTimeout(openTimer);
        queue.splice(0).forEach(sendNow);
      } else if (msg.type === 'partial' && typeof msg.text === 'string') {
        heard = msg.text;
        if (onPartial && !failed) onPartial(heard);
      } else if (msg.type === 'final') {
        gotFinal = true;
        settle({ text: String(msg.text || ''), segments: Array.isArray(msg.segments) ? msg.segments : [] });
      } else if (msg.type === 'error') {
        fail();
      }
    };
    ws.onerror = fail;
    // 최종 결과를 받기 전에 서버가 닫았으면(한도·오류) 실패로 셈
    ws.onclose = () => { if (!gotFinal) fail(); else failed = true; };

    return {
      get live() { return !failed; },
      get heard() { return heard; },
      // pcm: Int16Array (16kHz 모노)
      send(pcm) {
        if (failed || !pcm || !pcm.length) return;
        if (ready) return sendNow(pcm);
        armOpenTimer();
        if (queue.length < MAX_QUEUE) queue.push(pcm);
      },
      // 말을 다 했음 → 채점용 최종 결과 { text, segments } (실패하면 null)
      end() {
        if (failed) return Promise.resolve(null);
        if (finalResolve) return Promise.resolve(null);
        return new Promise((resolve) => {
          finalResolve = resolve;
          finalTimer = setTimeout(fail, finalTimeoutMs);
          const msg = JSON.stringify({ type: 'end' });
          if (ready) sendNow(msg); else { armOpenTimer(); queue.push(msg); }
        });
      },
      close() {
        if (failed) return;
        failed = true;
        clearTimeout(openTimer);
        settle(null);
        try { ws.close(); } catch (_) { /* 이미 닫힘 */ }
      },
    };
  }

  const api = { openLiveStream, streamUrl, OPEN_TIMEOUT_MS, FINAL_TIMEOUT_MS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.LiveSTT = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
