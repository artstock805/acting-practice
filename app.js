// 화면 흐름: 대본 입력 → 배역 설정 → 연습(상대역 낭독 + 내 대사 음성 인식)
(function () {
  'use strict';
  const K = window.ScriptKit;
  const S = window.Speech;
  const R = window.Recorder;
  const C = window.CloudSTT;
  const FI = window.FileImport;
  const STORE_KEY = 'acting-practice-v1';
  const V = window.VoiceKit;
  const VC = window.VoiceCatalog;
  const CT = window.CloudTTS;
  const IV = window.InsightView;
  const LV = window.LibraryView;
  const PP = window.PracticePlan;
  const SV = window.StatsView;
  const AV = window.Avatars;
  const VS = window.ScriptVersions;
  const MZ = window.Memorize;
  const RV = window.Review;
  const PQ = window.PortraitQueue.createPortraitQueue();  // 무료 그림 서비스 한도(45초에 1장) 때문에 한 장씩 받고 이 기기에 저장
  const LOG = window.PracticeLog.createLog();
  const NARRATOR_VOICE = { voiceURI: '', pitch: 1, rateScale: 0.95 };
  // 대본 언어: state.lang = 'ko' | 'en' (자동 판별 또는 선택), state.langChoice = 'auto' | 'ko' | 'en'
  const scriptLang = () => (state.lang === 'en' ? 'en' : 'ko');
  const speechLocale = () => VC.localeOf(scriptLang());
  // 음성 인식은 대사마다 그 줄의 글자로 언어를 정함 (한국어 대본 속 영어 대사, 그 반대도 제대로 알아들음)
  const lineLocale = (item) => VC.localeOf(K.lineLanguage(speechOf(item), scriptLang()));
  const NARRATOR = '__narrator__';
  const APP_VERSION = 'v78';  // 화면 아래에 표시 (휴대폰이 새 버전을 받았는지 확인용). sw.js의 CACHE 번호와 같이 올림
  const DEFAULT_KEEP_GOING = 10;     // 계속 진행 기준(%): 인식률이 이보다 높으면 통과 기준 미달이어도 다음 대사로 진행
  const KEEP_GOING_PAUSE_MS = 1800;  // 넘어가기 전에 점수·틀린 곳을 보여 주는 시간
  // 휴대폰·태블릿은 스피커와 마이크가 가까워 상대 대사 끝 울림이 섞이기 쉬워 조금 더 쉼
  const POST_SPEECH_GAP_MS = phoneOS() ? 600 : 350;  // 상대 대사가 끝나고 내 대사를 듣기 시작하기까지 쉬는 시간
  const $ = (id) => document.getElementById(id);
  const PHONE_OS = phoneOS();
  // 휴대폰은 녹음이 마이크를 잡으면 음성 인식에 무음만 들어감 → 인식이 되는 휴대폰에선 채점을 우선하고 녹음은 하지 않음
  const RECORD_BLOCKS_SCORING = !!PHONE_OS && S.canListen;
  // 서버(Cloud Run)가 있으면 휴대폰도 녹음 파일을 서버로 보내 채점 → 녹음과 채점을 둘 다 할 수 있음
  let cloudReady = false;
  let cloudStream = false;   // 서버 실시간 인식(말하는 동안 낱말 칠하기·대사 끝 바로 채점)을 쓸 수 있음
  const NOTE_PHONE_LOCAL = '📱 휴대폰에서는 음성 채점과 녹음을 동시에 할 수 없어, 채점을 우선하고 녹음은 하지 않습니다. 녹음해서 다시 들으려면 PC에서 연습하세요.';
  const NOTE_PHONE_CLOUD = '📱 휴대폰에서는 내 대사를 서버로 보내 채점합니다(“네.” 같은 짧은 대사도 알아들어요). 말을 마치면 1~3초 뒤에 결과가 나와요. 녹음을 끄면 다시 듣기용 녹음만 남기지 않습니다.';

  let state = loadState() || { text: '', items: [], cast: {}, opts: { mode: 'hint', threshold: 70, keepGoing: DEFAULT_KEEP_GOING, rate: 1, directions: false, aiImage: false, record: true, range: 'all', loop: false, avatar: 'off' }, index: 0, results: {}, lineStats: {} };
  let runToken = 0;
  let listener = null;
  let waiting = false;
  let currentImgScene = null;
  let avatarStage = null;  // 무대 위 상대 배역 얼굴 (Avatars.createStage)
  let takes = {};  // 대사 index → 녹음 blob URL (용량 때문에 저장하지 않고 이 창에서만 유지)

  // ---------- 저장 ----------
  function loadState() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY)); } catch (_) { return null; }
  }
  function saveState() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (_) { /* 저장 불가 환경(시크릿 창 등)에서는 무시 */ }
  }
  function update(patch) { state = { ...state, ...patch }; saveState(); }

  // ---------- 화면 전환 ----------
  function showView(name) {
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === name));
    document.body.classList.toggle('practice-mode', name === 'practice');  // 연습 화면: 위쪽 고정, 대본 목록만 스크롤
    if (name !== 'practice') stopPlayback();
  }
  function enableTabs() {
    const hasCast = state.items.some((i) => i.type === 'line');
    document.querySelector('[data-view=cast]').disabled = !hasCast;
    document.querySelector('[data-view=practice]').disabled = !hasCast || !myNames().length;
    document.querySelector('[data-view=insight]').disabled = !hasCast;
  }

  // ---------- 1. 대본 ----------
  // 대본 버전: loadedText는 칸에 대본을 마지막으로 불러온 때의 글(저장할 때 '원본'), editBase는 마지막으로 묻거나 분석한 때의 글.
  // 칸의 글이 editBase와 다르면(고쳤으면) 분석 전에 새 버전으로 저장할지 물어봄
  let storage = null;
  try { storage = window.localStorage; } catch (_) { /* 저장 불가 브라우저: 버전 저장도 못 함 */ }
  const versionStore = VS.createStore(storage);
  let versions = versionStore.load();
  let editBase = '';
  let loadedText = '';
  function fillScript(text) {
    $('script-input').value = text;
    editBase = loadedText = $('script-input').value;   // 칸이 줄바꿈(CRLF)을 바꿔 담으므로 칸의 값으로 비교
  }
  const hasUnsavedEdits = () => { const now = $('script-input').value; return !!now.trim() && now !== editBase; };

  function askSaveVersion(text) {
    const dialog = $('save-version-dialog');
    dialog.returnValue = '';
    dialog.onclose = () => {
      const choice = dialog.returnValue;   // Esc로 닫으면 ''(계속 편집과 같음)
      if (choice !== 'save' && choice !== 'skip') { $('script-input').focus(); return; }
      // 저장에 실패하면 대본 탭에 남아 알림 (그대로 넘어가면 저장된 줄 알게 됨)
      if (choice === 'save' && !saveVersion(loadedText, text)) return;
      editBase = text;
      parseAndGo();
    };
    dialog.showModal();
  }

  // 저장했으면(이미 저장된 글이어도) true
  function saveVersion(before, after) {
    const next = VS.addVersion(versions, { before, after }, new Date());
    if (next === versions) return true;
    if (!versionStore.save(next)) {
      alert('브라우저 저장 공간이 부족해 버전을 저장하지 못했어요. 📂 저장한 버전에서 오래된 버전을 지운 뒤 다시 해 주세요.');
      return false;
    }
    versions = next;
    renderVersionsButton();
    setImportStatus('💾 고친 대본을 새 버전으로 저장했어요. 📂 저장한 버전에서 볼 수 있어요.');
    return true;
  }

  function renderVersionsButton() {
    const btn = $('btn-versions');
    btn.hidden = !versions.length;
    btn.textContent = `📂 저장한 버전 (${versions.length})`;
  }

  // 저장한 버전 목록 (최근 것부터): 불러오기·지우기 (지울 때는 한 번 더 물어봄)
  function openVersions() {
    renderVersionList();
    if (!$('versions-dialog').open) $('versions-dialog').showModal();
  }
  function renderVersionList() {
    const list = $('versions-list');
    const current = $('script-input').value;
    list.textContent = '';
    if (!versions.length) { list.append(el('p', { className: 'note', textContent: '아직 저장한 버전이 없어요.' })); return; }
    [...versions].reverse().forEach((v) => {
      const isCurrent = v.text === current;
      const firstLine = v.text.split('\n').find((l) => l.trim()) || '';
      const info = el('div', { className: 'version-info' });
      info.append(
        el('b', { textContent: v.label + (isCurrent ? '  · 지금 대본' : '') }),
        el('p', { className: 'note version-first', textContent: firstLine.trim() }),
        el('p', { className: 'note', textContent: `${v.text.split('\n').length}줄` }),
      );
      const load = el('button', { className: 'primary', textContent: '불러오기' });
      load.onclick = () => {
        if (hasUnsavedEdits() && !confirm('지금 고친 내용은 저장하지 않으면 사라져요. 그래도 이 버전을 불러올까요?')) return;
        fillScript(v.text);
        showDetectedLanguage();
        setImportStatus(`✅ 📂 「${v.label}」을(를) 불러왔어요. 내용을 확인하고 '대본 분석'을 누르세요.`);
        $('versions-dialog').close();
      };
      const del = el('button', { className: 'ghost', textContent: '지우기' });
      del.onclick = () => {
        if (!confirm(`「${v.label}」을(를) 지우면 되돌릴 수 없어요. 지울까요?`)) return;
        const next = VS.removeVersion(versions, v.id);
        if (!versionStore.save(next)) { alert('지우지 못했어요. 브라우저 저장 공간을 확인해 주세요.'); return; }
        versions = next;
        renderVersionsButton();
        renderVersionList();
      };
      const actions = el('div', { className: 'version-actions' });
      actions.append(load, del);
      const item = el('div', { className: 'version-item' + (isCurrent ? ' current' : '') });
      item.append(info, actions);
      list.append(item);
    });
  }

  function parseAndGo() {
    const text = $('script-input').value;
    // 불러온 대본을 고쳤으면 먼저 새 버전으로 저장할지 물어봄 (빈 칸에 처음 붙여 넣은 대본은 고친 게 아니므로 묻지 않음)
    if (editBase.trim() && text.trim() && text !== editBase) { askSaveVersion(text); return; }
    editBase = text;
    const choice = $('opt-lang').value;
    const lang = choice === 'auto' ? K.detectLanguage(text) : choice;
    update({ lang, langChoice: choice });
    S.setLanguage(VC.localeOf(lang));
    showDetectedLanguage();
    const items = K.parseScript(text);
    const chars = K.listCharacters(items);
    if (!chars.length) { alert('인물 대사를 찾지 못했습니다. "이름: 대사" 형식(영어는 "NAME: line"이나 대문자 이름 줄)인지 확인해 주세요.'); return; }
    const cast = {};
    chars.forEach((c, i) => {
      const kept = state.cast[c.name];
      // 같은 이름이 남아 있어도 Google 목소리는 대본 언어 쪽 같은 목소리로 바꿔 줌
      cast[c.name] = kept ? { ...kept, ...(kept.cloudVoice ? { cloudVoice: VC.toLanguage(kept.cloudVoice, lang) } : {}) } : { mine: i === 0 && !myNames().length, isNew: true };
    });
    // 새로 나온 상대 배역에게는 서로 다른 목소리를 자동 배분 (기존 인물 설정은 유지)
    const newOthers = chars.map((c) => c.name).filter((n) => cast[n].isNew && !cast[n].mine);
    const assigned = distributeAllVoices(newOthers, cast);
    Object.keys(cast).forEach((n) => { const { isNew, ...rest } = cast[n]; cast[n] = { ...rest, ...(assigned[n] || {}) }; });
    // 같은 대본이면 대사별 점수 기록(약한 대사)은 남기고, 대본이 바뀌면 지우고 연습 범위도 전체로
    const sameText = text === state.text;
    if (!sameText) sceneArtRequest = null;   // 대본이 바뀌면 장면 그림 설명을 새로 받음
    update({ text, items, cast, index: 0, results: {}, mergeDismissed: [], insight: sameText ? state.insight : null, scenePlaces: sameText ? state.scenePlaces : null, sceneArt: undefined,
      lineStats: sameText ? state.lineStats || {} : {}, lineStage: sameText ? state.lineStage || {} : {}, review: sameText ? state.review || {} : {}, opts: sameText ? state.opts : { ...state.opts, range: 'all' }, aiPick: sameText ? state.aiPick : null,
      aiTrace: sameText ? state.aiTrace : null, insightTrace: sameText ? state.insightTrace : null });
    renderCast();
    enableTabs();
    showView('cast');
    // 서버가 있으면 AI 배역 분석·목소리 추천을 바로 돌림. 같은 대본을 다시 분석할 때는 이미 분석한 배역이면 건너뜀 (비용·횟수 제한)
    if (CT.available && (!sameText || aiCastNames().some((n) => !state.cast[n].profile))) analyzeCast();
  }

  // ---------- 인물 이름 오타 합치기 제안 ----------
  function renderMergeSuggestions(chars) {
    const dismissed = new Set(state.mergeDismissed || []);
    const suggestions = K.suggestNameMerges(chars).filter((s) => !dismissed.has(s.from));
    const list = $('merge-list');
    list.textContent = '';
    $('merge-box').hidden = !suggestions.length;
    suggestions.forEach((s) => {
      const li = el('li', { className: 'merge-item' });
      li.append(el('span', { className: 'merge-from', textContent: `${s.from} (대사 ${s.lines}줄)` }), el('span', { className: 'note', textContent: ` — ${s.reason}` }));
      const actions = el('div', { className: 'merge-actions' });
      s.to.forEach((to) => {
        const merge = el('button', { className: 'primary', textContent: `→ ${to}(으)로 합치기` });
        merge.onclick = () => renameChar(s.from, to);
        actions.append(merge);
      });
      const keep = el('button', { className: 'ghost', textContent: '다른 인물이에요' });
      keep.onclick = () => { update({ mergeDismissed: [...(state.mergeDismissed || []), s.from] }); renderCast(); };
      actions.append(keep);
      li.append(actions);
      list.append(li);
    });
  }

  // ---------- 2. 배역 ----------
  function myNames() { return Object.keys(state.cast).filter((n) => state.cast[n].mine); }

  function availableVoiceURIs() { return S.getKoreanVoices().map((v) => v.voiceURI); }

  // 서버가 있으면 Google 목소리를, 없으면(PC에서 파일로 열기 등) 이 기기의 음성을 나눠 줌
  function distributeAllVoices(names, cast) {
    if (CT.available) return distributeCloudVoices(names, cast);
    const device = V.distributeVoices(names, availableVoiceURIs());
    return Object.fromEntries(Object.entries(device).map(([n, v]) => [n, { ...v, cloudVoice: '' }]));
  }

  // 가장 낮은 목소리, 가장 높은 목소리, 그다음 낮은 목소리… 순서로 (이웃한 배역끼리 확실히 다르게)
  function interleaveByPitch(list) {
    const sorted = [...list].sort((a, b) => a.pitch - b.pitch);
    const out = [];
    for (let i = 0, j = sorted.length - 1; i <= j; i++, j--) {
      out.push(sorted[i]);
      if (i !== j) out.push(sorted[j]);
    }
    return out;
  }

  // AI 분석으로 성별을 알면 같은 성별 목소리를, 모르면 남녀를 번갈아 줌. 높고 낮은 목소리를 섞어 서로 구별되게 함
  function distributeCloudVoices(names, cast) {
    const voices = VC.castable(scriptLang());
    const pools = { male: interleaveByPitch(voices.filter((v) => v.gender === 'male')), female: interleaveByPitch(voices.filter((v) => v.gender === 'female')) };
    const used = { male: 0, female: 0 };
    let alternate = 0;
    return Object.fromEntries(names.map((name) => {
      const known = cast[name] && cast[name].profile && cast[name].profile.gender;
      const gender = known === 'male' || known === 'female' ? known : (alternate++ % 2 ? 'female' : 'male');
      const pool = pools[gender];
      const voice = pool[used[gender]++ % pool.length];
      const rateScale = cast[name] && typeof cast[name].rateScale === 'number' ? VC.clampRate(cast[name].rateScale) : 1;  // AI가 고른 속도는 유지
      return [name, { cloudVoice: voice.id, rateScale, persona: 'auto' }];
    }));
  }

  function renderCast() {
    const voices = S.getKoreanVoices();
    const clashes = V.findVoiceClashes(state.cast);
    const body = $('cast-body');
    body.textContent = '';
    const chars = K.listCharacters(state.items);
    renderMergeSuggestions(chars);
    renderAiPick(chars);
    renderFeedback('ai-feedback', state.aiTrace, voteCast);
    chars.forEach(({ name, lines }) => {
      const cfg = state.cast[name];
      const tr = document.createElement('tr');
      tr.classList.toggle('is-mine', cfg.mine);
      tr.classList.toggle('has-clash', clashes.has(name));

      const mine = el('input', { type: 'checkbox', checked: cfg.mine, title: '내가 연기할 역할' });
      mine.onchange = () => setCast(name, { mine: mine.checked });

      const nameInput = el('input', { type: 'text', value: name, size: 10 });
      nameInput.onchange = () => renameChar(name, nameInput.value.trim());

      const preview = el('button', { className: 'ghost', textContent: '🔊', title: '미리 듣기' });
      preview.onclick = () => previewVoice(name);

      const face = cfg.mine ? null : avatarFor(name);
      const nameCell = face ? el('span', { className: 'cast-name' }) : nameInput;
      if (face) {
        const img = el('img', { className: 'cast-face', src: face.src, alt: '', title: face.label });
        if (face.portrait) img.dataset.portrait = face.portrait;
        nameCell.append(img, nameInput);
      }

      const cells = [mine, nameCell, document.createTextNode(String(lines)), voiceControls(name, cfg, voices, clashes.has(name)), preview];
      cells.forEach((n) => { const td = el('td'); td.append(n); tr.append(td); });
      body.append(tr);
    });
    $('voice-count').textContent = CT.available
      ? `${scriptLang() === 'en' ? '영어' : '한국어'} Google 목소리 ${VC.castable(scriptLang()).length}가지 중에서 AI가 배역에 맞게 골라 줍니다. 마음에 안 들면 직접 바꾸세요.`
      : voices.length > 1
      ? `이 브라우저의 한국어 음성 ${voices.length}개를 나눠 씁니다.`
      : '이 브라우저에는 한국어 음성이 1개뿐이라 높낮이·속도로 구분합니다. Edge에서 열면 음성이 더 많습니다.';
  }

  // 인물 한 명의 목소리 설정: 성격 프리셋 · 음성 · 높낮이 · 속도
  function voiceControls(name, cfg, voices, isClash) {
    const v = V.resolveVoice(cfg);
    const box = el('div', { className: 'voice-box' + (v.cloudVoice ? ' is-cloud' : '') });

    const preset = el('select', { title: '목소리 성격' });
    const current = V.matchPreset(cfg);
    preset.append(el('option', { value: 'custom', textContent: '직접 조절', selected: current === 'custom' }));
    Object.entries(V.PRESETS).forEach(([k, p]) => preset.append(el('option', { value: k, textContent: p.label, selected: current === k })));
    preset.onchange = () => {
      if (preset.value === 'custom') return;
      const p = V.PRESETS[preset.value];
      changeVoice(name, { persona: preset.value, pitch: p.pitch, rateScale: p.rateScale });
    };

    const voice = el('select', { title: '음성' });
    if (CT.available) {
      const cloud = el('optgroup', { label: 'Google 목소리 (자연스러움)' });
      VC.castable(scriptLang()).forEach((x) => cloud.append(el('option', { value: 'cloud:' + x.id, textContent: VC.voiceLabel(x), selected: v.cloudVoice === x.id })));
      voice.append(cloud);
    }
    const device = el('optgroup', { label: '이 기기의 음성' });
    device.append(el('option', { value: '', textContent: '기본 음성', selected: !v.cloudVoice && !v.voiceURI }));
    voices.forEach((x) => device.append(el('option', { value: x.voiceURI, textContent: V.shortVoiceName(x.name), selected: !v.cloudVoice && v.voiceURI === x.voiceURI })));
    voice.append(device);
    voice.onchange = () => changeVoice(name, voice.value.startsWith('cloud:')
      ? { cloudVoice: voice.value.slice('cloud:'.length) }
      : { cloudVoice: '', voiceURI: voice.value });

    // Google 목소리는 높낮이를 바꿀 수 없어 성격 프리셋·높낮이는 이 기기 음성일 때만 보여 줌
    box.append(...(v.cloudVoice ? [] : [preset]), voice,
      ...(v.cloudVoice ? [] : [slider('높낮이', 0.5, 2, 0.05, v.pitch, (val) => changeVoice(name, { pitch: val, persona: 'custom' }))]),
      slider('속도', VC.MIN_RATE, VC.MAX_RATE, 0.05, Math.min(VC.MAX_RATE, Math.max(VC.MIN_RATE, v.rateScale)), (val) => changeVoice(name, { rateScale: val, persona: 'custom' })));
    if (cfg.profile) box.append(profileNote(cfg.profile));
    if (isClash) box.append(el('div', { className: 'clash', textContent: '⚠ 다른 상대 배역과 목소리가 거의 같아요' }));
    return box;
  }

  function slider(label, min, max, step, value, onCommit) {
    const wrap = el('label', { className: 'slider' });
    const out = el('span', { textContent: value.toFixed(2) });
    const input = el('input', { type: 'range', min, max, step, value });
    input.oninput = () => { out.textContent = (+input.value).toFixed(2); };
    input.onchange = () => onCommit(+input.value);
    wrap.append(label + ' ', input, out);
    return wrap;
  }

  function changeVoice(name, patch) {
    noteVoiceChange(name, patch);
    setCast(name, patch);
    previewVoice(name);
  }

  // ---------- AI 분석 피드백 (Langfuse 점수) ----------
  // 서버에 Langfuse가 켜져 있어 분석 결과에 traceId가 있을 때만 보냄. 서버가 받았으면 true (네트워크 오류·429 등은 false)
  async function sendFeedback({ traceId, observationId }, name, value, comment) {
    try {
      const res = await fetch('/api/feedback', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, keepalive: true,
        body: JSON.stringify({ traceId, ...(observationId ? { observationId } : {}), name, value, ...(comment ? { comment } : {}) }),
      });
      return res.ok;
    } catch (_) { return false; }
  }

  // 결과 아래 '도움이 됐나요? 👍 / 👎' (결과 하나에 한 번만, 보낸 뒤에는 고맙다는 말만. 못 보냈으면 다시 누를 수 있음)
  function renderFeedback(boxId, trace, onVote, failed) {
    const box = $(boxId);
    box.textContent = '';
    box.hidden = !(trace && trace.traceId);
    if (box.hidden) return;
    if (trace.vote === 0 || trace.vote === 1) {
      box.textContent = trace.vote ? '👍 의견 고마워요!' : '👎 의견 고마워요. 더 나아지게 할게요.';
      return;
    }
    const up = el('button', { className: 'ghost', textContent: '👍 좋아요' });
    const down = el('button', { className: 'ghost', textContent: '👎 별로예요' });
    up.onclick = () => { up.disabled = down.disabled = true; onVote(1); };
    down.onclick = () => { up.disabled = down.disabled = true; onVote(0); };
    box.append(failed ? '⚠ 의견을 보내지 못했어요. 잠시 뒤 다시 눌러 주세요. ' : '이 분석이 도움이 됐나요? ', up, down);
  }

  // 보내기에 성공했을 때만 '보냄'으로 저장 (실패하면 버튼을 다시 보여 줌)
  async function vote(key, boxId, onVote, value) {
    const t = state[key];
    if (!t || t.vote === 0 || t.vote === 1) return;
    const ok = await sendFeedback(t, 'user-feedback', value);
    if (state[key] !== t) return;   // 그사이 새 분석으로 바뀌었으면 버림
    if (ok) update({ [key]: { ...t, vote: value } });
    renderFeedback(boxId, state[key], onVote, !ok);
  }
  const voteCast = (value) => vote('aiTrace', 'ai-feedback', voteCast, value);
  const voteInsight = (value) => vote('insightTrace', 'insight-feedback', voteInsight, value);

  // AI가 추천한 목소리를 다른 목소리로 바꾸면 알림 (같은 분석의 같은 배역은 한 번만, AI 추천이 없던 배역은 보내지 않음)
  // 바로 '보냄'으로 표시해 겹쳐 보내지 않고, 못 보냈으면 표시를 되돌려 다음에 바꿀 때 다시 보냄
  function noteVoiceChange(name, patch) {
    const t = state.aiTrace;
    if (!t || !('cloudVoice' in patch)) return;
    const recommended = t.picks[name];
    if (!recommended || patch.cloudVoice === recommended || t.changed.includes(name)) return;
    update({ aiTrace: { ...t, changed: [...t.changed, name] } });
    sendFeedback(t, 'voice-changed', 1, `${name}: ${recommended} → ${patch.cloudVoice || '이 기기 음성'}`).then((ok) => {
      const now = state.aiTrace;
      if (!ok && now && now.traceId === t.traceId) update({ aiTrace: { ...now, changed: now.changed.filter((n) => n !== name) } });
    });
  }

  function previewVoice(name) {
    const sampleLine = state.items.find((i) => i.type === 'line' && i.character === name);
    S.speak(sampleLine ? sampleLine.text : name, voiceCfg(name, null));
  }

  // AI가 읽어 낸 인물 정보: "남성 · 20대 — 소심하지만 야심 있는 회사원" (누르면 말투·추천 이유까지)
  function profileNote(p) {
    const gender = p.gender === 'male' ? '남성' : p.gender === 'female' ? '여성' : '성별 모름';
    const box = el('details', { className: 'profile' });
    box.append(el('summary', { textContent: `🤖 ${gender} · ${p.age} — ${p.personality}` }),
      el('p', { textContent: '말투: ' + p.speech }), el('p', { textContent: '목소리 추천 이유: ' + p.reason }));
    return box;
  }

  // AI 분석 1회(1,000원)의 한도 (analyze.js와 같게). 넘으면 서버까지 보내지 않고 바로 안내
  const AI_MAX_SCRIPT_CHARS = 35_000;
  const AI_MAX_CHARACTERS = 12;
  const AI_TOO_LONG = `대본이 너무 깁니다(${AI_MAX_SCRIPT_CHARS.toLocaleString()}자까지). 막이나 장면을 나눠서 분석해 주세요.`;
  const AI_TOO_MANY = `AI 분석은 배역 ${AI_MAX_CHARACTERS}명까지예요. 주요 배역만 골라 주세요. 나머지는 기본 목소리로 읽어 줍니다.`;
  const scriptTooLong = () => state.text.trim().length > AI_MAX_SCRIPT_CHARS;   // 서버도 앞뒤 공백을 빼고 셈

  // AI 분석에 보낼 배역: 12명 이하면 모두, 넘으면 사용자가 고른 배역 (고르기 전에는 대사 많은 순 12명)
  function aiCastNames() {
    const all = K.listCharacters(state.items).map((c) => c.name);
    if (all.length <= AI_MAX_CHARACTERS) return all;
    const picked = (state.aiPick || []).filter((n) => all.includes(n)).slice(0, AI_MAX_CHARACTERS);
    return picked.length ? picked : all.slice(0, AI_MAX_CHARACTERS);
  }

  // 긴 대본 안내에 붙이는 서재 버튼 (서재 작품은 막·장 하나씩 불러올 수 있음)
  function libraryLink() {
    const btn = el('button', { className: 'ghost', textContent: '📚 서재에서 막·장 하나만 불러오기' });
    btn.onclick = openLibrary;
    return btn;
  }

  // 배역이 12명을 넘을 때만: AI 분석에 보낼 배역 고르기 (12명을 고르면 나머지 칸은 잠김)
  function renderAiPick(chars) {
    const box = $('ai-pick');
    box.hidden = !CT.available || chars.length <= AI_MAX_CHARACTERS;
    if (box.hidden) return;
    const picked = new Set(aiCastNames());
    $('ai-pick-title').textContent = `🤖 ${AI_TOO_MANY} 대사가 많은 순으로 ${AI_MAX_CHARACTERS}명을 골라 두었어요.`;
    const list = $('ai-pick-list');
    list.textContent = '';
    const boxes = chars.map(({ name, lines }) => {
      const cb = el('input', { type: 'checkbox', checked: picked.has(name) });
      const label = el('label', { className: 'ai-pick-item' });
      label.append(cb, ` ${name} (${lines})`);
      list.append(label);
      return { name, cb };
    });
    const btn = $('btn-ai-pick');
    const sync = () => {
      const chosen = boxes.filter((b) => b.cb.checked).map((b) => b.name);
      boxes.forEach((b) => { b.cb.disabled = !b.cb.checked && chosen.length >= AI_MAX_CHARACTERS; });
      btn.disabled = !chosen.length;
      btn.textContent = `🤖 고른 ${chosen.length}명으로 AI 분석 다시 하기`;
      return chosen;
    };
    boxes.forEach((b) => { b.cb.onchange = () => update({ aiPick: sync() }); });
    sync();
    btn.onclick = analyzeCast;
  }

  // 대본을 서버(Claude)로 보내 배역마다 성격을 읽고 목소리를 추천받아 바로 적용 (대본 분석 때 자동으로 불림)
  async function analyzeCast() {
    const names = aiCastNames();
    if (!names.length) return;
    if (scriptTooLong()) return setAiStatus(`⚠ ${AI_TOO_LONG} 목소리는 자동으로 나눠 두었어요.`, true, libraryLink());
    const script = state.text;
    setAiStatus('🤖 AI가 대본을 읽고 배역에 맞는 목소리를 고르는 중… (긴 대본은 30초~1분, 그동안은 자동으로 나눈 목소리로 들을 수 있어요)');
    try {
      const res = await fetch('/api/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ script, characters: names, lang: scriptLang() }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `분석 실패 (${res.status})`);
      if (state.text !== script) return;   // 기다리는 사이 다른 대본을 분석했으면 버림
      const cast = { ...state.cast };
      const picks = {};   // AI가 추천한 목소리 (사용자가 바꾸면 피드백으로 보냄)
      body.characters.forEach((c) => {
        const { name: sent, voice, rate, ...profile } = c;
        const name = cast[sent] ? sent : names.find((n) => n.slice(0, 40) === sent);  // 서버는 긴 이름을 40자로 자름
        if (!name) return;
        cast[name] = { ...cast[name], profile, ...(voice ? { cloudVoice: voice, rateScale: rate, persona: 'ai' } : {}) };
        if (voice) picks[name] = voice;
      });
      update({ cast, aiTrace: body.traceId ? { traceId: body.traceId, observationId: body.observationId || null, picks, vote: null, changed: [] } : null });
      renderCast();
      setAiStatus(`✅ ${body.characters.length}명의 배역을 분석해 목소리를 골랐어요. 🔊로 들어 보고 마음에 안 들면 바꾸세요.`);
    } catch (err) {
      if (state.text !== script) return;
      setAiStatus(`⚠ ${err.message || 'AI 분석에 실패했습니다.'} 목소리는 자동으로 나눠 두었어요. 대본 탭에서 '대본 분석'을 다시 누르면 AI 분석을 다시 시도합니다.`, true);
    }
  }

  function setAiStatus(text, isError, extra) {
    const box = $('ai-status');
    box.hidden = !text;
    box.textContent = text;
    if (extra) box.append(' ', extra);
    box.classList.toggle('error', !!isError);
  }

  function setCast(name, patch) {
    update({ cast: { ...state.cast, [name]: { ...state.cast[name], ...patch } } });
    renderCast();
    enableTabs();
  }

  function renameChar(from, to) {
    if (!to || to === from) return renderCast();
    const items = K.renameCharacter(state.items, from, to);
    const cast = { ...state.cast };
    if (!cast[to]) cast[to] = { ...cast[from] };
    delete cast[from];
    update({ items, cast });
    renderCast();
  }

  // 대사 속 괄호 지문: 옵션과 상관없이 항상 화면에 보이고 해설 목소리로 읽음.
  // ('지문도 읽어 주기' 옵션은 따로 떨어진 지문 줄만 정함)
  // 채점·말 끝 기다리기는 항상 지문을 뺀 대사로 (지문을 소리 내 읽을 필요 없음)
  const speechOf = (item) => K.spokenText(item.text);
  const shownText = (item) => item.text;  // 대사 속 괄호 지문은 옵션과 상관없이 항상 보여 줌
  // 대사 맨 앞 괄호("(웃으며) 그래요")는 note로 따로 저장됨. 대본 목록과 낭독에는 다시 붙여 넣음
  // (대사 카드에는 이름 옆 쪽지로 이미 보이므로 카드 본문에는 넣지 않음)
  const withNote = (item) => (item.note ? `(${item.note}) ${item.text}` : item.text);
  const listText = withNote;

  // 첫 글자 힌트: 외울 대사만 줄이고, 보이는 지문은 그대로 둠 ("그… (웃으며) 가…")
  function hintText(item) {
    return K.splitAsides(item.text).map((p) => (p.aside ? `(${p.text})` : K.firstLetterHint(p.text))).join(' ');
  }

  async function speakLine(item, token) {
    for (const part of K.splitAsides(withNote(item))) {
      if (token !== runToken || !part.text) continue;
      await S.speak(part.text, part.aside ? voiceCfg(NARRATOR) : voiceCfg(item.character, item));
    }
  }

  async function speakAsides(item, token) {
    for (const part of K.splitAsides(item.text)) {
      if (token === runToken && part.aside && part.text) await S.speak(part.text, voiceCfg(NARRATOR));
    }
  }

  // 배역 중 누구라도 Google 목소리를 쓰면 해설도 Google 목소리로 (음질을 맞춤)
  function narratorVoice() {
    return CT.available && Object.values(state.cast).some((c) => c.cloudVoice && !c.mine)
      ? { ...NARRATOR_VOICE, cloudVoice: VC.narratorVoiceId(scriptLang()) } : NARRATOR_VOICE;
  }

  function voiceCfg(name, item) {
    const v = name === NARRATOR ? narratorVoice() : V.resolveVoice(state.cast[name]);
    const emotion = item ? K.detectEmotion(item.note) : null;
    return { ...v, rate: state.opts.rate, emotionKey: emotion && emotion.key };
  }

  function bindOptions() {
    const o = state.opts;
    $('opt-mode').value = o.mode;
    renderStagedGuide();
    $('opt-threshold').value = o.threshold;
    $('opt-keep-going').value = o.keepGoing ?? DEFAULT_KEEP_GOING;  // 이 옵션이 생기기 전에 저장된 설정은 기본값
    $('opt-rate').value = o.rate;
    $('opt-directions').checked = o.directions;
    $('opt-ai-image').checked = o.aiImage;
    $('opt-flow').checked = o.flow !== false;
    $('opt-avatar').value = avatarStyle();
    const recordLocked = RECORD_BLOCKS_SCORING && !cloudReady;
    $('opt-record').checked = o.record !== false && !recordLocked;
    $('opt-record').disabled = recordLocked;
    $('opt-record-note').hidden = !RECORD_BLOCKS_SCORING;
    $('opt-record-note').textContent = cloudReady ? NOTE_PHONE_CLOUD : NOTE_PHONE_LOCAL;
    const sync = () => {
      const avatarChanged = $('opt-avatar').value !== avatarStyle();
      update({ opts: { ...state.opts, mode: $('opt-mode').value, threshold: +$('opt-threshold').value, keepGoing: +$('opt-keep-going').value, rate: +$('opt-rate').value,
        directions: $('opt-directions').checked, aiImage: $('opt-ai-image').checked, avatar: $('opt-avatar').value, flow: $('opt-flow').checked,
        record: recordLocked ? o.record : $('opt-record').checked } });  // 휴대폰에서 강제로 끈 건 저장하지 않음
      if (avatarChanged) renderCast();
      $('transcript').dataset.mode = state.opts.mode;
      renderStagedGuide();
      $('opt-threshold-val').textContent = state.opts.threshold + '%';
      $('opt-keep-going-val').textContent = state.opts.keepGoing + '%';
      $('opt-rate-val').textContent = state.opts.rate.toFixed(1) + '×';
      if (!$('opt-record').checked) R.release();  // 녹음을 끄면 열어 둔 마이크도 바로 놓아 줌
    };
    ['opt-mode', 'opt-threshold', 'opt-keep-going', 'opt-rate', 'opt-directions', 'opt-ai-image', 'opt-avatar', 'opt-record', 'opt-flow'].forEach((id) => { $(id).oninput = sync; $(id).onchange = sync; });
    sync();
    bindOptionHelp();
  }

  // ⓘ를 누르면 옵션 설명을 펼치고 다시 누르면 접음
  function bindOptionHelp() {
    document.querySelectorAll('.info-btn').forEach((btn) => {
      btn.onclick = () => {
        const help = $(btn.dataset.help);
        help.hidden = !help.hidden;
        btn.setAttribute('aria-expanded', String(!help.hidden));
      };
    });
  }

  // ---------- 4. 작품 분석 (초목표·관계도) ----------
  let insightSvg = null;

  const INSIGHT_TAB = '4. 분석';

  function goInsight() {
    showView('insight');
    setInsightTabMark('');  // 다른 탭에 있는 동안 끝난 결과(✅)를 봤으니 표시를 지움
    renderInsight();
  }

  // 분석이 진행 중(⏳)이거나 다른 탭에 있는 동안 끝났으면(✅) 탭 이름 옆에 표시
  function setInsightTabMark(mark) {
    document.querySelector('[data-view=insight]').textContent = mark ? `${INSIGHT_TAB} ${mark}` : INSIGHT_TAB;
  }

  function renderInsight() {
    const lineCounts = Object.fromEntries(K.listCharacters(state.items).map((c) => [c.name, c.lines]));
    insightSvg = IV.render($('insight-body'), state.insight, { lineCounts, mine: new Set(myNames()), onEdit: editInsight });
    $('insight-actions').hidden = !state.insight;
    renderFeedback('insight-feedback', state.insight && state.insightTrace, voteInsight);
  }

  // 칸을 고치면 바로 저장 (화면은 다시 그리지 않아 글을 쓰는 중에 커서가 튀지 않음)
  function editInsight(pathKeys, value) {
    update({ insight: setIn(state.insight, pathKeys, value) });
  }

  function setIn(obj, [key, ...rest], value) {
    const copy = Array.isArray(obj) ? [...obj] : { ...obj };
    copy[key] = rest.length ? setIn(obj[key], rest, value) : value;
    return copy;
  }

  async function runInsight() {
    const btn = $('btn-insight');
    const names = aiCastNames();
    if (!names.length) return;
    if (scriptTooLong()) return setInsightStatus('⚠ ' + AI_TOO_LONG, true, libraryLink());
    if (state.insight && !confirm('지금 분석(직접 고친 내용 포함)을 새 분석으로 바꿀까요?')) return;
    const script = state.text;
    btn.disabled = true;
    // 진행 시간을 1초마다 올려 멈춘 게 아님을 보여 줌. 다른 탭에 가도 분석은 계속되고 결과는 받는 즉시 저장됨
    const started = Date.now();
    const tick = () => {
      const secs = Math.round((Date.now() - started) / 1000);
      setInsightStatus(`🤖 대본을 읽고 초목표와 관계를 정리하는 중… ${secs}초 지남 (긴 대본은 1분 안팎). 다른 탭에 가도 계속 진행되고, 끝나면 결과가 저장돼요.`);
    };
    tick();
    const timer = setInterval(tick, 1000);
    setInsightTabMark('⏳');
    let finished = '';
    try {
      const res = await fetch('/api/insight', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ script, characters: names, lang: scriptLang() }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `분석 실패 (${res.status})`);
      if (state.text !== script) throw new Error('분석하는 사이에 대본이 바뀌어 이 결과는 쓰지 않았어요. 다시 눌러 주세요.');
      const { traceId, observationId, ...insight } = body;   // traceId·observationId는 피드백용으로 따로 둠 (분석 내용에 섞지 않음)
      update({ insight, insightTrace: traceId ? { traceId, observationId: observationId || null, vote: null } : null });
      renderInsight();
      const secs = Math.round((Date.now() - started) / 1000);
      setInsightStatus(`✅ ${secs}초 만에 작품 초목표, 배역 ${body.characters.length}명, 관계 ${body.relationships.length}개를 정리했어요. 칸을 눌러 직접 고칠 수 있어요.`);
      finished = '✅';
    } catch (err) {
      setInsightStatus('⚠ ' + (err.message || 'AI 분석에 실패했습니다.'), true);
      finished = '⚠';
    } finally {
      clearInterval(timer);
      btn.disabled = false;
      setInsightTabMark($('view-insight').classList.contains('active') ? '' : finished);
    }
  }

  async function copyInsightText() {
    const text = IV.toText(state.insight, new Set(myNames()));
    try {
      await navigator.clipboard.writeText(text);
      setInsightStatus('📋 분석 내용을 복사했어요. 노션·메신저에 붙여 넣으세요.');
    } catch (_) {
      setInsightStatus('⚠ 복사하지 못했어요. 브라우저가 복사를 막았을 수 있어요.', true);
    }
  }

  function setInsightStatus(text, isError, extra) {
    const box = $('insight-status');
    box.hidden = !text;
    box.textContent = text;
    if (extra) box.append(' ', extra);
    box.classList.toggle('error', !!isError);
  }

  // ---------- 3. 연습 ----------
  // 태블릿·휴대폰에서 처음 연습 화면을 열면 이어폰을 권함 (닫으면 이 창에서는 다시 안 보임)
  const TIP_KEY = 'acting-practice-earphone-tip';
  function maybeShowEarphoneTip() {
    let closed = false;
    try { closed = sessionStorage.getItem(TIP_KEY) === 'closed'; } catch (_) { /* 저장 불가 브라우저 */ }
    $('earphone-tip').hidden = closed || !(PHONE_OS || navigator.maxTouchPoints > 1);
  }
  function closeEarphoneTip() {
    $('earphone-tip').hidden = true;
    try { sessionStorage.setItem(TIP_KEY, 'closed'); } catch (_) { /* 저장 불가 브라우저 */ }
  }

  function goPractice() {
    maybeShowEarphoneTip();
    if (!myNames().length) { alert('내 역할을 하나 이상 체크해 주세요.'); return; }
    showView('practice');
    renderTranscript();
    renderRangeOptions();
    renderItem(state.items[state.index] || state.items[0]);
    if (!S.canListen) setMic('⚠ 이 브라우저는 음성 인식을 지원하지 않습니다. Chrome·Edge·Safari를 쓰거나, 대사를 말한 뒤 ⏭를 누르세요.');
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 연습 범위(전체·장면·약한 대사)를 차례로 진행. 반복이면 범위 끝에서 처음으로 (한 바퀴마다 범위를 다시 계산)
  // 연습하는 동안 화면이 꺼지지 않게 (태블릿·휴대폰은 말하는 동안 손을 안 대서 꺼짐). 지원 안 하는 브라우저는 그냥 넘어감
  let wakeLock = null;
  let keepAwake = false;
  async function keepScreenOn(on) {
    keepAwake = on;
    try {
      if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        const lock = await navigator.wakeLock.request('screen');
        if (!keepAwake) { lock.release(); return; }   // 기다리는 사이 연습을 멈췄으면 바로 놓음
        wakeLock = lock;
        lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; });
      } else if (!on && wakeLock) {
        const lock = wakeLock;
        wakeLock = null;
        await lock.release();
      }
    } catch (_) { wakeLock = null; }
  }
  // 다른 앱에 갔다 오면 브라우저가 잠금을 풀어 버리므로, 연습 중이면 다시 잡음
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && keepAwake) keepScreenOn(true); });

  async function play() {
    const token = ++runToken;
    keepScreenOn(true);
    waiting = false;
    finishWhenScored = false;   // 다시 시작하면 '점수 모으는 중' 화면을 기다리지 않음
    setRetryButtons(false);
    let plan = practicePlan();
    const start = PP.startIndex(plan, state.index);
    if (start < 0) { showNoWeakLines(); return; }
    if (start !== state.index) { update({ index: start }); renderItem(state.items[start]); }
    $('btn-play').textContent = '⏸ 일시정지';
    const startedAt = Date.now();
    try {
      while (token === runToken) {
        const outcome = await step(state.items[state.index], token);
        if (token !== runToken) return;
        if (outcome === 'wait') { waiting = true; $('btn-play').textContent = '▶ 계속'; return; }
        let next = PP.nextIndex(plan, state.index, state.opts.loop);
        if (next >= 0 && next <= state.index) { plan = practicePlan(); next = plan.length ? plan[0] : -1; }  // 한 바퀴 돎: 통과한 약한 대사는 빠짐
        if (next < 0) break;
        update({ index: next });
      }
      if (token === runToken) { update({ index: state.items.length }); finish(); }
    } finally {
      LOG.addTime(Date.now() - startedAt);
    }
  }

  // keepMic: 대사를 옮겨 다닐 때(⏭·통과 처리) 서버 채점이면 마이크를 열어 둠 (닫았다 열면 휴대폰이 허용 창을 다시 띄우기도 함)
  function stopPlayback({ keepMic = false } = {}) {
    runToken++;
    keepScreenOn(false);
    waiting = false;
    $('btn-done-speaking').hidden = true;
    if (avatarStage) avatarStage.talk(false);
    S.stopSpeaking();
    if (keepMic) R.discard(); else R.release();  // 연습을 멈추면 마이크를 놓아 다른 앱·음성 인식이 쓸 수 있게 함
    R.stopPlaying();
    resetReplayButton();
    if (listener) { listener.stop(); listener = null; }
    setMic('');
    $('btn-play').textContent = '▶ 시작';
  }

  // 앞으로 읽을 상대 대사·지문 몇 개를 미리 받아 두어 대사 사이 끊김을 줄임 (Google 목소리일 때만 실제로 받음)
  const PREFETCH_AHEAD = 3;
  function prefetchAhead(from) {
    state.items.slice(from, from + PREFETCH_AHEAD).forEach((item) => {
      if (item.type === 'direction' && state.opts.directions) S.prefetch(item.text, voiceCfg(NARRATOR));
      if (item.type !== 'line' || !state.cast[item.character]) return;
      if (state.cast[item.character].mine) { if (item.note) S.prefetch(item.note, voiceCfg(NARRATOR)); return; }
      K.splitAsides(withNote(item)).forEach((p) => S.prefetch(p.text, p.aside ? voiceCfg(NARRATOR) : voiceCfg(item.character, item)));
    });
  }

  async function step(item, token) {
    renderItem(item);
    prefetchAhead(state.index);
    if (item.type === 'scene') { await sleep(900); return 'next'; }
    if (item.type === 'direction') {
      if (state.opts.directions) { setRowPhase('speaking'); await S.speak(item.text, voiceCfg(NARRATOR)); setRowPhase(''); } else await sleep(700);
      return 'next';
    }
    if (!state.cast[item.character].mine) {
      setRowPhase('speaking');
      await speakLine(item, token);
      setRowPhase('');
      return 'next';
    }
    // 내 대사 맨 앞 괄호 지문("(웃으며) …")은 말하기 전에 해설 목소리로 읽어 줌 (중간 괄호는 내가 말하는 중이라 화면으로만)
    if (item.note) { setRowPhase('speaking'); await S.speak(item.note, voiceCfg(NARRATOR)); setRowPhase(''); if (token !== runToken) return 'stop'; }
    if (!speechOf(item)) { await speakAsides(item, token); return 'next'; }   // 내 대사가 지문뿐이면 지문만 읽고 넘어감
    // 단계별 외우기 ①: 아직 못 외운 대사는 내 배역 목소리로 먼저 들려주고 따라 말하게 함
    if (state.opts.mode === 'staged' && MZ.stageOf(state.lineStage, state.index) === 0) {
      setRowPhase('speaking');
      for (const part of K.splitAsides(item.text)) {
        if (token !== runToken) return 'stop';
        if (part.text) await S.speak(part.text, part.aside ? voiceCfg(NARRATOR) : voiceCfg(item.character, item));
      }
      setRowPhase('');
      if (token !== runToken) return 'stop';
    }
    if (!S.canListen) return 'wait';
    return listenForLine(item, token);
  }

  async function listenForLine(item, token) {
    const threshold = state.opts.threshold / 100;
    if (!(await hasMicrophone())) {
      if (token !== runToken) return 'wait';
      setMic(NO_MIC_MESSAGE);
      setRetryButtons(true);
      return 'wait';
    }
    // 상대 대사(스피커 소리)의 끝부분이 마이크에 섞이지 않게 잠깐 쉬고 듣기 시작
    await sleep(POST_SPEECH_GAP_MS);
    if (token !== runToken) return 'wait';
    if (useCloudScoring()) return listenViaServer(item, token, threshold);
    // 휴대폰은 녹음용으로 열어 둔 마이크가 있으면 내장 인식에 무음만 들어감 → 내장 인식 전에 놓아 줌
    if (RECORD_BLOCKS_SCORING) R.release();
    const recording = await startRecording();
    if (token !== runToken) { R.discard(); return 'wait'; }
    setMic((recording ? '⏺ 녹음 중 · ' : '') + '듣고 있어요… 대사를 말해 주세요.', true);
    prepareLiveLine(item);
    listener = S.listen({
      lang: lineLocale(item),
      onInterim: (t) => showInterim(item, t),
      shouldStopEarly: (t) => K.similarity(speechOf(item), t) >= Math.max(threshold, 0.9),
      silenceMs: K.silenceForLine(speechOf(item)),
      maxMs: K.takeMsForLine(speechOf(item)),
      // 대사를 아직 다 안 했으면 잠깐 쉬어도(연기 호흡) 끝내지 않음 — 거의 다 했을 때만 보통 쉼에서 채점
      shouldKeepListening: (heard, idleMs, elapsedMs) => K.keepListening({
        coverage: coverageOf(item, heard), idleMs, elapsedMs,
        silenceMs: K.silenceForLine(speechOf(item)), maxMs: K.takeMsForLine(speechOf(item)),
      }),
      pickAlternative: (soFar, alternatives) => K.bestAlternative(speechOf(item), soFar, alternatives),
    });
    let spoken = '';
    const trace = listener.trace;
    try { spoken = await listener.promise; } catch (err) {
      R.discard();
      if (token !== runToken) return 'wait';
      setMic(micErrorMessage(err.message) + diagnosis(trace));
      return 'wait';
    }
    const endedBy = listener.endReason;
    listener = null;
    if (token !== runToken) { R.discard(); return 'wait'; }
    const take = recording ? await R.stop() : null;
    if (take) saveTake(state.index, take);
    // 내장 인식이 아무것도 못 알아들었는데(짧은 대사에서 잦음) 녹음이 있으면 서버에 한 번 더 맡김
    if (!spoken.trim() && take && cloudReady) {
      spoken = await transcribeTake(item, take);
      if (token !== runToken) return 'wait';
    }
    return judgeLine(item, spoken, threshold, diagnosis(trace), endedBy);
  }

  async function transcribeTake(item, take) {
    setMic('⏳ 채점 중…', true);
    try {
      return pickFromSegments(speechOf(item), await C.transcribeRecording(take, { hint: speechOf(item), lang: lineLocale(item) }));
    } catch (_) { return ''; }   // 서버도 안 되면 내장 인식 결과(빈 말)로 채점
  }

  const ACTING_PACE = 1.5;
  const QUICK_END_SILENCE_MS = 1200;

  // 휴대폰 + 서버: 녹음 → 말이 끝나면 자동 정지 → 서버가 글자로 바꿔 줌 → 채점. 녹음은 다시 듣기에 그대로 씀
  async function listenViaServer(item, token, threshold) {
    // 다 말했으면 ✔로 바로 채점 (침묵을 기다리지 않음). 태블릿·휴대폰에서 대사마다 1~2초씩 줄어듦
    setMic('⏺ 녹음 중 · 대사를 말해 주세요. 다 말했으면 ✔를 누르면 바로 넘어가요.', true);
    $('btn-done-speaking').hidden = false;
    // 실시간 인식: 말하는 동안 낱말을 칠하고, 대사를 끝까지 말하면 침묵을 기다리지 않고 바로 채점 (안 되면 녹음 업로드로)
    const live = cloudStream && C.streamUsable();
    if (live) prepareLiveLine(item);
    listener = C.listen({
      stream: live,
      onInterim: (t) => { if (token === runToken) showInterim(item, t); },
      // 거의 그대로 말했고 마지막 낱말까지 들렸을 때만 (끝 음절을 말하기 전에 녹음이 끊기지 않게)
      shouldStopEarly: (t) => K.similarity(speechOf(item), t) >= Math.max(threshold, 0.9) && coverageOf(item, t) >= 1,
      shouldKeepListening: (heard, idleMs, elapsedMs) => K.keepListening({
        coverage: coverageOf(item, heard), idleMs, elapsedMs,
        silenceMs: K.silenceForLine(speechOf(item)), maxMs: K.takeMsForLine(speechOf(item)),
      }),
      lang: lineLocale(item),
      hint: speechOf(item),
      silenceMs: K.silenceForLine(speechOf(item)),
      maxMs: K.takeMsForLine(speechOf(item)),   // 긴 대사도 끝까지 녹음
      minMs: K.minSpeakMsForLine(speechOf(item)),   // 대사 중간에 숨 고르느라 조용해져도 끝내지 않음
      // 연기 속도로 다 말했을 시간이 지나면 짧게만 쉬어도 바로 넘어감. 보통 말 속도(글자당 0.2초)·0.8초 쉼으로 잡았더니
      // 천천히 쉬어 가며 하는 대사가 중간에 끊겼음 → 1.5배 느린 속도까지 기다리고, 끝 판단 쉼도 1.2초로 (급하면 ✔)
      quickAfterMs: Math.round(K.typicalSpeakMsForLine(speechOf(item)) * ACTING_PACE),
      quickSilenceMs: QUICK_END_SILENCE_MS,
      blindMs: K.blindTakeMsForLine(speechOf(item)),   // 소리 크기를 못 재는 휴대폰: 대사 길이만큼만 녹음하고 넘어감
      onPhase: (phase, ms) => {
        if (token !== runToken) return;
        // 소리 크기를 못 재거나(blind) 정해진 시간 녹음(timed)일 때는 ✔를 눌러 바로 넘어갈 수 있게
        $('btn-done-speaking').hidden = phase !== 'timed' && phase !== 'blind';
        if (phase === 'timed') setMic(`⏺ 녹음 중 · 대사를 말해 주세요 (최대 ${Math.round(ms / 1000)}초, 다 말했으면 ✔)`, true);
        else if (phase === 'blind') setMic('⏺ 녹음 중 · 다 말했으면 ✔를 누르면 바로 넘어가요', true);
        else setMic('⏳ 채점 중…', true);
      },
    });
    const diag = listener.diag;
    // 대화하듯 이어 하기: 녹음이 끝나면 채점을 기다리지 않고 바로 다음 대사로. 점수는 뒤에서 매겨 목록·마지막에 모아 보여 줌
    if (state.opts.flow !== false) {
      const blob = await listener.recorded;
      if (token !== runToken) return 'wait';
      if (blob) {
        const scoring = listener.promise;
        listener = null;   // 다음 대사로 옮겨도 이 채점(업로드)은 멈추지 않게
        if (state.opts.record !== false) saveTake(state.index, blob);
        scoreLater(state.index, item, scoring, threshold);
        setMic('✔ 들었어요');
        return 'next';
      }
      // 말소리가 없었으면 아래에서 기존처럼 멈추고 다시 말하기를 기다림
    }
    let result;
    try { result = await listener.promise; } catch (err) {
      listener = null;
      if (token !== runToken) return 'wait';
      setMic(cloudErrorMessage(err) + cloudDiagnosis(diag));
      setRetryButtons(true);
      return 'wait';
    }
    listener = null;
    if (token !== runToken) return 'wait';
    if (result.blob && state.opts.record !== false) saveTake(state.index, result.blob);   // 녹음을 꺼 두면 채점에만 쓰고 남기지 않음
    const endedBy = { 'speech-end': 'pause', max: 'max', timed: 'max', matched: 'matched' }[diag.outcome] || '';
    return judgeLine(item, pickFromSegments(speechOf(item), result), threshold, cloudDiagnosis(diag), endedBy);
  }

  // 점수가 낮을 때 왜 듣기를 끝냈는지 알려 줌 (말하는 중에 끊겼는지 확인용)
  const END_REASONS = {
    pause: '말이 멈춰서', max: '이 대사의 최대 녹음 시간이 지나서', matched: '대사를 끝까지 말한 것으로 들려서', 'phone-ended': '휴대폰이 듣기를 끝내서',
    'no-speech': '말소리가 안 들려서', aborted: '듣기가 중단돼서',
  };
  const endNote = (endedBy) => (END_REASONS[endedBy] ? ` · 듣기 종료: ${END_REASONS[endedBy]}` : '');

  // 서버가 구간마다 준 인식 후보 중 대사에 가장 가까운 것을 앞에서부터 골라 이어 붙임
  function pickFromSegments(line, result) {
    if (!result.segments || !result.segments.length) return result.text;
    return result.segments.reduce((soFar, alternatives) => `${soFar} ${K.bestAlternative(line, soFar, alternatives)}`.trim(), '');
  }

  // 서버 채점이 실패했을 때: 오디오 상태, 들린 최대 소리 크기, 무음 감지 결과, 업로드 크기
  function cloudDiagnosis(d) {
    const upload = d.uploadKB === null ? '업로드 안 함' : `업로드 ${d.uploadKB}KB`;
    return `\n[진단] ${PHONE_OS} 서버채점 · 오디오 ${d.ctx || '?'} · 최대 ${d.peak.toFixed(4)} / 기준 ${d.threshold.toFixed(4)} · ${d.outcome || '?'} · ${upload}${d.stream ? ` · 실시간 ${d.stream}` : ''}`;
  }

  const flowMode = () => state.opts.flow !== false;

  // 휴대폰 + 서버일 때는 모든 대사를 서버로 채점. 긴 대사만 내장 인식으로 돌리면 대사마다 마이크를 닫았다 다시 열어
  // 휴대폰이 마이크 허용 창을 매번 띄웠음 → 녹음 한 가지로만 들어서 마이크를 연습 내내 열어 둠
  function useCloudScoring() {
    return RECORD_BLOCKS_SCORING && cloudReady && R.canRecord;
  }

  async function judgeLine(item, spoken, threshold, failDetail, endedBy = '') {
    const score = K.similarity(speechOf(item), spoken);
    recordResult(state.index, score);
    noteScore(item, spoken, score, threshold);
    showDiff(item, spoken, score);
    // 대화하듯 이어 하기: 말한 게 있으면 점수와 상관없이 기다리지 않고 바로 다음 대사로 (점수는 목록·마지막에)
    if (flowMode() && spoken.trim()) { setMic(score >= threshold ? '👏' : `${Math.round(score * 100)}%`); return 'next'; }
    if (score >= threshold) { setMic('👏 좋아요!'); await sleep(700); return 'next'; }
    // 통과 기준에 못 미쳐도 '계속 진행 기준'을 넘으면 멈추지 않고 다음 대사로 (점수·틀린 곳은 남겨 두고 잠깐 보여 줌)
    if (score > (state.opts.keepGoing ?? DEFAULT_KEEP_GOING) / 100) {
      revealLine(item);
      setMic(`조금 달라요 (${Math.round(score * 100)}%). 다음 대사로 넘어가요.${endNote(endedBy)}`);
      await sleep(KEEP_GOING_PAUSE_MS);
      return 'next';
    }
    setMic(spoken ? `조금 달라요. 다시 말하거나 통과 처리할 수 있어요.${endNote(endedBy)}` : '알아들은 말이 없어요. 대사를 또렷하게 다시 말하거나, 마이크를 확인해 주세요.' + failDetail);
    revealLine(item);
    setRetryButtons(true);
    return 'wait';
  }

  function cloudErrorMessage(err) {
    if (err.name === 'NotAllowedError') return permissionMessage();
    if (err.name === 'NotFoundError') return NO_MIC_MESSAGE;
    if (err.server) return '🌐 ' + err.message + ' 🔁 다시 말하기를 누르세요.';
    return '🌐 음성을 서버로 보내지 못했습니다. 인터넷 연결을 확인하고 🔁 다시 말하기를 누르세요.';
  }

  async function startRecording() {
    if (state.opts.record === false || !R.canRecord || RECORD_BLOCKS_SCORING) return false;
    try { await R.start(); return true; } catch (err) {
      setMic(err.name === 'NotAllowedError' ? permissionMessage() : '녹음을 시작하지 못해 녹음 없이 계속합니다.');
      return false;
    }
  }

  // 마이크 장치가 하나라도 꽂혀 있는지 (권한 없이도 개수는 알 수 있음)
  async function hasMicrophone() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return true;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.some((d) => d.kind === 'audioinput');
    } catch (_) { return true; }  // 확인 불가면 일단 시도
  }

  const NO_MIC_MESSAGE = '🎤 연결된 마이크가 없습니다. 마이크(이어폰 마이크·웹캠·USB 마이크)를 연결한 뒤 🔁 다시 말하기를 누르세요. 마이크 없이 하려면 대사를 말하고 ⏭를 누르세요.';

  function permissionMessage() {
    const isAppWindow = window.matchMedia('(display-mode: standalone)').matches || window.matchMedia('(display-mode: minimal-ui)').matches;
    return isAppWindow
      ? '🚫 마이크가 차단되어 있습니다. 창 오른쪽 위 ⋯ 메뉴 → 「사이트 권한」(또는 「앱 권한」)에서 마이크를 「허용」으로 바꾼 뒤 🔁 다시 말하기를 누르세요.'
      : '🚫 마이크가 차단되어 있습니다. 주소창 왼쪽의 🔒(또는 ⓘ) 아이콘 → 마이크 「허용」으로 바꾸고 새로고침하세요.';
  }

  function saveTake(index, blob) {
    if (!blob) return;
    if (takes[index]) URL.revokeObjectURL(takes[index]);
    takes = { ...takes, [index]: URL.createObjectURL(blob) };
    $('btn-my-take').hidden = false;
    refreshTranscriptRow(index);
  }

  // 이 장면을 상대역 음성 + 내 녹음으로 이어서 재생 (내 녹음이 없으면 대사만 표시하고 잠깐 쉼)
  async function replayScene() {
    const startItem = state.items[state.index];
    if (!startItem) return;
    stopPlayback();
    const token = runToken;
    const btn = $('btn-replay-scene');
    btn.innerHTML = '⏹<span class="btn-label"> 재생 멈춤</span>';
    btn.onclick = () => { stopPlayback(); resetReplayButton(); };
    const indexes = state.items.map((it, i) => i).filter((i) => state.items[i].type === 'line' && state.items[i].scene === startItem.scene);
    for (const i of indexes) {
      if (token !== runToken) return;
      const item = state.items[i];
      update({ index: i });
      renderItem(item);
      if (state.cast[item.character].mine) {
        revealLine(item);
        setMic(takes[i] ? '🎧 내 녹음 재생 중' : '(이 대사는 녹음이 없어요)');
        if (takes[i]) await R.play(takes[i]); else await sleep(1500);
      } else {
        setMic('');
        await speakLine(item, token);
      }
    }
    if (token === runToken) { setMic('장면 재생 끝'); resetReplayButton(); }
  }

  function resetReplayButton() {
    $('btn-replay-scene').innerHTML = '🎬<span class="btn-label"> 장면 다시 듣기</span>';
    $('btn-replay-scene').onclick = replayScene;
  }

  // 인식이 실패했을 때 원인을 찾을 수 있게 이벤트 순서와 환경을 짧게 덧붙임
  function diagnosis(trace) {
    const ua = navigator.userAgent;
    const os = PHONE_OS || 'PC';
    const browser = /SamsungBrowser/.test(ua) ? 'Samsung' : /EdgA?\//.test(ua) ? 'Edge' : /CriOS|Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'etc';
    const app = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone ? '앱' : '브라우저';
    const mic = R.isMicOpen() ? ' · 녹음마이크 열림' : '';
    return `\n[진단] ${os} ${browser} ${app}${mic} · ${(trace && trace.length ? trace.join(' → ') : '이벤트 없음')}`;
  }

  function phoneOS() {
    const ua = navigator.userAgent;
    if (/android/i.test(ua)) return 'Android';
    if (/iphone|ipad|ipod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) return 'iOS';
    return '';
  }

  function micErrorMessage(code) {
    if (code === 'audio-capture') return NO_MIC_MESSAGE;
    if (code === 'not-allowed' || code === 'service-not-allowed') return permissionMessage();
    if (code === 'network') return '🌐 음성 인식 서버에 연결하지 못했습니다. 인터넷 연결을 확인하세요.';
    return '음성 인식 오류: ' + code;
  }

  function recordResult(index, score) {
    // 단계별 외우기: 통과하면 그 대사를 한 단계 올리고, 절반도 못 맞히면 한 단계 내림
    const staged = state.opts.mode === 'staged'
      ? { lineStage: { ...(state.lineStage || {}), [index]: MZ.nextStage(MZ.stageOf(state.lineStage, index), score, state.opts.threshold / 100) } }
      : {};
    // 간격 반복: 연습한 내 대사마다 다음 복습 날짜를 정함 (모드와 상관없이)
    const review = { ...(state.review || {}), [index]: RV.schedule((state.review || {})[index], score, state.opts.threshold / 100, RV.dayKey(new Date())) };
    update({ results: { ...state.results, [index]: score }, ...staged, review });
    renderReviewBadge();
    refreshTranscriptRow(index);
    if (state.opts.mode === 'staged') updateCounter();
  }

  // 뒤에서 채점하는 중인 대사(목록에 ⏳)와 채점에 실패한 대사(⚠). 다 끝나기 전에 연습이 끝나면 다 매긴 뒤 결과를 보여 줌
  let scoringRows = new Set();
  let scoringFailed = new Set();
  let finishWhenScored = false;
  function scoreLater(index, item, scoring, threshold) {
    const script = state.text;
    scoringRows = new Set(scoringRows).add(index);
    scoringFailed = new Set([...scoringFailed].filter((i) => i !== index));
    refreshTranscriptRow(index);
    scoring.then((result) => {
      if (state.text !== script) return;   // 그사이 대본을 바꿨으면 버림
      const spoken = pickFromSegments(speechOf(item), result);
      const score = K.similarity(speechOf(item), spoken);
      noteScore(item, spoken, score, threshold, index);
      recordResult(index, score);
    }).catch(() => {
      scoringFailed = new Set(scoringFailed).add(index);
    }).finally(() => {
      scoringRows = new Set([...scoringRows].filter((i) => i !== index));
      refreshTranscriptRow(index);
      if (finishWhenScored && !scoringRows.size) finish();
    });
  }

  // ---------- 연습 범위·기록 ----------
  const isMineName = (name) => !!(state.cast[name] && state.cast[name].mine);
  const weakIndexes = () => PP.weakLines(state.items, state.lineStats || {}, isMineName, state.opts.threshold / 100);
  // 오늘 복습할 내 대사 (간격 반복으로 복습 날짜가 오늘이거나 지난 대사)
  const reviewIndexes = () => RV.dueIndexes(state.review, state.items.map((it, i) => (it.type === 'line' && isMineName(it.character) ? i : -1)).filter((i) => i >= 0), RV.dayKey(new Date()));
  // 복습 범위는 약한 대사처럼 바로 앞 상대 대사와 함께 이어서 연습
  const practicePlan = () => (state.opts.range === 'review'
    ? PP.planIndexes(state.items, 'weak', { isMine: isMineName, weak: reviewIndexes() })
    : PP.planIndexes(state.items, state.opts.range || 'all', { isMine: isMineName, weak: weakIndexes() }));

  // 🔁 반복 연습 제목 옆에 오늘 복습할 개수
  function renderReviewBadge() {
    const n = reviewIndexes().length;
    $('review-badge').textContent = n ? `📅 오늘 복습 ${n}` : '';
  }
  const RANGE_TITLE_MAX = 18;

  // 채점 결과를 대사별 기록(약한 대사 판단)과 날짜별 연습 기록에 남김
  function noteScore(item, spoken, score, threshold, index = state.index) {
    update({ lineStats: PP.addScore(state.lineStats || {}, index, score) });
    const missed = K.wordDiff(speechOf(item), spoken).filter((w) => !w.ok).map((w) => w.word);
    LOG.record({ score, passed: score >= threshold, missed });
    renderRangeOptions();
  }

  function renderRangeOptions() {
    const scenes = PP.scenesOf(state.items).map((s) => [s.key, s.title.length > RANGE_TITLE_MAX ? s.title.slice(0, RANGE_TITLE_MAX) + '…' : s.title]);
    const options = [['all', '전체'], ['review', `📅 오늘 복습할 대사 (${reviewIndexes().length})`], ...scenes, ['weak', `⚠ 약한 대사만 (${weakIndexes().length})`]];
    $('opt-range').replaceChildren(...options.map(([value, label]) => el('option', { value, textContent: label })));
    $('opt-range').value = options.some(([v]) => v === state.opts.range) ? state.opts.range : 'all';
    $('opt-loop').checked = !!state.opts.loop;
    renderReviewBadge();
  }

  function showNoWeakLines() {
    if (state.opts.range === 'review') {
      return renderLineCard({ who: '📅 오늘 복습', note: '', text: '오늘 복습할 대사가 없어요. 연습한 대사는 하루 뒤, 통과할수록 3일·7일·14일·30일 뒤에 여기 다시 나와요.', mine: false, hidden: false });
    }
    renderLineCard({ who: '⚠ 약한 대사', note: '', text: '통과 기준보다 낮게 나온 대사가 없어요. 전체나 장면을 골라 연습해 보세요.', mine: false, hidden: false });
  }

  function setRange(range) {
    stopPlayback();
    update({ opts: { ...state.opts, range } });
    renderRangeOptions();
    const start = PP.startIndex(practicePlan(), state.index);
    if (start < 0) { showNoWeakLines(); return; }
    jumpTo(start, false);
  }

  // ⏭·통과 처리: 범위 안의 다음 항목으로 (범위 끝이면 반복하거나 끝냄)
  function advance(resume) {
    const next = PP.nextIndex(practicePlan(), state.index, state.opts.loop);
    if (next < 0) { stopPlayback(); update({ index: state.items.length }); finish(); return; }
    jumpTo(next, resume);
  }

  function openStats() {
    const stats = state.lineStats || {};
    const weak = weakIndexes().map((i) => ({ who: state.items[i].character, text: speechOf(state.items[i]), last: stats[i].last, tries: stats[i].tries }));
    SV.render($('stats-dialog'), {
      log: LOG,
      weak,
      onPracticeWeak: () => {
        if (!$('view-practice').classList.contains('active')) goPractice();
        setRange('weak');
        play();
      },
    });
  }

  function finish() {
    keepScreenOn(false);   // 연습이 끝났으면 화면이 다시 꺼질 수 있게
    // 뒤에서 채점 중인 대사가 남았으면 다 매긴 뒤 한꺼번에 보여 줌
    finishWhenScored = scoringRows.size > 0;
    if (finishWhenScored) {
      $('btn-play').textContent = '↺ 처음부터';
      renderLineCard({ who: '🎬 끝', note: '', text: `점수를 모으는 중… (남은 대사 ${scoringRows.size}개)`, mine: false, hidden: false });
      setMic('');
      return;
    }
    const scores = Object.values(state.results);
    const avg = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 100) : 0;
    $('btn-play').textContent = '↺ 처음부터';
    const weak = weakIndexes().length;
    const failed = scoringFailed.size ? ` · 채점하지 못한 대사 ${scoringFailed.size}개(목록에 ⚠)` : '';
    const summary = (scores.length ? `수고했어요! 내 대사 ${scores.length}개, 평균 정확도 ${avg}%` : '수고했어요!') + failed;
    renderLineCard({ who: '🎬 끝', note: '', text: summary + (weak ? ` · 약한 대사 ${weak}개는 '⚠ 약한 대사만'으로 다시 연습해 보세요` : ''), mine: false, hidden: false });
    setMic('');
  }

  function jumpTo(index, autoplay) {
    stopPlayback({ keepMic: useCloudScoring() });
    update({ index: Math.max(0, Math.min(state.items.length - 1, index)) });
    renderItem(state.items[state.index]);
    if (autoplay) play();
  }

  function nextLineIndex(from, dir) {
    let i = from + dir;
    while (i > 0 && i < state.items.length - 1 && state.items[i].type !== 'line') i += dir;
    return i;
  }

  // ---------- 렌더링 ----------
  function renderItem(item) {
    if (!item) return;
    $('line-diff').textContent = '';
    setRetryButtons(false);
    $('btn-my-take').hidden = !takes[state.index];
    updateStage(item);
    showAvatar(item);
    $('progress-bar').style.width = ((state.index + 1) / state.items.length) * 100 + '%';
    updateCounter();
    markCurrentRow();
    // 지문·장면 줄에서도 카드가 지난 대사에 머물지 않고, 아래 목록에서 강조된 줄과 같은 내용을 보여 줌
    if (item.type === 'scene') return renderLineCard({ who: '🎬 장면', note: '', text: item.text, mine: false, hidden: false });
    if (item.type === 'direction') return renderLineCard({ who: '📜 지문', note: '', text: item.text, mine: false, hidden: false });
    const mine = state.cast[item.character] && state.cast[item.character].mine;
    const mode = mine ? lineMode(state.index) : 'full';
    const text = mode === 'hint' ? hintText(item) : shownText(item);
    const stage = mine && state.opts.mode === 'staged' ? ` · ${MZ.STAGES[MZ.stageOf(state.lineStage, state.index)].label}` : '';
    renderLineCard({ who: item.character + (mine ? ' (나)' : '') + stage, note: item.note, text, mine, hidden: mode === 'hidden', faded: mode === 'fade' });
  }

  // 상황판 위쪽 "대사 12 / 340": 지문·장면 줄에서는 바로 다음 대사 번호를 보여 줌
  function updateCounter() {
    const total = lineOrdinals.size;
    let i = state.index;
    while (i < state.items.length && !lineOrdinals.has(i)) i++;
    const n = lineOrdinals.get(i) || total;
    const mineIdx = state.opts.mode === 'staged' ? state.items.map((it, i) => (it.type === 'line' && state.cast[it.character] && state.cast[it.character].mine ? i : -1)).filter((i) => i >= 0) : [];
    const learned = mineIdx.length ? ` · 외운 대사 ${MZ.progress(state.lineStage, mineIdx).mastered}/${mineIdx.length}` : '';
    $('stage-count').textContent = total ? `대사 ${n} / ${total}${learned}` : '';
  }

  // 📖 단계별 외우기 사용법 안의 버튼·상태 (연습 옵션의 '내 대사 표시'와 같은 값)
  function renderStagedGuide() {
    const on = state.opts.mode === 'staged';
    $('btn-use-staged').hidden = on;
    $('staged-guide-status').textContent = on ? '✅ 지금 단계별 외우기로 연습하고 있어요.' : '';
  }
  function useStagedMode() {
    $('opt-mode').value = 'staged';
    $('opt-mode').dispatchEvent(new Event('change'));   // 연습 옵션과 같은 길로 저장·화면 갱신
    if (state.items.length) renderItem(state.items[state.index] || state.items[0]);
  }

  // 내 대사를 어떻게 보여 줄지: 'full' | 'hint' | 'fade' | 'hidden'. 단계별 외우기면 그 대사의 단계에 따라 정함
  function lineMode(index) {
    if (state.opts.mode !== 'staged') return state.opts.mode;
    return ['full', 'full', 'hint', 'fade', 'hidden'][MZ.stageOf(state.lineStage, index)];
  }

  function renderLineCard({ who, note, text, mine, hidden, faded }) {
    $('line-who').textContent = who;
    $('line-note').textContent = note || '';
    const emotion = K.detectEmotion(note);
    $('line-note').style.background = emotion ? emotion.color + '33' : '';
    $('line-text').replaceChildren(...(hidden ? maskedParts(text) : faded ? fadedParts(text) : [text]));
    $('line-text').classList.toggle('is-hidden', !!hidden);
    $('line-text').classList.toggle('is-faded', !!faded);
    $('line-card').classList.toggle('is-mine', !!mine);
  }

  // 반쯤 가리기(단계별 외우기 ④): 외울 말에서 낱말을 하나 걸러 가리고, (괄호 지문)은 그대로
  function fadedParts(text) {
    return K.splitAsides(text).flatMap((p, i) => [
      ...(i ? [' '] : []),
      ...(p.aside ? [el('span', { className: 'aside', textContent: `(${p.text})` })]
        : MZ.fadeParts(p.text).map((w) => (w.masked ? el('span', { className: 'masked', textContent: w.text }) : w.text))),
    ]);
  }

  // 숨기기(암기 테스트): 외울 말만 가리고, 대사 속 (괄호 지문)은 그대로 보여 줌
  function maskedParts(text) {
    return K.splitAsides(text).flatMap((p, i) => [
      ...(i ? [' '] : []),
      p.aside ? el('span', { className: 'aside', textContent: `(${p.text})` }) : el('span', { className: 'masked', textContent: p.text }),
    ]);
  }

  function revealLine(item) { $('line-text').textContent = shownText(item); $('line-text').classList.remove('is-hidden', 'is-faded'); $('btn-reveal').hidden = true; }

  function showDiff(item, spoken, score) {
    const box = $('line-diff');
    box.textContent = '';
    box.append(el('span', { className: 'score', textContent: Math.round(score * 100) + '%' }));
    K.wordDiff(speechOf(item), spoken).forEach((w) => { box.append(el('span', { className: 'w ' + (w.ok ? 'ok' : 'bad'), textContent: w.word })); box.append(' '); });
    // 점수가 낮으면 실제로 들린 말을 보여 줌 (낱말은 다 맞는데 점수만 낮을 때 원인 확인용)
    if (spoken && score < state.opts.threshold / 100) box.append(el('div', { className: 'heard', textContent: '들린 말: ' + spoken }));
  }

  function sceneMood(scene) {
    const sceneText = state.items.filter((i) => i.scene === scene && i.type !== 'line').map((i) => i.text).join(' ');
    return K.detectMood(sceneText || scene);
  }

  function updateStage(item) {
    const mood = sceneMood(item.scene);
    $('stage').style.background = mood ? `linear-gradient(135deg, ${mood.bg[0]}, ${mood.bg[1]})` : '';
    $('stage-emoji').textContent = mood ? mood.emoji : '🎬';
    $('stage-scene').textContent = item.scene || '장면 정보 없음';
    if (item.type === 'direction') $('stage-direction').textContent = item.text;
    if (item.type === 'scene') $('stage-direction').textContent = '';
    updateStageImage(item.scene, mood);
  }

  // ---------- 상대 배역 얼굴 (AI 초상화·만화 아바타) ----------
  const isOtherLine = (item) => !!item && item.type === 'line' && !(state.cast[item.character] && state.cast[item.character].mine);

  // 옵션·배역 분석(성별·나이·영어 외모 묘사)·목소리 성별로 얼굴 그림 주소를 정함. 끄면 null
  // 얼굴 모양 옵션: 끄기 / portrait(사실풍) / anime(지브리풍). 예전의 '만화 아바타'(cartoon)는 지브리풍으로 바꿈
  const avatarStyle = () => (state.opts.avatar === 'cartoon' ? 'anime' : state.opts.avatar || 'off');

  // urgent: 지금 말하는 배역이면 초상화를 먼저 받음
  function avatarFor(name, { urgent = false } = {}) {
    const style = avatarStyle();
    const cfg = state.cast[name];
    if (!cfg || !style || style === 'off') return null;
    const voice = cfg.cloudVoice ? VC.getVoice(cfg.cloudVoice) : null;
    const who = { name, profile: cfg.profile || null, voiceGender: voice ? voice.gender : undefined, lang: scriptLang() };
    const look = AV.cartoonOptions(who);
    const cartoon = { src: AV.cartoonUrl(look, false), openSrc: AV.cartoonUrl(look, true), label: name };
    // AI 초상화(사실풍·애니메이션풍): 받아 둔 게 있으면 그것, 아니면 받는 동안 만화 얼굴로 대신 (입도 움직임)
    const portrait = AV.portraitUrl(AV.portraitPrompt({ ...who, style: style === 'anime' ? 'anime' : 'realistic' }), AV.seedOf(name));
    const ready = PQ.ready(portrait);
    if (ready) return { src: ready, label: name, portrait };
    PQ.request(portrait, { urgent }).catch(() => { /* 못 받으면 만화 얼굴 그대로 */ });
    return { ...cartoon, label: `${name} (초상화 그리는 중…)`, portrait };
  }

  // 초상화를 다 받으면 배역표 미리보기와 무대 얼굴만 그 자리에서 바꿈 (배역표를 다시 그리지 않아 입력 중인 이름이 안 끊김)
  function onPortraitReady(url) {
    document.querySelectorAll('img.cast-face').forEach((img) => { if (img.dataset.portrait === url) img.src = PQ.ready(url); });
    const item = state.items[state.index];
    if (avatarStage && isOtherLine(item)) {
      const face = avatarFor(item.character);
      if (face && face.portrait === url) avatarStage.show(face);
    }
  }

  // 상대 대사면 그 배역 얼굴, 내 대사·지문 동안은 마지막 상대 얼굴을 그대로 (듣는 표정), 장면이 바뀌면 숨김
  function showAvatar(item) {
    if (!avatarStage) return;
    if (isOtherLine(item)) avatarStage.show(avatarFor(item.character, { urgent: true }));
    else if (item.type === 'scene' || avatarStyle() === 'off') avatarStage.hide();
    $('stage').classList.toggle('has-avatar', !$('stage').querySelector('.avatar').hidden);
  }

  // 무대를 누르면 무대에 보이는 그림(장면 그림·상대 배역 얼굴)과 장면 제목·지문 전체를 크게 보여 줌
  // (무대에서는 그림이 잘리고 지문이 줄여 보임). 장면 그림이 없으면 왜 없는지 알려 줌
  function openSceneView() {
    const img = $('stage-img');
    const face = $('stage').querySelector('.avatar:not([hidden]) .avatar-base');
    const pictures = [];
    if (!img.hidden && img.src) pictures.push(el('img', { className: 'scene-full', src: img.src, alt: '장면 그림' }));
    if (face && face.src) pictures.push(el('img', { className: 'scene-face', src: face.src, alt: '상대 배역 얼굴' }));
    if (!pictures.length) pictures.push(el('div', { className: 'scene-emoji', textContent: $('stage-emoji').textContent }));
    const parts = [...pictures, el('h2', { textContent: $('stage-scene').textContent })];
    if ($('stage-direction').textContent) parts.push(el('p', { className: 'scene-note', textContent: $('stage-direction').textContent }));
    const imageNote = !state.opts.aiImage ? '🖼 「2. 배역」의 「AI 장면 이미지 생성」을 켜면 장면 그림이 나와요.'
      : img.hidden ? '🖼 장면 그림을 그리는 중이에요. 무료 서비스라 한 장에 1분쯤 걸려요.' : '';
    if (imageNote) parts.push(el('p', { className: 'note', textContent: imageNote }));
    const close = el('form', { method: 'dialog' });
    close.append(el('button', { className: 'primary', textContent: '닫기' }));
    $('scene-dialog').replaceChildren(...parts, close);
    $('scene-dialog').showModal();
  }

  // 장면 그림 설명: 서버(Claude)가 대본을 읽고 장면마다 쓴 영어 배경(공간) 설명. 대본마다 한 번만 받아 scenePlaces에 저장해 둠
  // (v51의 sceneArt는 인물까지 그린 설명이라 쓰지 않음)
  // (그림 서비스는 한국어 장면 제목(예: '상범집')을 못 알아들어 내용과 상관없는 그림이 나왔음). 못 받으면 예전처럼 장면 제목으로
  const SCENE_TITLE_MAX = 120;   // sceneart.js와 같게
  const sceneKey = (scene) => scene.trim().slice(0, SCENE_TITLE_MAX).trim();
  let sceneArtRequest = null;
  function sceneArtPrompts() {
    if (state.scenePlaces) return Promise.resolve(state.scenePlaces);
    if (sceneArtRequest) return sceneArtRequest;
    if (scriptTooLong()) return (sceneArtRequest = Promise.resolve({}));   // 한도를 넘는 대본은 묻지 않고 장면 제목으로 그림
    const script = state.text;
    const scenes = [...new Set(state.items.map((i) => i.scene).filter(Boolean).map(sceneKey))];
    sceneArtRequest = fetch('/api/scene-art', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ script, scenes, lang: scriptLang() }) })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(`scene-art ${res.status}`))))
      // 하나도 못 받았으면 저장하지 않음 (다음에 다시 물어봄)
      .then((body) => { if (state.text === script && Object.keys(body.scenes).length) update({ scenePlaces: body.scenes, sceneArt: undefined }); return body.scenes; })
      .catch(() => ({}));   // 서버 설정 안 됨·한도 초과면 장면 제목으로 그림 (이번 실행 동안은 다시 묻지 않음)
    return sceneArtRequest;
  }

  // 무료·무키 이미지 생성 서비스(Pollinations). 옵션을 켰을 때만 그림 설명을 전송
  function updateStageImage(scene, mood) {
    const img = $('stage-img');
    if (!state.opts.aiImage || !scene) { img.hidden = true; currentImgScene = null; return; }
    if (scene === currentImgScene) return;
    currentImgScene = scene;
    img.hidden = true;
    img.onload = () => { img.hidden = false; };
    img.onerror = () => { img.hidden = true; };
    sceneArtPrompts().then((art) => {
      if (currentImgScene !== scene) return null;
      const what = art[sceneKey(scene)] || `${mood ? mood.key : ''} scene, ${scene.replace(/S\s*#\s*\d+\.?/i, '')}`;
      // 배경만: 사람 없는 빈 공간 (인물은 무대의 배역 얼굴로 보여 줌)
      const prompt = `cinematic establishing shot, empty set with no people, ${what}, moody lighting, no text`;
      // 배역 초상화와 같은 무료 서비스라 같은 받기 줄로 (지금 장면이 먼저)
      const url = 'https://image.pollinations.ai/prompt/' + encodeURIComponent(prompt) + '?width=960&height=420&nologo=true';
      return PQ.request(url, { urgent: true }).then((src) => { if (currentImgScene === scene) img.src = src; });
    }).catch(() => {});
  }

  // 연습 목록: 화면 전환 때 한 번만 전체를 만들고, 채점·녹음 뒤에는 그 줄만 바꿈 (긴 대본에서 휴대폰이 멈칫하지 않게)
  // 장면 제목·지문 줄도 넣어서, 위 상황판에 무엇이 나오든 아래 목록의 같은 줄이 강조되게 함
  let transcriptRows = new Map();
  let lineOrdinals = new Map();  // 항목 번호 → 몇 번째 대사인지 (상황판의 "12 / 340")

  function renderTranscript() {
    const rows = new Map();
    const frag = document.createDocumentFragment();
    const ordinals = new Map();
    state.items.forEach((item, index) => {
      if (item.type === 'line') ordinals.set(index, ordinals.size + 1);
      const li = transcriptRow(item, index);
      rows.set(index, li);
      frag.append(li);
    });
    transcriptRows = rows;
    lineOrdinals = ordinals;
    $('transcript').replaceChildren(frag);
    $('transcript').dataset.mode = state.opts.mode;  // 힌트·숨기기면 내가 말하는 동안 목록의 원문을 흐리게
  }

  function refreshTranscriptRow(index) {
    const old = transcriptRows.get(index);
    if (!old) return;
    const li = transcriptRow(state.items[index], index);
    transcriptRows = new Map(transcriptRows).set(index, li);
    old.replaceWith(li);
  }

  function markCurrentRow() {
    const prev = $('transcript').querySelector('li.current');
    if (prev) prev.classList.remove('current', 'speaking', 'listening');
    const cur = transcriptRows.get(state.index);
    if (!cur) return;
    cur.classList.add('current');
    scrollWithinList(cur);
  }

  // 지금 줄이 무엇을 하는 중인지 목록에도 표시: 상대역이 읽는 중(speaking) · 내가 말할 차례(listening)
  function setRowPhase(phase) {
    if (avatarStage) avatarStage.talk(phase === 'speaking' && isOtherLine(state.items[state.index]));
    const cur = transcriptRows.get(state.index);
    if (!cur) return;
    cur.classList.toggle('speaking', phase === 'speaking');
    cur.classList.toggle('listening', phase === 'listening');
  }

  // 지금 줄이 보이도록 목록 상자 안에서만 스크롤함. scrollIntoView는 화면 전체도 움직여서,
  // 목록이 길게 펼쳐지는 휴대폰에서는 대사 카드가 화면 밖으로 밀려나고 매번 긴 페이지를 다시 그렸음
  function scrollWithinList(row) {
    const list = $('transcript');
    if (list.scrollHeight <= list.clientHeight) return;
    const offset = row.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop;
    list.scrollTop = offset - (list.clientHeight - row.offsetHeight) / 2;
  }

  function transcriptRow(item, index) {
    if (item.type !== 'line') {
      const li = el('li', { className: item.type === 'scene' ? 'scene-row' : 'dir-row', textContent: item.type === 'scene' ? item.text : `(${item.text})` });
      li.dataset.index = index;
      li.classList.toggle('current', index === state.index);
      li.onclick = () => jumpTo(index, false);
      return li;
    }
    const mine = state.cast[item.character] && state.cast[item.character].mine;
    const li = el('li', { className: mine ? 'mine' : '' });
    li.dataset.index = index;
    li.append(el('b', { textContent: item.character }), el('span', { className: 'row-text', textContent: listText(item) }));
    if (takes[index]) {
      const play = el('button', { className: 'take', textContent: '🎧', title: '내 녹음 듣기' });
      play.onclick = (e) => { e.stopPropagation(); R.play(takes[index]); };
      li.append(play);
    }
    const score = state.results[index];
    if (scoringRows.has(index)) li.append(el('span', { className: 'tag', textContent: '⏳', title: '채점 중' }));
    else if (scoringFailed.has(index)) li.append(el('span', { className: 'tag', textContent: '⚠', title: '채점하지 못했어요. 이 줄을 눌러 다시 해 보세요' }));
    else if (score !== undefined) {
      const ok = score >= state.opts.threshold / 100;
      li.append(el('span', { className: 'tag', textContent: Math.round(score * 100) + '%', style: `color: var(--${ok ? 'ok' : 'bad'})` }));
    }
    li.classList.toggle('current', index === state.index);
    li.onclick = () => jumpTo(index, false);
    return li;
  }

  // 말하는 동안 보여 주기 (긴 대사에서 원문과 인식 중인 말이 겹쳐 쌓이지 않게)
  // '전체 보기'면 원문에서 이미 말한 낱말을 초록으로 칠하고, 힌트·숨기기면 진행도와 들린 말의 끝부분만 한 줄로
  const INTERIM_TAIL = 24;
  let liveWords = [];

  function prepareLiveLine(item) {
    liveWords = [];
    if (lineMode(state.index) !== 'full') return;
    const parts = K.splitAsides(shownText(item)).flatMap((p) => (p.aside
      ? [el('span', { className: 'aside', textContent: `(${p.text}) ` })]
      : p.text.split(/\s+/).filter(Boolean).map((w) => {
        const span = el('span', { className: 'word', textContent: w + ' ' });
        liveWords.push(span);
        return span;
      })));
    $('line-text').replaceChildren(...parts);
  }

  // 대사에서 지금 말한 위치(0~1): 앞에서부터 차례로 맞춘 마지막 낱말까지
  function coverageOf(item, heard) {
    const said = K.alignProgress(speechOf(item), heard);
    return said.length ? (said.lastIndexOf(true) + 1) / said.length : 1;
  }

  function showInterim(item, heard) {
    const said = K.alignProgress(speechOf(item), heard);   // 들린 말을 대사 앞에서부터 차례로 맞춤 (앞서 칠해지지 않게)
    const progress = `${said.filter(Boolean).length}/${said.length}`;
    if (!liveWords.length) {
      const tail = heard.length > INTERIM_TAIL ? '…' + heard.slice(-INTERIM_TAIL) : heard;
      setMic(`🎙 (${progress}) ${tail}`, true);
      return;
    }
    liveWords.forEach((span, i) => span.classList.toggle('said', !!said[i]));
    setMic(`🎙 듣는 중 · ${progress}`, true);
    // 긴 대사가 카드 안에서 스크롤될 때 마지막으로 말한 낱말이 보이게
    const last = liveWords.filter((s) => s.classList.contains('said')).pop();
    const box = $('line-text');
    if (last && box.scrollHeight > box.clientHeight) box.scrollTop = last.offsetTop - box.offsetTop - box.clientHeight / 2;
  }

  function setMic(text, listening) {
    $('mic-status').textContent = text;
    $('mic-status').classList.toggle('listening', !!listening);
    setRowPhase(listening ? 'listening' : '');
  }
  function setRetryButtons(show) {
    ['btn-retry', 'btn-pass'].forEach((id) => { $(id).hidden = !show; });
    $('btn-reveal').hidden = !show || !lineIsCovered();   // 대사가 이미 다 보이면 눌러도 바뀌는 게 없어 숨김
  }
  // 카드의 내 대사가 아직 힌트·숨기기로 가려져 있는지 (점수가 낮으면 원문과 틀린 곳을 이미 펼쳐 보여 줌)
  function lineIsCovered() {
    const item = state.items[state.index];
    return !!item && ($('line-text').classList.contains('is-hidden') || $('line-text').classList.contains('is-faded') || $('line-text').textContent !== shownText(item));
  }

  function el(tag, props) {
    const node = document.createElement(tag);
    Object.entries(props || {}).forEach(([k, v]) => { if (k === 'style') node.setAttribute('style', v); else node[k] = v; });
    return node;
  }

  // ---------- 대본 파일 열기 (txt·PDF·docx·hwp…) ----------
  async function importScriptFile(file) {
    if (file.size > FI.MAX_FILE_BYTES) { setImportStatus(`⚠ 파일이 너무 큽니다(${Math.round(FI.MAX_FILE_BYTES / 1024 / 1024)}MB까지).`, true); return; }
    setImportStatus(`📄 ${file.name} 읽는 중…`);
    try {
      const { text } = await FI.extractScriptText({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
      fillScript(text);
      const detected = K.detectLanguage(text) === 'en' ? ' (영어 대본으로 보여요)' : '';
      setImportStatus(`✅ ${file.name}에서 ${text.split('\n').length}줄을 불러왔어요${detected}. 내용을 확인하고 '대본 분석'을 누르세요.`);
    } catch (err) {
      const message = err instanceof FI.ImportError ? err.message : `파일을 읽지 못했습니다. (${err.message})`;
      setImportStatus('⚠ ' + message, true);
    }
  }

  // 파일 선택 창을 연 시각. 고르는 동안 휴대폰이 메모리 부족으로 앱을 다시 시작하면 다음 실행 때 알아차려 안내함
  const PICKER_KEY = 'acting-practice-picker-opened';
  const PICKER_RESTART_WINDOW_MS = 10 * 60 * 1000;
  const pickerMark = {
    set() { try { sessionStorage.setItem(PICKER_KEY, String(Date.now())); } catch (_) { /* 저장 불가 브라우저 */ } },
    take() {
      try { const t = Number(sessionStorage.getItem(PICKER_KEY)); sessionStorage.removeItem(PICKER_KEY); return t || 0; } catch (_) { return 0; }
    },
  };

  // 파일 종류 제한(accept)은 두지 않음: 안드로이드는 .hwp 같은 확장자의 형식을 몰라, 골라도 앱에 파일을 넘기지 않음.
  // 어떤 파일이든 받아서 fileimport.js가 형식을 직접 판별하고, 대본이 아니면 안내 문구를 보여 줌.
  // 단계마다 상태를 보여 줘서 휴대폰에서 어디서 멈추는지 알 수 있게 함
  function bindFilePicker() {
    const input = $('file-input');
    input.addEventListener('click', () => {
      pickerMark.set();
      setImportStatus('📂 파일을 고르는 중… 고르고 돌아오면 바로 읽어요.');
    });
    input.addEventListener('cancel', () => { pickerMark.take(); setImportStatus('파일 선택을 취소했어요.'); });
    input.onchange = (e) => {
      pickerMark.take();
      const file = e.target.files && e.target.files[0];
      e.target.value = '';  // 같은 파일을 다시 골라도 다시 읽도록
      if (file) importScriptFile(file);
      else setImportStatus('⚠ 고른 파일을 받지 못했습니다. 파일 앱(내 파일)에서 대본 파일을 다시 골라 주세요.', true);
    };
  }

  // 파일을 고르러 간 사이 앱이 다시 시작됐으면(휴대폰이 뒤로 간 화면을 정리) 그 사실을 알려 줌
  function checkPickerRestart() {
    const openedAt = pickerMark.take();
    if (openedAt && Date.now() - openedAt < PICKER_RESTART_WINDOW_MS) {
      setImportStatus('⚠ 파일을 고르는 동안 앱이 다시 시작되어 파일을 받지 못했습니다(휴대폰 메모리 부족 등). 다른 앱을 닫고 다시 시도하거나, 브라우저에서 열어 다시 골라 주세요.', true);
    }
  }

  function setImportStatus(text, isError) {
    const box = $('import-status');
    box.hidden = !text;
    box.textContent = text;
    box.classList.toggle('error', !!isError);
  }

  // ---------- 이벤트 ----------
  function bindEvents() {
    const openView = { practice: goPractice, insight: goInsight };
    document.querySelectorAll('.tab').forEach((t) => { t.onclick = () => (openView[t.dataset.view] || (() => showView(t.dataset.view)))(); });
    $('btn-use-staged').onclick = useStagedMode;
    $('btn-earphone-tip-close').onclick = closeEarphoneTip;
    $('btn-sample').onclick = () => { fillScript(window.SAMPLE_SCRIPT); showDetectedLanguage(); };
    $('btn-library').onclick = openLibrary;
    $('btn-sample-en').onclick = () => { fillScript(window.SAMPLE_SCRIPT_EN); showDetectedLanguage(); };
    $('btn-versions').onclick = openVersions;
    $('opt-lang').onchange = showDetectedLanguage;
    $('script-input').addEventListener('input', showDetectedLanguage);
    bindFilePicker();
    $('btn-parse').onclick = parseAndGo;
    $('btn-to-practice').onclick = goPractice;
    $('btn-insight').onclick = runInsight;
    $('btn-insight-png').onclick = () => insightSvg && IV.saveGraphImage(insightSvg).catch((err) => setInsightStatus('⚠ ' + err.message, true));
    $('btn-insight-copy').onclick = copyInsightText;
    $('stage').onclick = openSceneView;
    $('stage').onkeydown = (e) => { if (e.key === 'Enter') openSceneView(); };
    $('scene-dialog').onclick = (e) => { if (e.target === $('scene-dialog')) $('scene-dialog').close(); };   // 바깥을 눌러도 닫힘
    $('btn-phone').onclick = () => { $('phone-dialog').showModal(); loadQrLibrary().then(showPhoneQr, () => { /* 못 불러오면 기본 QR 그림을 그대로 둠 */ }); };
    $('btn-play').onclick = () => {
      S.unlock();  // iOS는 첫 음성을 사용자 터치 안에서 내야 이후 낭독이 허용됨
      if (state.index >= state.items.length) { update({ index: 0, results: {} }); renderTranscript(); return play(); }
      const isRunning = $('btn-play').textContent.startsWith('⏸');
      if (isRunning) stopPlayback(); else play();
    };
    $('btn-next').onclick = () => {
      const item = state.items[state.index];
      const resume = waiting || $('btn-play').textContent.startsWith('⏸');
      if (waiting && item && item.type === 'line' && !S.canListen) recordResult(state.index, 1);
      advance(resume);
    };
    $('btn-prev').onclick = () => jumpTo(nextLineIndex(state.index, -1), false);
    $('btn-retry').onclick = () => play();
    $('btn-reveal').onclick = () => revealLine(state.items[state.index]);
    $('btn-my-take').onclick = () => { if (takes[state.index]) R.play(takes[state.index]); };
    resetReplayButton();
    // 소리 크기를 못 재는 휴대폰: 정해진 시간을 다 기다리지 않고 바로 채점
    $('btn-done-speaking').onclick = () => { $('btn-done-speaking').hidden = true; if (listener && listener.finish) listener.finish(); };
    $('btn-pass').onclick = () => {
      recordResult(state.index, 1);
      update({ lineStats: PP.addScore(state.lineStats || {}, state.index, 1) });  // 통과 처리한 대사는 약한 대사에서 빠짐
      renderRangeOptions();
      advance(true);
    };
    $('opt-range').onchange = (e) => setRange(e.target.value);
    $('opt-loop').onchange = (e) => update({ opts: { ...state.opts, loop: e.target.checked } });
    $('btn-stats').onclick = openStats;
    document.addEventListener('keydown', (e) => {
      const typing = ['TEXTAREA', 'INPUT', 'SELECT'].includes(document.activeElement.tagName);
      if (e.code === 'Space' && !typing && $('view-practice').classList.contains('active')) { e.preventDefault(); $('btn-next').click(); }
    });
  }

  // ---------- 휴대폰에서 열기 QR ----------
  // 지금 접속한 주소로 QR을 만듦(어느 주소로 열든 같은 곳으로 연결).
  // PC 로컬 실행(localhost·파일)은 휴대폰이 접속할 수 없으니 기본 이미지(Cloud Run 주소)를 그대로 둠
  const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', ''];
  let phoneQrUrl = null;
  let qrLibrary = null;

  // QR 라이브러리는 '휴대폰에서 열기'를 누를 때만 받음 (앱 첫 화면을 빨리 띄우려고)
  function loadQrLibrary() {
    if (typeof window.qrcode === 'function') return Promise.resolve();
    qrLibrary = qrLibrary || new Promise((resolve, reject) => {
      const script = el('script', { src: 'vendor/qrcode.js' });
      script.onload = resolve;
      script.onerror = () => { qrLibrary = null; reject(new Error('qrcode.js')); };
      document.head.append(script);
    });
    return qrLibrary;
  }

  function showPhoneQr() {
    if (typeof window.qrcode !== 'function' || LOCAL_HOSTS.includes(location.hostname)) return;
    const url = location.origin + location.pathname.replace(/index\.html$/, '');
    if (url === phoneQrUrl) return;
    const img = $('phone-qr');
    try { img.src = drawQr(url); } catch { return; }  // 주소가 너무 길어 QR에 안 들어가면 기본 이미지를 그대로 둠
    phoneQrUrl = url;
    img.alt = url + ' 로 연결되는 QR 코드';
    $('phone-url').textContent = url.replace(/^https?:\/\//, '').replace(/\/$/, '');
    const icon = new Image();  // 가운데 앱 아이콘은 불러진 뒤 덧그림 (오류 정정 H라 가려져도 인식됨)
    icon.onload = () => { if (phoneQrUrl === url) img.src = drawQr(url, icon); };
    icon.src = 'assets/acting-practice.png';
  }

  function drawQr(text, icon) {
    const qr = window.qrcode(0, 'H');
    qr.addData(text);
    qr.make();
    const cell = 8, margin = 3 * cell, count = qr.getModuleCount();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = count * cell + margin * 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#17130f';
    for (let r = 0; r < count; r++) {
      for (let c = 0; c < count; c++) if (qr.isDark(r, c)) ctx.fillRect(margin + c * cell, margin + r * cell, cell, cell);
    }
    if (icon) {
      const size = Math.round(canvas.width / 5), pad = 8, at = (canvas.width - size) / 2;
      ctx.fillStyle = '#fff';
      ctx.fillRect(at - pad, at - pad, size + pad * 2, size + pad * 2);
      ctx.drawImage(icon, at, at, size, size);
    }
    return canvas.toDataURL('image/png');
  }

  // ---------- 앱 설치 (PWA) ----------
  function setupInstall() {
    if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
    navigator.serviceWorker.register('sw.js').catch(() => { /* 설치 기능만 빠지고 앱은 정상 동작 */ });
    const btn = $('btn-install');
    const standalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone;
    if (standalone) return;
    let deferred = null;
    window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; btn.hidden = false; });
    window.addEventListener('appinstalled', () => { btn.hidden = true; });
    const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIOS) btn.hidden = false;
    btn.onclick = async () => {
      if (deferred) { deferred.prompt(); await deferred.userChoice; deferred = null; btn.hidden = true; return; }
      alert('iPhone/iPad: Safari 아래쪽의 공유 버튼(□↑)을 누르고 "홈 화면에 추가"를 선택하세요.');
    };
  }

  // ---------- 무료 대본 서재 (공개 저작물 희곡) ----------
  let library = null;
  function openLibrary() {
    library = library || LV.create($('library-dialog'), { onPick: pickLibraryScript, onOpenFile: () => $('file-input').click() });
    library.open();
  }

  // 대본 언어는 '자동 감지'로 둠 (영어 작품을 불러온 뒤 한국어 대본을 넣어도 영어로 굳지 않게)
  function pickLibraryScript({ text, title, custom }) {
    fillScript(text);
    $('opt-lang').value = 'auto';
    showDetectedLanguage();
    setImportStatus(`✅ 「${title}」을(를) 불러왔어요${custom ? '' : ' (공개 저작물)'}. 내용을 확인하고 '대본 분석'을 누르세요.`);
  }

  // '자동 감지'일 때 지금 대본이 어떤 언어로 보이는지 옆에 알려 줌. 직접 고른 언어가 대본과 다르면 알려 줌
  function showDetectedLanguage() {
    const choice = $('opt-lang').value;
    const text = $('script-input').value;
    const detected = text.trim() ? K.detectLanguage(text) : '';
    const label = (lang) => (lang === 'en' ? 'English' : '한국어');
    $('lang-detected').textContent = !detected ? ''
      : choice === 'auto' ? `→ ${label(detected)}`
        : choice !== detected ? `⚠ 대본은 ${label(detected)}로 보여요. '자동 감지'로 바꿔 주세요` : '';
  }

  function init() {
    avatarStage = AV.createStage($('stage'), { getLevel: () => (CT.level ? CT.level() : null) });
    PQ.onReady(onPortraitReady);
    fillScript(state.text || '');
    renderVersionsButton();
    $('opt-lang').value = state.langChoice || 'auto';
    S.setLanguage(speechLocale());
    showDetectedLanguage();
    $('app-version').textContent = `앱 버전 ${APP_VERSION}`;
    bindEvents();
    checkPickerRestart();
    bindOptions();
    setupInstall();
    window.addEventListener('pagehide', () => R.release());  // 앱을 닫거나 다른 화면으로 가면 마이크를 놓음
    // 서버가 있는지는 PC에서도 확인 (PC는 내장 인식이 못 알아들은 녹음을 서버에 다시 맡김)
    C.checkAvailable().then((ok) => { cloudReady = ok; if (ok && RECORD_BLOCKS_SCORING) bindOptions(); });
    C.checkStream().then((ok) => { cloudStream = ok; });
    if (RECORD_BLOCKS_SCORING) {
      // 휴대폰은 터치 안에서만 오디오를 켜게 해 줌. 연습은 ▶ 말고도 여러 경로로 시작되니 화면 어디를 눌러도 켜 둠
      document.addEventListener('pointerdown', () => C.unlock(), { capture: true, passive: true });
    }
    // 휴대폰은 첫 소리를 터치 안에서 내야 Google 목소리 재생이 허용됨
    document.addEventListener('pointerdown', () => CT.unlock(), { capture: true, passive: true });
    let cloudErrorShown = false;
    S.setCloudErrorHandler((err) => {
      if (cloudErrorShown) return;
      cloudErrorShown = true;
      setMic('⚠ Google 목소리를 불러오지 못해 이 기기의 기본 음성으로 읽어요. (' + err.message + ')');
    });
    S.onVoicesReady(() => { if (state.items.length) renderCast(); });
    if (state.items.length) renderCast();
    enableTabs();
  }

  init();
})();
