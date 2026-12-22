// 외부 패키지 없이 Node 20 이상에서 돌아갑니다:  node server.js
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const { create } = require('./core.js');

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
const openAt = Date.parse(process.env.OPEN_AT || '2026-12-23T00:00:00+09:00') || 0;
const store = create({ openAt }, saved, {
  now: Date.now, token: n => crypto.randomBytes(n).toString('base64url')
});
let last = JSON.stringify(store.db);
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
setInterval(() => { try { store.run('state', {}, {}); save(); } catch (e) { console.error('정리 작업 실패:', e.message); } }, 5 * 60e3).unref();
process.on('uncaughtException', e => console.error('예상 못한 오류:', e && e.message));
process.on('unhandledRejection', e => console.error('예상 못한 오류:', e && e.message));

const page = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8').replace('data-mode="demo"', 'data-mode="live"');
const core = fs.readFileSync(path.join(__dirname, 'core.js'));
const hash = s => crypto.createHash('sha256').update(s).digest();
const isAdmin = k => KEY.length >= 12 && crypto.timingSafeEqual(hash(String(k || '')), hash(KEY));
const tries = new Map();

const send = (res, code, type, body) => {
  res.writeHead(code, {
    'content-type': type + '; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer'
  });
  res.end(body);
};
const json = (res, code, o) => send(res, code, 'application/json', JSON.stringify(o));

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (req.method === 'GET' && url === '/') return send(res, 200, 'text/html', page);
  if (req.method === 'GET' && url === '/core.js') return send(res, 200, 'text/javascript', core);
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
      let admin = false;
      if (name.startsWith('admin.')) {
        const t = (tries.get(ip) || []).filter(x => Date.now() - x < 600e3);
        if (t.length >= 10) return json(res, 429, { error: '10분 뒤에 다시 시도해 주세요.' });
        admin = isAdmin(key);
        if (!admin) { t.push(Date.now()); tries.set(ip, t); }
      }
      const args = JSON.parse(body || '{}');
      let photo = null;
      if (name === 'taxi.add') { photo = readPhoto(args.photo); args.photo = !!photo; }
      const dev = String(req.headers['x-device'] || '').replace(/[^\w-]/g, '').slice(0, 32);
      const out = store.run(name, args, { ip, dev, admin });
      if (photo) {
        try { fs.writeFileSync(pic(out.id), photo, { mode: 0o600 }); }
        catch (e) { store.db.requests = store.db.requests.filter(r => r.id !== out.id); throw e; }
      }
      if (name === 'taxi.photo') {
        const f = pic(out.id);
        return json(res, 200, { src: fs.existsSync(f) ? 'data:image/jpeg;base64,' + fs.readFileSync(f).toString('base64') : '' });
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
server.listen(PORT, () => console.log('listening on ' + PORT + (KEY.length < 12 ? ' (ADMIN_KEY 12자 이상 필요)' : '')));
