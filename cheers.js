// 감사 페이지에 넣을 선배님들의 한마디. 원본(db.words)은 그대로 두고 화면에 보일 글만 만든다.
// 이름란에는 실명이 섞여 있어서 학번과 학과만 골라 보여 준다.
const crypto = require('crypto');
const DEPTS = ['컴퓨터교육', '건설환경', '신소재', '전자전기', '반도체', '소프트', '글로벌경영', '글로벌경제', '글로벌리더', '행정', '경영', '경제', '통계', '수학교육', '수학', '화학', '화공', '물리', '생명', '기계', '시스템경영', '약학', '의학', '법학', '사학', '철학', '심리', '사회학', '사회복지', '정외', '신방', '미디어', '국문', '영문', '독문', '불문', '프문', '러문', '중문', '한문교육', '한문', '유학', '교육', '건축', '조경', '식생', '융생', '유전', '스포츠', '디자인', '무용', '연기', '영상', '의상', '소비자', '아동', '문헌정보', '컴공', '컴교', '전전', '반시공', '글경', '글리', '바메', '시경', '글경제', '인문', '사과', '자과', '공학', '바이오', '식품', '융합', '의대', '약대', '공대', '법대', '전기', '고분자', '토목', '섬유', '산업', '가정', '유동', '건환', '수교', '컴퓨터', '연극', '동양', '사범', '인사', '율전', '명륜'];
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const norm = s => String(s || '').replace(/[\u2060\u200b]/g, '').replace(/\s+/g, ' ').trim();

function label(by) {
  let year = (by.match(/(?<!\d)(\d\d)(?!\d)/) || [])[1];
  // 로스쿨 15기, 40대 같은 숫자는 학번이 아니다
  if (year && (/\d\s*기(?!계)|\d\d\s*(대(?!학)|년|살|세|개|명)/.test(by) || (+year < 70 && +year > 26))) year = '';
  return [year && year + '학번', DEPTS.find(d => by.includes(d))].filter(Boolean).join(' ');
}

function render(words) {
  const seen = new Set(), list = [];
  for (const w of words) {
    if (w.state !== 'ok' || w.hidden) continue;
    const raw = norm(w.t), by = norm(w.by), key = raw + '|' + by;
    if (!raw || seen.has(key)) continue;
    seen.add(key);
    const text = raw.replace(/\s*\/\s*\d\d학번 [가-힣]{3}$/, '');
    // 글마다 고정된 값으로 순서와 크기를 정해서 새로고침해도 자리가 바뀌지 않는다
    const h = crypto.createHash('md5').update(key).digest();
    list.push({ h, text, who: label(by) });
  }
  list.sort((a, b) => Buffer.compare(a.h, b.h));
  // 같은 말이 바로 붙지 않게 떨어뜨린다
  for (let i = 3; i < list.length; i++) {
    if (!list.slice(i - 3, i).some(x => x.text === list[i].text)) continue;
    const j = list[i].h.readUInt32BE(4) % list.length;
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list.map(({ h, text, who }) =>
    `<li class="${'aabbcd'[h[8] % 6]}${'xyz'[h[9] % 3]}"><q>${esc(text).replace(/(?<=\S)(?=[~!♡])/g, '\u2060')}</q>${who ? `<span>${who}</span>` : ''}</li>`).join('\n');
}
module.exports = { render, label };
