// 택시비 요청·카풀 규칙. 서버(server.js)와 미리보기 화면이 같은 코드를 씁니다.
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make();
  else root.SangsoCore = make();
})(typeof self !== 'undefined' ? self : this, function () {
  // 4만 원 이상 요청은 올릴 때 2건, 8만 원 이상은 3건으로 나눈다. 한 명이 보내는 돈이 4만 원을 넘지 않는다
  const SPLIT_MIN = 40000, SPLIT3_MIN = 80000, half = n => Math.floor(n / 200) * 100;
  const pieces = n => {
    if (n < SPLIT_MIN) return [n];
    const k = n >= SPLIT3_MIN ? 3 : 2;
    let each = Math.floor(n / k / 100) * 100;                                 // 100원 단위로 맞추고
    if (n - each * (k - 1) > SPLIT_MIN) each = Math.floor(n / k);             // 첫 건이 4만 원을 넘으면 1원 단위로
    return [n - each * (k - 1), ...Array(k - 1).fill(each)];
  };
  // 보냈어요 뒤 이만큼 '안 들어왔어요'가 없으면 받은 걸로 본다
  // 완료 시각은 '보냈어요' 때 r.autoAt에 적어 둔다. autoAt이 없는 건 30분으로 안내받은 예전 요청이다
  const AUTO = 15 * 60e3, OLD_AUTO = 30 * 60e3;
  const autoAt = r => r.autoAt || (r.sentAt || r.at) + OLD_AUTO;
  const PER_PERSON = 4;   // 학교 계정 하나당 건수. 합계 상한은 없다
  const LOCK = 7 * 60e3, KEEP = 48 * 3600e3;
  const PAY_HOSTS = ['qr.kakaopay.com', 'toss.me'];
  const BANKS = ['카카오뱅크', '토스뱅크', '국민', '신한', '우리', '하나', '농협', '기업', 'SC제일', '새마을', '우체국', '케이뱅크'];
  const GIFT_AUTO = 100000;   // 공동 모금: 이 금액까지는 '보냈어요'만으로 더하고, 넘으면 관리자가 확인한다
  // 새 보내기를 자동으로 멈출 시간(ms). 같은 값이면 안 멈춘다
  const PAUSE_FROM = 0, PAUSE_TO = 0;
  const PLACES = ['인사캠'];
  const REPORTS = 5;   // 서로 다른 브라우저 신고가 이만큼 쌓이면 숨김

  const DEFAULTS = {
    taxiMax: 100000,    // 택시비 요청 1건 상한(원)
    totalCap: 9500000,  // 공동 모금에 모인 돈이 여기 닿으면 공동 모금만 중단 (학생에게 바로 간 돈은 안 센다)
    fundClosed: true,   // 공동 모금 수동 마감. 금액은 계속 보이고 계좌와 보태기만 막는다
    fundOpen: false,     // 공동 모금 창구를 사이트에 보일지. false면 탭과 계좌를 숨기고 받지 않는다 (관리자 기록은 그대로)
    openAt: 0,          // 이 시각(ms) 전에는 글을 못 올림. server.js가 OPEN_AT으로 넣는다
    requireMail: false, // 택시비 요청에 학교 계정 인증 필요 여부. server.js가 켠다
    googleClientId: ''  // 구글 로그인용 클라이언트 ID (공개값)
  };

  class Bad extends Error {}
  const bad = m => { throw new Bad(m); };
  const text = (v, max, label) => {
    const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (!s) bad(label + '을(를) 적어 주세요.');
    if (s.length > max) bad(label + '은(는) ' + max + '자까지 됩니다.');
    return s;
  };
  const opt = (v, max, label) => (String(v ?? '').trim() ? text(v, max, label) : '');
  const int = (v, min, max, msg) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) bad(msg);
    return n;
  };
  const url = (v, label, hosts) => {
    let u; try { u = new URL(text(v, 200, label)); } catch (e) { if (e instanceof Bad) throw e; bad(label + '를 다시 확인해 주세요.'); }
    if (u.protocol !== 'https:' || !hosts.includes(u.hostname)) bad(label + '가 맞는지 확인해 주세요.');
    return u.href;
  };
  // 송금받을 계좌 { bank, no }
  const payInfo = a => {
    if (!BANKS.includes(a.bank)) bad('은행을 골라 주세요.');
    const no = String(a.no ?? '').replace(/[\s-]/g, '');
    if (!/^\d{8,16}$/.test(no)) bad('계좌번호를 다시 확인해 주세요.');
    return { bank: a.bank, no };
  };
  // 예금주: 서버에는 가운데를 가린 이름만 남긴다 (조준호 → 조*호). 맡은 선배가 받는 사람을 맞춰 보는 용도
  const maskName = v => { const c = [...opt(v, 20, '예금주 이름').replace(/\s+/g, ' ')]; return c.length < 2 ? c.join('') : c.length === 2 ? c[0] + '*' : c[0] + '*'.repeat(Math.min(c.length - 2, 4)) + c[c.length - 1]; };
  const place = () => PLACES[0];

  function create(options, saved, tools) {
    const cfg = { ...DEFAULTS, ...options };
    const db = { requests: [], rides: [], strikes: {}, log: [], verified: {}, notice: '', closed: false, ...saved };
    // 잘못 걸린 전체 마감을 한 번만 푼다. 이후에는 관리자 '마감하기'가 그대로 유지된다
    if (db.closedOnce !== 'reopened') { db.closed = false; db.closedOnce = 'reopened'; }
    // 12월 24일 오전 10시 무렵 보내기를 한 번만 멈춘다 (요청은 계속 받는다). 이후에는 관리자 '보내기 다시 켜기' 버튼이 정한다
    if (db.pausedOnce !== 'paused-1224') { db.paused = db.requests.length > 0; db.pausedOnce = 'paused-1224'; }
    for (const x of db.rides) x.joins = x.joins || [];
    // 공동 모금: 계좌는 관리자 화면에서만 넣고(코드에 적지 않는다), 공개(on)하기 전에는 아무 데도 안 보인다
    db.fund = { on: false, bank: '', no: '', holder: '', raised: 0, used: 0, gifts: [], ...db.fund };
    const who = ctx => (ctx.ip || '') + '|' + (ctx.dev || '');
    const { now, token } = tools;
    const hits = new Map();

    // 브라우저마다 한도를 두고, 같은 접속 주소 전체에는 넉넉한 한도를 하나 더 둔다
    // (학교 와이파이나 Railway 쪽 사정으로 여러 명이 같은 주소로 보일 수 있어서)
    const limit = (ctx, key, max, ms) => {
      const t = now(), keys = [[key + '|' + (ctx.ip || '') + '|' + (ctx.dev || ''), max], [key + '|' + (ctx.ip || ''), max * 25]];
      const lists = keys.map(([k]) => (hits.get(k) || []).filter(x => t - x < ms));
      if (lists.some((a, i) => a.length >= keys[i][1])) bad('잠시 뒤에 다시 시도해 주세요.');
      lists.forEach((a, i) => { a.push(t); hits.set(keys[i][0], a); });
      if (hits.size > 20000) hits.clear();
    };
    const find = (list, id) => list.find(x => x.id === id) || bad('찾을 수 없어요. 새로고침해 주세요.');
    const done = () => db.requests.filter(r => r.status === 'done');
    const total = () => done().reduce((n, r) => n + r.amount, 0);
    const doneCount = () => new Set(done().map(r => r.splitOf || r.id)).size;
    // counted: 모인 금액에 더한 것만 표시한다. 이 표시가 있어야 지울 때 다시 뺀다
    const addGift = g => { g.ok = true; g.counted = true; db.fund.raised += g.amount; };
    // 선배들의 한마디 보관함. 요청이나 모금 알림이 지워져도, '정보 지우기'를 해도 여기서는 지우지 않는다. 계좌와 금액은 넣지 않는다
    // state: ok(보임) / wait(모금 확인 전) / missing(못 받았다고 함) / deleted(관리자가 알림 삭제)
    const keepWord = (x, src, state = 'ok') => { if (x.cheer || x.donor) db.words.push({ id: x.id, src, at: x.sentAt || x.doneAt || x.at, t: x.cheer || '', by: x.donor || '', state, hidden: !!x.cheerHidden }); };
    const markWord = (id, o) => { const w = db.words.findLast(w => w.id === id); if (w) Object.assign(w, o); };
    if (!Array.isArray(db.words)) {
      db.words = [];
      db.requests.filter(r => r.status === 'sent' || r.status === 'done').forEach(r => keepWord(r, 'taxi'));
      db.fund.gifts.forEach(g => keepWord(g, 'fund', g.ok ? 'ok' : 'wait'));
      db.words.sort((a, b) => a.at - b.at);
    }
    const inPause = () => !db.pauseSkip && now() >= PAUSE_FROM && now() < PAUSE_TO;
    const paused = () => !!db.paused || inPause();
    const fundFull = () => cfg.fundClosed || db.fund.raised >= cfg.totalCap;   // 모금액만 센다
    const shut = () => db.closed;   // 상한은 공동 모금만 멈춘다. 학생 요청은 관리자가 마감할 때만 막는다
    const owned = (list, id, t) => { const r = find(list, id); if (!t || r.owner !== t) bad('올린 브라우저에서만 할 수 있어요.'); return r; };
    const claimed = (id, t) => { const r = find(db.requests, id); if (r.status !== 'locked' || !t || r.claim !== t) bad('시간이 지나 다른 분께 넘어갔어요.'); return r; };
    const reopen = r => { r.status = 'open'; delete r.lastClaim; delete r.lastSender; delete r.claim; delete r.until; delete r.donor; delete r.cheer; delete r.sentAt; delete r.autoAt; };
    const report = (x, ctx) => { const w = (ctx.ip || 'x') + (ctx.dev || ''); if (!x.reports.includes(w)) x.reports.push(w); if (x.reports.length >= REPORTS) x.hidden = true; return {}; };
    const note = (act, id) => { db.log.push({ at: now(), act, id: id || '' }); if (db.log.length > 300) db.log.splice(0, db.log.length - 300); };
    const left = x => x.seats - x.joins.length;

    function sweep() {
      const t = now();
      for (const r of db.requests) {
        if (r.status === 'locked' && r.until < t) { const c = r.claim, w = r.sender; reopen(r); r.lastClaim = c; r.lastSender = w; }
        if (r.status === 'sent' && t > autoAt(r)) { r.status = 'done'; r.doneAt = t; r.auto = true; delete r.pay; delete r.claim; delete r.sender; }
        if (r.pay && t - r.at > KEEP) { delete r.pay; if (r.status !== 'sent') r.status = 'closed'; }
      }
      db.rides = db.rides.filter(x => t - x.at < KEEP && t < x.leave + 2 * 3600e3);
      for (const k in db.verified) if (t - db.verified[k].at > KEEP) delete db.verified[k];
      if (db.log.length && t - db.log[0].at > KEEP) db.log = db.log.filter(l => t - l.at < KEEP);
    }

    const acts = {
      // 같은 학교 계정으로 로그인한 본인에게만 owner를 돌려줘서, 다른 브라우저에서도 '받았어요'가 보이게 한다
      state: (_, ctx) => ({
        now: now(), taxiMax: cfg.taxiMax, closed: shut(), paused: paused(), pausedTo: !db.paused && inPause() ? PAUSE_TO : 0, openAt: cfg.openAt, requireMail: !!cfg.requireMail, googleClientId: cfg.googleClientId || '', notice: db.notice || '',
        requests: db.requests.filter(r => !r.hidden && ['open', 'locked', 'sent'].includes(r.status))
          .map(({ id, name, from, to, amount, status, until, at, msg, donor, cheer, splitOf, sentAt, autoAt: auto, mail, owner, home }) => ({ ...(ctx.mail && mail === ctx.mail ? { owner } : {}), id, name, from, to, home: !!home, amount, status, until, at, msg: msg || '', donor: status === 'sent' ? (donor || '') : '', cheer: status === 'sent' ? (cheer || '') : '', splitOf: splitOf || '', autoAt: status === 'sent' ? autoAt({ autoAt: auto, sentAt, at }) : 0 })),
        // 사이트 맨 아래에 보이는 선배들의 한마디. 학생 이름이나 금액은 넣지 않는다
        // 한마디가 없고 이름만 적은 분도 '마음을 보탰어요'로 보인다
        // 공동 모금에 남긴 말은 관리자가 입금을 확인한 것만 보인다
        cheers: [...db.requests.filter(r => r.status === 'sent' || r.status === 'done'), ...db.fund.gifts.filter(g => g.ok)].filter(r => (r.cheer || r.donor) && !r.cheerHidden).sort((a, b) => (b.sentAt || b.doneAt || b.at) - (a.sentAt || a.doneAt || a.at)).slice(0, 150).map(r => ({ id: r.id, t: r.cheer || '', by: r.donor || '' })),
        waiting: new Set(db.requests.filter(r => !r.hidden && ['open', 'locked'].includes(r.status)).map(r => r.splitOf || r.id)).size,
        taxi: { count: doneCount(), sum: total() },
        fund: cfg.fundOpen && db.fund.on ? { raised: db.fund.raised, used: db.fund.used, full: fundFull(), ...(fundFull() ? {} : { bank: db.fund.bank, no: db.fund.no, holder: db.fund.holder }) } : null,
        rides: db.rides.filter(x => !x.hidden).sort((a, b) => a.leave - b.leave)
          .map(x => ({ id: x.id, from: x.from, to: x.to, leave: x.leave, seats: x.seats, left: left(x), closed: !!x.closed || left(x) <= 0 }))
      }),

      // 택시비
      'taxi.add': (a, ctx) => {
        if (shut()) bad('마감했어요. 새 요청은 받지 않아요.');
        const r = {
          id: token(6), owner: token(18), at: now(), status: 'open', reports: [],
          name: text(a.name, 10, '닉네임'), // 집에 가는 길은 출발지가 인사캠으로 고정되고, 학생이 적은 곳은 도착지가 된다
          ...(a.home === true ? { home: true, from: place(), to: text(a.from, 20, '도착지') } : { from: text(a.from, 20, '출발지'), to: place() }),
          amount: int(a.amount, 1000, cfg.taxiMax, '금액은 1,000원부터 ' + cfg.taxiMax.toLocaleString('ko-KR') + '원까지 됩니다.'),
          msg: opt(a.msg, 60, '한마디'),
          pay: { ...payInfo(a), ...(maskName(a.holder) ? { holder: maskName(a.holder) } : {}) }
        };
        if (a.photo !== true) bad('택시·기차·버스 이용내역 사진을 올려 주세요.');
        if (cfg.requireMail) {
          if (!ctx.mail) bad('학교 메일 인증을 먼저 해 주세요.');
          // 한 사람당 4건까지 (예: 기차 + 역에서 학교까지 택시). 나눠 올라간 건 1건으로 센다
          const own = db.requests.filter(x => x.mail === ctx.mail && x.status !== 'closed');
          if (new Set(own.map(x => x.splitOf || x.id)).size >= PER_PERSON) bad('학교 계정 하나당 요청은 ' + PER_PERSON + '건까지 할 수 있어요.');
          r.mail = ctx.mail;
        }
        // 연속 클릭으로 같은 요청이 두 번 들어오는 것 막기
        if (db.requests.some(x => x.by === who(ctx) && x.status === 'open' && (x.total || x.amount) === r.amount && now() - x.at < 60e3)) bad('방금 같은 요청을 올렸어요.');
        r.by = who(ctx);
        limit(ctx, 'add', 20, 3600e3);
        db.requests.push(r);
        // 4만 원 이상이면 처음부터 두세 건으로 나눠 올린다. 여러 사람이 동시에 보낼 수 있다
        const [first, ...others] = pieces(r.amount);
        if (others.length) {
          const total = r.amount;
          const rest = others.map(amount => ({ ...r, id: token(6), reports: [], amount, pay: { ...r.pay }, splitOf: r.id, total }));
          r.amount = first; r.splitOf = r.id; r.total = total;
          db.requests.push(...rest);
          return { id: r.id, owner: r.owner, splits: rest.map(x => x.id) };
        }
        return { id: r.id, owner: r.owner };
      },
      'taxi.claim': (a, ctx) => {
        // 이미 맡은 사람의 보냈어요·안 보낼래요는 막지 않는다. 막으면 같은 학생에게 두 번 갈 수 있다
        // 멈춘 동안에도 관리자는 직접 보낸다
        if (paused() && !ctx.admin) bad(db.paused ? '지금은 운영자가 직접 보내고 있어요.' : '오전 9시까지 보내기를 멈췄어요.');
        const r = find(db.requests, a.id);
        if (r.hidden || r.status !== 'open') bad('방금 다른 분이 맡았어요.');
        if (!ctx.admin && (db.strikes[who(ctx)] || 0) >= 2) bad('받지 못했다는 신고가 2번 쌓여 보내기를 할 수 없어요.');
        // 보내기 횟수에는 한도를 두지 않는다 (운영자가 공동 모금으로 연달아 보낸다)
        delete r.lastClaim; delete r.lastSender; r.status = 'locked'; r.claim = token(18); r.until = now() + LOCK; r.sender = who(ctx);
        return { claim: r.claim, pay: r.pay, until: r.until };
      },
      // 사진 파일은 server.js가 따로 보관하고, 여기서는 볼 자격만 확인한다
      'taxi.photo': a => { const r = claimed(a.id, a.claim); if (!r.pay) bad('사진이 지워졌어요.'); return { id: r.id }; },
      'taxi.release': a => { reopen(claimed(a.id, a.claim)); return {}; },
      'taxi.sent': a => {
        const late = db.requests.find(x => x.id === a.id && x.status === 'open' && a.claim && x.lastClaim === a.claim);
        if (late) { late.status = 'locked'; late.claim = a.claim; late.sender = late.lastSender; }
        const r = claimed(a.id, a.claim), donor = opt(a.donor, 12, '보낸 분 이름'), cheer = opt(a.note, 60, '후배에게 한마디');
        let split = '';
        if (a.part != null && Number(a.part) !== r.amount) {
          const part = Number(a.part);
          if (r.splitOf || r.amount < SPLIT_MIN || part !== half(r.amount)) bad('나눠 보내는 금액이 맞지 않아요. 새로고침해 주세요.');
          const rest = { id: token(6), owner: r.owner, at: r.at, status: 'open', reports: [], name: r.name, from: r.from, to: r.to, msg: r.msg, amount: r.amount - part, pay: { ...r.pay }, splitOf: r.splitOf || r.id };
          if (r.mail) rest.mail = r.mail;
          if (r.home) rest.home = true;
          if (r.by) rest.by = r.by;
          r.amount = part; if (!r.splitOf) r.splitOf = r.id; db.requests.push(rest); split = rest.id;
        }
        r.donor = donor; r.cheer = cheer; r.sentAt = now(); r.autoAt = r.sentAt + AUTO; r.status = 'sent'; keepWord(r, 'taxi');
        return split ? { split } : {};
      },
      'taxi.received': a => {
        const r = owned(db.requests, a.id, a.owner);
        if (r.status !== 'sent') bad('아직 보냈다는 표시가 없어요.');
        r.status = 'done'; r.doneAt = now(); delete r.pay; delete r.claim; delete r.sender; return {};
      },
      // 학생이 못 받았다고 하면 보낸 척한 사람에게 경고 1번. 2번이면 보내기를 막는다
      'taxi.missing': a => {
        const r = owned(db.requests, a.id, a.owner); if (r.status !== 'sent') bad('아직 보냈다는 표시가 없어요.');
        if (r.sender) db.strikes[r.sender] = (db.strikes[r.sender] || 0) + 1;
        markWord(r.id, { state: 'missing' }); delete r.sender; reopen(r); return {};
      },
      'taxi.cancel': a => {
        const r = owned(db.requests, a.id, a.owner);
        if (r.status !== 'open') bad('누군가 맡은 요청은 지금 지울 수 없어요.');
        db.requests.splice(db.requests.indexOf(r), 1); return {};
      },
      'taxi.report': (a, ctx) => report(find(db.requests, a.id), ctx),

      // 공동 모금에 보냈다는 알림. 바로 모인 금액에 더하고 남긴 말도 보인다. 안 들어온 돈은 관리자가 지우면 다시 빠진다
      'fund.sent': (a, ctx) => {
        if (!cfg.fundOpen || !db.fund.on || fundFull()) bad('지금은 공동 모금을 받지 않아요.');
        const g = { id: token(6), at: now(), ok: false, amount: int(a.amount, 1000, 5000000, '금액은 1,000원부터 적어 주세요.'), donor: opt(a.donor, 12, '보낸 분 이름'), cheer: opt(a.note, 60, '한마디') };
        limit(ctx, 'fund', 5, 600e3);
        if (db.fund.gifts.length >= 2000) bad('잠시 뒤에 다시 시도해 주세요.');
        if (g.amount <= GIFT_AUTO) addGift(g);
        db.fund.gifts.push(g); keepWord(g, 'fund', g.ok ? 'ok' : 'wait'); return { added: g.ok };
      },

      // 같이 타기
      'ride.add': (a, ctx) => {
        if (db.closed) bad('마감했어요.');
        const leave = Number(a.leave);
        if (!Number.isFinite(leave) || leave > now() + 2 * 86400e3) bad('출발 시각을 다시 확인해 주세요.');
        if (leave < now() - 600e3) bad('이미 지난 시간이에요. 출발 시각을 다시 확인해 주세요.');
        const x = {
          id: token(6), owner: token(18), at: now(), reports: [], joins: [], leave,
          from: text(a.from, 20, '출발 방면'), to: place(a.to),
          seats: int(a.seats, 1, 3, '빈자리는 1~3명입니다.'),
          chat: url(a.chat, '오픈채팅 링크', ['open.kakao.com'])
        };
        if (db.rides.some(y => y.by === who(ctx) && y.leave === x.leave && now() - y.at < 60e3)) bad('방금 같은 글을 올렸어요.');
        x.by = who(ctx);
        limit(ctx, 'ride', 10, 3600e3);
        db.rides.push(x);
        return { id: x.id, owner: x.owner };
      },
      // 참여하면 자리 하나를 차지하고 오픈채팅 링크를 받는다. Node는 요청을 하나씩 처리하므로 자리가 넘치지 않는다
      'ride.join': (a, ctx) => {
        const x = find(db.rides, a.id), w = who(ctx);
        if (x.joins.includes(w)) return { chat: x.chat };
        if (x.leave + 60e3 <= now()) bad('이미 출발한 카풀이에요.');
        if (x.hidden || x.closed || left(x) <= 0) bad('자리가 다 찼어요.');
        limit(ctx, 'join', 6, 600e3);
        x.joins.push(w); return { chat: x.chat };
      },
      'ride.leave': (a, ctx) => { const x = find(db.rides, a.id), i = x.joins.indexOf(who(ctx)); if (i >= 0) x.joins.splice(i, 1); return {}; },
      'ride.mine': a => { const x = owned(db.rides, a.id, a.owner); return { chat: x.chat }; },
      'ride.close': a => { const x = owned(db.rides, a.id, a.owner); x.closed = !x.closed; return {}; },
      'ride.cancel': a => { const x = owned(db.rides, a.id, a.owner); db.rides.splice(db.rides.indexOf(x), 1); return {}; },
      'ride.report': (a, ctx) => report(find(db.rides, a.id), ctx),

      // 총무
      // 사이트에 공개된 한마디 전체 (state는 최근 150개만 준다). 숨긴 것과 확인 안 된 것은 빼고, 개수만 알려 준다
      words: () => ({ kept: db.words.length, words: db.words.filter(w => w.state === 'ok' && !w.hidden).map(w => ({ t: w.t, by: w.by })).reverse() }),
      'admin.words': () => ({ words: db.words }),
      'admin.list': () => ({
        closed: db.closed, paused: paused(), notice: db.notice || '',
        fund: { ...db.fund, gifts: db.fund.gifts.slice(-200).reverse() },
        requests: db.requests.filter(r => r.status !== 'done' && r.status !== 'closed')
          .map(r => ({ id: r.id, name: r.name, from: r.from, to: r.to, home: !!r.home, amount: r.amount, status: r.status, hidden: !!r.hidden, reports: r.reports.length,
            // 같은 계좌로 올라온 다른 요청 수(나눠 올라간 짝은 빼고). 한 사람이 여러 번 받는지 보는 용도
            sameAcct: r.pay ? db.requests.filter(x => x !== r && x.pay && x.pay.no === r.pay.no && (x.splitOf || x.id) !== (r.splitOf || r.id) && !(r.mail && x.mail === r.mail)).length : 0 })),
        rides: db.rides.map(x => ({ id: x.id, from: x.from, left: left(x), hidden: !!x.hidden, reports: x.reports.length })),
        log: db.log.slice(-40).reverse(),
        // 송금 기록: 보냈어요가 눌린 것과 받았어요까지 끝난 것. 계좌는 넣지 않는다
        paid: db.requests.filter(r => r.status === 'sent' || r.status === 'done')
          .map(r => ({ id: r.id, cheerHidden: !!r.cheerHidden, name: r.name, from: r.from, to: r.to, home: !!r.home, amount: r.amount, donor: r.donor || '', cheer: r.cheer || '', status: r.status, sentAt: r.sentAt || 0, doneAt: r.doneAt || 0, at: r.at, auto: !!r.auto }))
          .sort((x, y) => (y.doneAt || y.sentAt || y.at) - (x.doneAt || x.sentAt || x.at))
      }),
      'admin.hide': a => { const r = find(db.requests, a.id); r.hidden = !r.hidden; if (!r.hidden) r.reports = []; note(r.hidden ? '요청 숨김' : '요청 다시 보임', r.id); return {}; },
      // 관리자는 맡지 않고도 이용내역 사진을 볼 수 있다. 본 기록은 관리 기록에 남긴다
      'admin.photo': a => { const r = find(db.requests, a.id); if (!r.pay) bad('사진과 계좌가 이미 지워졌어요.'); note('사진·계좌 확인', r.id); return { id: r.id, bank: r.pay.bank || '', no: r.pay.no || '' }; },
      // 운영자가 직접 보냈거나, 보낸 사람이 버튼을 깜빡했을 때 운영자가 '보냈어요'로 바꾼다. 이후는 학생 확인이나 15분 자동 완료
      'admin.sent': a => {
        const r = find(db.requests, a.id);
        if (r.status !== 'open' && r.status !== 'locked') bad('보내기 전이나 송금 중인 요청만 바꿀 수 있어요.');
        delete r.claim; delete r.until; delete r.lastClaim; delete r.lastSender; delete r.sender;
        r.donor = r.donor || ''; r.sentAt = now(); r.autoAt = r.sentAt + AUTO; r.status = 'sent'; r.byAdmin = true;
        note('운영자가 보냈어요 처리', r.id); return {};
      },
      'admin.fund': a => {
        const f = db.fund, money = (v, l) => int(v, 0, 100000000, l + '을 숫자로 적어 주세요.');
        const pay = payInfo(a), holder = text(a.holder, 20, '예금주');
        const raised = a.raised == null ? f.raised : money(a.raised, '모인 금액'), used = a.used == null ? f.used : money(a.used, '쓴 금액');
        if (used > raised) bad('쓴 금액이 모인 금액보다 많아요.');
        Object.assign(f, pay, { holder, raised, used }); note('공동 모금 정보 저장'); return {};
      },
      'admin.fundOn': () => { const f = db.fund; if (!f.on && !(f.no && f.holder)) bad('계좌와 예금주를 먼저 저장해 주세요.'); f.on = !f.on; note(f.on ? '공동 모금 공개' : '공동 모금 내림'); return {}; },
      'admin.giftOk': a => { const g = find(db.fund.gifts, a.id); if (g.ok) bad('이미 확인한 입금이에요.'); addGift(g); markWord(g.id, { state: 'ok' }); note('공동 모금 입금 확인', g.id); return {}; },
      'admin.giftDelete': a => { const g = find(db.fund.gifts, a.id); if (g.counted) db.fund.raised = Math.max(0, db.fund.raised - g.amount); db.fund.gifts.splice(db.fund.gifts.indexOf(g), 1); markWord(g.id, { state: 'deleted' }); note('공동 모금 알림 삭제', g.id); return {}; },
      'admin.hideCheer': a => { const r = db.fund.gifts.find(g => g.id === a.id) || find(db.requests, a.id); r.cheerHidden = !r.cheerHidden; markWord(r.id, { hidden: r.cheerHidden }); note(r.cheerHidden ? '한마디 숨김' : '한마디 다시 보임', r.id); return {}; },
      'admin.hideRide': a => { const x = find(db.rides, a.id); x.hidden = !x.hidden; if (!x.hidden) x.reports = []; note(x.hidden ? '카풀 숨김' : '카풀 다시 보임', x.id); return {}; },
      'admin.delete': a => {
        const r = find(db.requests, a.id);
        delete r.pay; delete r.claim; delete r.sender; if (r.status !== 'done') r.status = 'closed';
        note('요청 삭제', r.id); return {};
      },
      'admin.deleteRide': a => { const x = find(db.rides, a.id); db.rides.splice(db.rides.indexOf(x), 1); note('카풀 삭제', x.id); return {}; },
      'admin.notice': a => { db.notice = String(a.text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, 300); note(db.notice ? '공지 변경' : '공지 내림'); return {}; },
      'admin.pause': a => { db.paused = a.on === true; if (!db.paused && inPause()) db.pauseSkip = true; note(db.paused ? '보내기 멈춤' : '보내기 다시 켬'); return {}; },
      'admin.close': () => { db.closed = !db.closed; note(db.closed ? '전체 마감' : '마감 풀기'); return {}; },
      'admin.wipe': () => {
        db.strikes = {}; db.verified = {};
        for (const r of db.requests) { delete r.pay; delete r.claim; delete r.sender; delete r.mail; if (r.status !== 'done') r.status = 'closed'; }
        db.rides = []; Object.assign(db.fund, { on: false, bank: '', no: '', holder: '', gifts: [] }); db.notice = ''; db.closed = true; note('행사 끝, 정보 전체 삭제'); return {};
      }
    };

    return {
      db, Bad,
      // 학교 메일 인증: 메일 주소는 해시(mail)로만 다루고, 브라우저에는 토큰을 준다
      verify(mail) { sweep(); const t = token(24); db.verified[t] = { mail, at: now() }; return t; },
      mailOf(t) { const v = t && Object.prototype.hasOwnProperty.call(db.verified, t) && db.verified[t]; return v && now() - v.at < KEEP ? v.mail : ''; },
      run(name, args, ctx = {}) {
        if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(acts, name)) bad('없는 요청이에요.');
        if (now() < cfg.openAt && !ctx.admin && ['taxi.add', 'taxi.claim', 'ride.add', 'ride.join'].includes(name)) bad('아직 열리기 전이에요. 12월 23일 0시부터 쓸 수 있어요.');
        if (name.startsWith('admin.') && !ctx.admin) bad('관리자 열쇠가 맞지 않아요.');
        sweep();
        return acts[name](args && typeof args === 'object' ? args : {}, ctx);
      }
    };
  }
  return { create, DEFAULTS, PAY_HOSTS, BANKS, PLACES, REPORTS, SPLIT_MIN, half, pieces };
});
