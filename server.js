// 외부 패키지 없이 Node 20 이상에서 돌아갑니다:  node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const zlib = require('zlib');
const { create } = require('./core.js');
const cheers = require('./cheers.js');

const PORT = process.env.PORT || 3000;
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const KEY = process.env.ADMIN_KEY || '';
const FILE = path.join(DIR, 'data.json');
const PICS = path.join(DIR, 'photos');
fs.mkdirSync(PICS, { recursive: true });

// 저장 파일이 깨졌으면 직전 정상본(.bak)으로 시작한다
const readSaved = () => {
  for (const f of [FILE, FILE + '.bak']) {
    try { if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { console.error('저장 파일을 읽지 못함:', path.basename(f)); }
  }
  return {};
};
const saved = readSaved();
// 접속 주소 해시용 소금. 재시작해도 같은 값을 써야 카풀 참여·신고·허위 송금 기록이 이어진다
const SALT = path.join(DIR, 'salt');
if (!fs.existsSync(SALT)) fs.writeFileSync(SALT, crypto.randomBytes(16), { mode: 0o600 });
const salt = fs.readFileSync(SALT);
// 여는 시각. 기본값 2026-12-23 0시(한국). 바꾸려면 Railway 변수 OPEN_AT에 2026-12-23T09:00:00+09:00처럼 넣기
const openAt = Date.parse(process.env.OPEN_AT || '2026-12-22T00:00:00+09:00') || 0;
// 학교 메일 인증. Railway 무료·체험 플랜은 SMTP(Gmail 비밀번호 방식)를 막기 때문에
// Brevo의 HTTPS API로 보낸다. BREVO_KEY와 MAIL_FROM(Brevo에서 인증한 보내는 주소)이 있으면 켜진다.
const E = process.env;
let mailer = null;
if (E.MAIL_TRANSPORT === 'json') mailer = require('nodemailer').createTransport({ jsonTransport: true });
else if (E.BREVO_KEY && E.MAIL_FROM) mailer = {
  async sendMail({ to, subject, text }) {
    const r = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { 'api-key': E.BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ sender: { name: '성균관대학교 택시비 후원창구', email: E.MAIL_FROM }, to: [{ email: to }], subject, textContent: text })
    });
    if (!r.ok) { const e = new Error('brevo ' + r.status); e.code = 'BREVO_' + r.status; throw e; }
    return {};
  }
};
// 구글 학교계정 로그인. GOOGLE_CLIENT_ID가 있으면 켜진다 (Google Cloud에서 만든 웹 클라이언트 ID)
const GID = (E.GOOGLE_CLIENT_ID || '').trim();
const SCHOOL_DOMAIN = 'g.skku.edu';
async function authGoogle(args) {
  const cred = String(args.credential || '');
  if (!GID || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(cred) || cred.length > 4000) return [400, { error: '로그인 정보가 올바르지 않아요.' }];
  let t;
  try {
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(cred), { signal: AbortSignal.timeout(10000) });
    if (!r.ok) return [400, { error: '구글 로그인을 확인하지 못했어요. 다시 시도해 주세요.' }];
    t = await r.json();
  } catch (e) { console.error('구글 확인 실패:', e && e.name); return [500, { error: '구글 로그인을 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.' }]; }
  const email = String(t.email || '').toLowerCase();
  if (t.aud !== GID || !['accounts.google.com', 'https://accounts.google.com'].includes(t.iss) || Number(t.exp) * 1000 < Date.now()) return [400, { error: '구글 로그인을 확인하지 못했어요.' }];
  if (String(t.email_verified) !== 'true' || t.hd !== SCHOOL_DOMAIN || !email.endsWith('@' + SCHOOL_DOMAIN)) return [400, { error: '학교 계정(@g.skku.edu)으로 로그인해 주세요.' }];
  const token = store.verify(mailHash(email)); save();
  return [200, { token }];
}
const SCHOOL = /^[a-z0-9._%+-]{1,64}@(g\.)?skku\.edu$/;
const store = create({ openAt, requireMail: !!(mailer || GID), googleClientId: GID }, saved, {
  now: Date.now, token: n => crypto.randomBytes(n).toString('base64url')
});
let last = JSON.stringify(store.db);
const codes = new Map();   // 메일 해시 → { code, exp, tries }  (메모리에만, 10분)
const sends = new Map();   // 발송 횟수 제한
const hitLimit = (k, max, ms) => { const t = Date.now(), a = (sends.get(k) || []).filter(x => t - x < ms); if (a.length >= max) return true; a.push(t); sends.set(k, a); if (sends.size > 20000) sends.clear(); return false; };
const mailHash = m => crypto.createHmac('sha256', salt).update('mail:' + m).digest('base64url').slice(0, 22);
async function authSend(args, ip) {
  const email = String(args.email || '').trim().toLowerCase();
  if (!SCHOOL.test(email)) return [400, { error: '@g.skku.edu 또는 @skku.edu 학교 메일만 됩니다.' }];
  const h = mailHash(email);
  if (hitLimit('ip|' + ip, 8, 600e3) || hitLimit('m|' + h, 3, 600e3) || hitLimit('d|' + h, 10, 86400e3)) return [429, { error: '잠시 뒤에 다시 요청해 주세요.' }];
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  codes.set(h, { code, exp: Date.now() + 600e3, tries: 0 });
  try {
    const info = await mailer.sendMail({
      from: `"성균관대학교 택시비 후원창구" <${E.MAIL_FROM || 'test@example.com'}>`, to: email,
      subject: `[택시비 후원창구] 인증번호 ${code}`,
      text: `인증번호: ${code}\n\n10분 안에 사이트에 입력해 주세요. 직접 요청하지 않았다면 이 메일은 무시하면 됩니다.`
    });
    if (E.MAIL_TRANSPORT === 'json') fs.writeFileSync(path.join(DIR, 'test-mail.json'), info.message);
  } catch (e) { codes.delete(h); console.error('메일 발송 실패:', e && (e.code || e.name)); return [500, { error: '메일을 보내지 못했어요. 잠시 뒤 다시 시도해 주세요.' }]; }
  return [200, {}];
}
function authVerify(args) {
  const email = String(args.email || '').trim().toLowerCase(), h = mailHash(email), c = codes.get(h);
  if (!c || Date.now() > c.exp) return [400, { error: '인증번호가 만료됐어요. 다시 받아 주세요.' }];
  if (++c.tries > 5) { codes.delete(h); return [400, { error: '여러 번 틀렸어요. 인증번호를 다시 받아 주세요.' }]; }
  const a = Buffer.from(String(args.code || '').replace(/\D/g, '').padEnd(6, 'x')), b = Buffer.from(c.code);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return [400, { error: '인증번호가 맞지 않아요.' }];
  codes.delete(h);
  const token = store.verify(h); save();
  return [200, { token }];
}
const save = () => {
  const s = JSON.stringify(store.db);
  if (s === last) return;
  const fd = fs.openSync(FILE + '.tmp', 'w', 0o600);
  fs.writeSync(fd, s); fs.fsyncSync(fd); fs.closeSync(fd);
  if (fs.existsSync(FILE)) fs.copyFileSync(FILE, FILE + '.bak');
  fs.renameSync(FILE + '.tmp', FILE);
  last = s;
  // 송금 정보가 지워진 요청의 사진도 같이 지운다
  const keep = new Set(store.db.requests.filter(r => r.pay).map(r => r.id + '.jpg'));
  for (const f of fs.readdirSync(PICS)) if (!keep.has(f)) fs.rmSync(path.join(PICS, f), { force: true });
};
const pic = id => path.join(PICS, String(id).replace(/[^\w-]/g, '') + '.jpg');
// 브라우저가 줄여 보낸 JPEG만 받는다
const readPhoto = v => {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(v || ''));
  const buf = m && Buffer.from(m[1], 'base64');
  if (!buf || buf.length > 900000 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  return buf;
};

// 요청이 없어도 5분마다 만료(15분 선점, 48시간 삭제, 지난 카풀)를 처리한다
// 방문자 수: 주소(IP)를 해시로만 남겨 같은 주소는 한 명으로 센다. 원래 주소는 저장하지 않는다
const VISITS = path.join(DIR, 'visits.json');
const visits = new Map();
try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(VISITS, 'utf8')))) visits.set(k, v); } catch {}
// 감사 페이지 방문은 셋째 칸에 처음 본 시각을 남긴다. 따로 세기 전(12/24 18:25~23:54)에 온 주소는 감사 페이지를 본 것으로 친다
const THANKS_FROM = Date.parse('2026-12-24T18:25:00+09:00'), THANKS_SPLIT = Date.parse('2026-12-24T23:54:40+09:00');
for (const v of visits.values()) if (!v[2] && v[1] >= THANKS_FROM && v[1] < THANKS_SPLIT) v[2] = v[1];
let visitsDirty = false;
const seen = (req, isThanks) => {
  const raw = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
  const h = crypto.createHmac('sha256', salt).update('v|' + raw).digest('base64url').slice(0, 12);
  const t = Date.now(), v = visits.get(h);
  const e = v || [t, t];
  e[1] = t; if (isThanks && !e[2]) e[2] = t;
  if (!v) visits.set(h, e);
  visitsDirty = true;
};
const saveVisits = () => { if (!visitsDirty) return; visitsDirty = false; try { fs.writeFileSync(VISITS + '.tmp', JSON.stringify(Object.fromEntries(visits))); fs.renameSync(VISITS + '.tmp', VISITS); } catch (e) { console.error('방문 기록 저장 실패:', e.message); } };
setInterval(saveVisits, 30e3).unref();
process.on('SIGTERM', () => { saveVisits(); process.exit(0); });
const visitStats = () => {
  const t = Date.now(), d = new Date(t + 9 * 3600e3); d.setUTCHours(0, 0, 0, 0); const today = d.getTime() - 9 * 3600e3;
  let day = 0, hour = 0, now = 0, thanks = 0, thanksMixed = 0;
  for (const [f, l, th] of visits.values()) { if (th) { thanks++; if (th < THANKS_SPLIT) thanksMixed++; } if (l >= today) day++; if (l >= t - 3600e3) hour++; if (l >= t - 5 * 60e3) now++; }
  return { total: visits.size, today: day, hour, now, thanks, thanksMixed };
};
setInterval(() => { try { store.run('state', {}, {}); save(); } catch (e) { console.error('정리 작업 실패:', e.message); } }, 5 * 60e3).unref();
process.on('uncaughtException', e => console.error('예상 못한 오류:', e && e.message));
process.on('unhandledRejection', e => console.error('예상 못한 오류:', e && e.message));

const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace('data-mode="demo"', 'data-mode="live"');
// 첫 화면은 감사 페이지다. 한마디는 저장소에 올리지 않고 서버의 보관함(db.words)에서 채운다
const thanks = fs.readFileSync(path.join(__dirname, 'thanks.html'), 'utf8');
let thanksCache = null;
const thanksPage = () => {
  if (!thanksCache || Date.now() - thanksCache.at > 60e3) {
    const html = thanks.replace('<!--한마디-->', () => cheers.render(store.db.words));
    thanksCache = { at: Date.now(), html, gz: zlib.gzipSync(html) };
  }
  return thanksCache;
};
const core = fs.readFileSync(path.join(__dirname, 'core.js'));
const privacy = fs.readFileSync(path.join(__dirname, 'privacy.html'), 'utf8');
const hash = s => crypto.createHash('sha256').update(s).digest();
const isAdmin = k => KEY.length >= 12 && crypto.timingSafeEqual(hash(String(k || '')), hash(KEY));
const tries = new Map();

const send = (res, code, type, body) => {
  res.writeHead(code, {
    'content-type': type + '; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'strict-origin-when-cross-origin'
  });
  res.end(body);
};
const json = (res, code, o) => send(res, code, 'application/json', JSON.stringify(o));

function googleReturn(req, res) {
  let body = '', over = false;
  req.setEncoding('utf8');
  req.on('error', () => {});
  req.on('data', d => { if (over) return; body += d; if (body.length > 10000) over = true; });
  req.on('end', async () => {
    const ua = String(req.headers['user-agent'] || '');
    const kind = /KAKAOTALK|NAVER|everytime|Instagram|; wv\)/i.test(ua) ? '앱 안 브라우저' : /CriOS/.test(ua) ? '아이폰 크롬' : /SamsungBrowser/.test(ua) ? '삼성 인터넷' : /Android/.test(ua) ? '안드로이드 크롬' : /iPhone|iPad/.test(ua) ? '아이폰 사파리' : '컴퓨터';
    const page = (ok, msg, token) => { if (!ok) console.log('구글 로그인 실패 (' + kind + '): ' + msg); return send(res, 200, 'text/html', `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>로그인</title></head><body style="font:16px/1.6 sans-serif;padding:32px 20px;max-width:520px;margin:auto"><p>${msg}</p><p><a href="/taxi#taxi">후원창구로 돌아가기</a></p><script>${ok ? `try{localStorage.setItem('skku-auth',${JSON.stringify(token).replace(/</g, '\\u003c')});localStorage.setItem('skku-open-ask','1')}catch(e){}location.replace('/taxi#taxi');` : ''}</script></body></html>`); };
    if (over) return page(false, '로그인 정보가 너무 커요. 다시 시도해 주세요.');
    const f = new URLSearchParams(body);
    const cookie = Object.fromEntries(String(req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(p => p.length === 2));
    if (!f.get('g_csrf_token') || f.get('g_csrf_token') !== cookie.g_csrf_token) return page(false, '로그인 확인에 실패했어요. 다시 시도해 주세요.');
    const raw = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
    const ip = crypto.createHmac('sha256', salt).update(raw).digest('base64url').slice(0, 16);
    if (hitLimit('g|' + ip, 30, 600e3)) return page(false, '잠시 뒤에 다시 시도해 주세요.');
    try {
      const [code, out] = await authGoogle({ credential: f.get('credential') });
      if (code === 200) return page(true, '인증됐어요. 후원창구로 돌아가는 중…', out.token);
      return page(false, out.error || '로그인을 확인하지 못했어요.');
    } catch { return page(false, '로그인을 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.'); }
  });
}

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') {
    seen(req, true);
    const t = thanksPage();
    if (!/\bgzip\b/.test(String(req.headers['accept-encoding']))) return send(res, 200, 'text/html', t.html);
    res.setHeader('content-encoding', 'gzip'); res.setHeader('vary', 'accept-encoding');
    return send(res, 200, 'text/html', t.gz);
  }
  // 원래 택시비 후원창구. 관리자 화면도 여기 맨 아래에 있다
  if (req.method === 'GET' && url === '/taxi') { seen(req); return send(res, 200, 'text/html', page); }
  if (req.method === 'GET' && url === '/privacy') return send(res, 200, 'text/html', privacy);
  if (req.method === 'GET' && url === '/core.js') return send(res, 200, 'text/javascript', core);
  // 구글 로그인 리디렉트 방식: 구글이 이 주소로 폼을 보내면 확인하고 사이트로 돌려보낸다
  if (req.method === 'POST' && url === '/auth/google') return googleReturn(req, res);
  // 로그인 뒤 뒤로가기나 새로고침으로 이 주소가 다시 열리면 사이트로 돌려보낸다
  if (req.method === 'GET' && url === '/auth/google') { res.writeHead(302, { location: '/taxi#taxi' }); return res.end(); }
  if (req.method !== 'POST' || !url.startsWith('/api/')) return send(res, 404, 'text/plain', '없는 주소입니다.');
  if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: '잘못된 요청이에요.' });

  let body = '';
  req.setEncoding('utf8');
  const max = url === '/api/taxi.add' ? 1300000 : 5000;
  let over = false;
  req.on('error', () => {});
  req.on('data', d => { if (over) return; body += d; if (body.length > max) { over = true; json(res, 413, { error: '사진이 너무 커요. 화면 캡처로 다시 올려 주세요.' }); req.resume(); } });
  req.on('end', () => {
    if (over) return;
    // Railway가 넣어 주는 접속 주소. 그대로 저장하지 않고 해시만 씁니다.
    const raw = String(req.headers['x-real-ip'] || req.socket.remoteAddress);
    const ip = crypto.createHmac('sha256', salt).update(raw).digest('base64url').slice(0, 16);
    try {
      const name = url.slice(5);
      let key = ''; try { key = decodeURIComponent(req.headers['x-admin-key'] || ''); } catch {}
      // 관리자 열쇠: 관리자 기능은 꼭 필요하고, 다른 요청에서도 맞으면 열리기 전 테스트를 허용한다.
      // 틀린 열쇠는 어느 요청에서든 같은 한도(10분에 10번)로 센다.
      let admin = false;
      if (name.startsWith('admin.') || key) {
        const t = (tries.get(ip) || []).filter(x => Date.now() - x < 600e3);
        if (t.length >= 10) { if (name.startsWith('admin.')) return json(res, 429, { error: '10분 뒤에 다시 시도해 주세요.' }); }
        else { admin = isAdmin(key); if (!admin && key) { t.push(Date.now()); tries.set(ip, t); } }
      }
      const args = JSON.parse(body || '{}');
      if (name === 'auth.google') {
        if (!GID) return json(res, 400, { error: '구글 로그인이 아직 켜져 있지 않아요.' });
        if (hitLimit('g|' + ip, 30, 600e3)) return json(res, 429, { error: '잠시 뒤에 다시 시도해 주세요.' });
        return authGoogle(args).then(([c, o]) => json(res, c, o)).catch(() => json(res, 500, { error: '구글 로그인을 확인하지 못했어요.' }));
      }
      if (name === 'auth.send' || name === 'auth.verify') {
        if (!mailer) return json(res, 400, { error: '메일 인증이 아직 켜져 있지 않아요.' });
        if (name === 'auth.verify') { const [c, o] = authVerify(args); return json(res, c, o); }
        return authSend(args, ip).then(([c, o]) => json(res, c, o)).catch(() => json(res, 500, { error: '메일을 보내지 못했어요.' }));
      }
      let photo = null;
      if (name === 'taxi.add') { photo = readPhoto(args.photo); args.photo = !!photo; }
      const dev = String(req.headers['x-device'] || '').replace(/[^\w-]/g, '').slice(0, 32);
      const mail = store.mailOf(String(req.headers['x-auth'] || ''));
      if (name === 'state') seen(req);
      const out = store.run(name, args, { ip, dev, admin, mail });
      if (name === 'admin.list') out.visits = visitStats();
      // 나눠 보내서 남은 금액이 새 요청으로 올라가면 이용내역 사진도 같이 쓴다
      if (name === 'taxi.sent' && out.split) { try { if (fs.existsSync(pic(args.id))) fs.copyFileSync(pic(args.id), pic(out.split)); } catch {} }
      if (photo) {
        try { for (const id of [out.id, ...(out.splits || [])]) fs.writeFileSync(pic(id), photo, { mode: 0o600 }); }
        catch (e) { store.db.requests = store.db.requests.filter(r => r.id !== out.id && r.splitOf !== out.id); throw e; }
      }
      if (name === 'taxi.photo' || name === 'admin.photo') {
        const f = pic(out.id);
        return json(res, 200, { src: fs.existsSync(f) ? 'data:image/jpeg;base64,' + fs.readFileSync(f).toString('base64') : '', ...(name === 'admin.photo' ? { bank: out.bank, no: out.no } : {}) });
      }
      save();
      json(res, 200, out);
    } catch (e) {
      if (e instanceof store.Bad) return json(res, 400, { error: e.message });
      if (e instanceof SyntaxError) return json(res, 400, { error: '잘못된 요청이에요.' });
      // 요청 내용(계좌 등)은 남기지 않고 오류 종류만 남긴다
      console.error('처리 오류:', url, e && e.message);
      if (!res.headersSent) json(res, 500, { error: '서버에 잠깐 문제가 생겼어요. 다시 시도해 주세요.' });
    }
  });
});
server.requestTimeout = 30000;
server.listen(PORT, () => console.log('listening on ' + PORT + (KEY.length < 12 ? ' (ADMIN_KEY 12자 이상 필요)' : '') + (GID ? ' (구글 학교계정 로그인 켜짐)' : '') + (mailer ? ' (학교 메일 인증 켜짐)' : '') + (!GID && !mailer ? ' (재학생 인증 꺼짐)' : '')));
