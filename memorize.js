// 단계별 외우기: 아직 못 외운 대사는 듣고 따라 하는 것부터, 외워 갈수록 힌트를 줄임 (대사마다 단계를 따로 기억)
// ① 듣고 따라 말하기(앱이 내 대사를 먼저 읽어 줌) → ② 보며 말하기 → ③ 단어 첫 글자 → ④ 반쯤 가리기 → ⑤ 안 보고 말하기
// 통과 기준을 넘으면 한 단계 올라가고, 절반도 못 맞히면 한 단계 내려감
(function (root) {
  'use strict';

  const STAGES = [
    { key: 'listen', label: '① 듣고 따라 말하기' },
    { key: 'read', label: '② 보며 말하기' },
    { key: 'initials', label: '③ 단어 첫 글자' },
    { key: 'fade', label: '④ 반쯤 가리기' },
    { key: 'recall', label: '⑤ 안 보고 말하기' },
  ];
  const LAST = STAGES.length - 1;
  const DROP_BELOW = 0.5;   // 이보다 못 맞히면 한 단계 내려감

  const clamp = (n) => Math.max(0, Math.min(LAST, Math.round(Number(n) || 0)));
  const stageOf = (lineStage, index) => clamp((lineStage || {})[index]);

  function nextStage(stage, score, threshold) {
    if (score >= threshold) return clamp(stage + 1);
    if (score < DROP_BELOW) return clamp(stage - 1);
    return clamp(stage);
  }

  // 낱말을 하나 걸러 가림 (두 번째 낱말부터). 띄어쓰기는 그대로 두고, 한 낱말짜리 대사는 가리지 않음
  function fadeParts(text) {
    const tokens = String(text || '').split(/(\s+)/).filter((t) => t !== '');
    const words = tokens.filter((t) => !/^\s+$/.test(t)).length;
    let n = 0;
    return tokens.map((t) => {
      if (/^\s+$/.test(t)) return { text: t, masked: false };
      const masked = words > 1 && n % 2 === 1;
      n++;
      return { text: t, masked };
    });
  }

  // 내 대사(indexes) 중 단계별로 몇 개인지, ⑤까지 간 대사는 몇 개인지
  function progress(lineStage, indexes) {
    const counts = STAGES.map(() => 0);
    indexes.forEach((i) => { counts[stageOf(lineStage, i)]++; });
    return { total: indexes.length, mastered: counts[LAST], counts };
  }

  const api = { STAGES, stageOf, nextStage, fadeParts, progress };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.Memorize = api;
})(this);
