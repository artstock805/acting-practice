// 간격 반복: 연습한 내 대사마다 다음 복습 날짜를 정함 (라이트너 상자 방식)
// 처음 연습한 대사는 다음 날, 복습 날에 통과하면 3·7·14·30일로 간격을 늘리고, 틀리면 다음 날 다시
// 복습 날 전에 미리 통과한 건 간격을 늘리지 않음 (몰아서 연습해도 '오래 기억'으로 치지 않게)
(function (root) {
  'use strict';

  const DAYS = [1, 1, 3, 7, 14, 30];   // 상자 번호별 다음 복습까지 날 수
  const LAST = DAYS.length - 1;

  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;   // 이 기기 시간대 기준
  function addDays(key, n) {
    const [y, m, d] = key.split('-').map(Number);
    return dayKey(new Date(y, m - 1, d + n));
  }

  const valid = (e) => !!e && typeof e === 'object' && Number.isInteger(e.box) && typeof e.due === 'string' && /^\d{4}-\d\d-\d\d$/.test(e.due);

  // entry: 그 대사의 지금 일정(없으면 처음), score: 0~1, threshold: 통과 기준(0~1), today: dayKey
  function schedule(entry, score, threshold, today) {
    const pass = score >= threshold;
    if (!valid(entry)) return pass ? { box: 1, due: addDays(today, DAYS[1]) } : { box: 0, due: addDays(today, DAYS[0]) };
    if (!pass) return { box: 0, due: addDays(today, DAYS[0]) };
    if (today < entry.due) return entry;   // 복습 날 전에 미리 통과: 그대로
    const box = Math.min(LAST, entry.box + 1);
    return { box, due: addDays(today, DAYS[box]) };
  }

  // 내 대사(indexes) 중 오늘(또는 지난날) 복습할 것, 오래 밀린 것부터
  function dueIndexes(review, indexes, today) {
    const r = review || {};
    return indexes.filter((i) => valid(r[i]) && r[i].due <= today).sort((a, b) => (r[a].due < r[b].due ? -1 : r[a].due > r[b].due ? 1 : a - b));
  }

  const api = { DAYS, dayKey, addDays, schedule, dueIndexes };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.Review = api;
})(this);
