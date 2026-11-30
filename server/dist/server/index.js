const SIZE = 64;
const encoder = new TextEncoder();

function fromHex(value) {
  if (typeof value !== 'string' || !/^[a-f\d]{128}$/i.test(value)) {
    throw new Error('Invalid quantum entropy');
  }
  return Uint8Array.from(value.match(/../g), pair => Number.parseInt(pair, 16));
}

const providers = [
  {
    name: 'LfD · ID Quantique',
    url: 'https://lfdr.de/qrng_api/qrng?length=64&format=HEX',
    read(data) {
      if (data.length !== SIZE) throw new Error('Invalid LfD entropy length');
      return fromHex(data.qrn);
    },
  },
  {
    name: 'ANU QRNG',
    url: 'https://qrng.anu.edu.au/API/jsonI.php?length=64&type=uint8',
    read(data) {
      if (data.success !== true || !Array.isArray(data.data) || data.data.length !== SIZE ||
          !data.data.every(n => Number.isInteger(n) && n >= 0 && n < 256)) {
        throw new Error('Invalid ANU entropy');
      }
      return Uint8Array.from(data.data);
    },
  },
  {
    name: 'NQSN · National University of Singapore',
    url: 'https://quantum-entropy.sg/beacon/2.0/pulse',
    read(data) {
      const pulse = data.pulse ?? data;
      if (!Number.isFinite(Date.parse(pulse.timeStamp)) ||
          Math.abs(Date.now() - Date.parse(pulse.timeStamp)) > 15 * 60_000) {
        throw new Error('Stale NQSN pulse');
      }
      return fromHex(pulse.localRandomValue);
    },
  },
];

export async function quantumEntropy() {
  return Promise.any(providers.map(async provider => {
    const response = await fetch(provider.url, {
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      cache: 'no-store',
      signal: AbortSignal.timeout(5500),
    });
    if (!response.ok) throw new Error('QRNG HTTP ' + response.status);
    const bytes = provider.read(await response.json());
    if (bytes.every(n => n === bytes[0])) throw new Error('Degenerate quantum entropy');
    return { bytes, source: provider.name };
  }));
}

export async function makeAssignments(ids, quantumBytes) {
  // The private server contribution protects assignments even if a beacon publishes its bits.
  const mixed = crypto.getRandomValues(new Uint8Array(SIZE));
  for (let i = 0; i < mixed.length; i++) mixed[i] ^= quantumBytes[i];
  const key = await crypto.subtle.importKey('raw', mixed, { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
  let cursor = 0;
  let block = new DataView(new ArrayBuffer(0));
  let counter = 0;

  async function uniform(size) {
    const ceiling = 0x100000000 - (0x100000000 % size);
    while (true) {
      if (cursor === block.byteLength) {
        block = new DataView(await crypto.subtle.sign('HMAC', key, encoder.encode('quantum-santa:' + counter++)));
        cursor = 0;
      }
      const value = block.getUint32(cursor);
      cursor += 4;
      if (value < ceiling) return value % size;
    }
  }

  // Conditioning a uniform Fisher–Yates permutation on having no fixed points
  // gives every valid assignment the same probability.
  for (let attempt = 0; attempt < 128; attempt++) {
    const shuffled = ids.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = await uniform(i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    if (shuffled.every((recipient, index) => recipient !== ids[index])) {
      return Object.fromEntries(ids.map((id, index) => [id, shuffled[index]]));
    }
  }
  throw new Error('Rejection limit reached');
}


const MAX_PARTICIPANTS = 80;
const secretPattern = /^[a-f0-9]{64}$/;
const roomPattern = /^[a-f0-9]{24}$/;
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const randomHex = size => hex(crypto.getRandomValues(new Uint8Array(size)));
const tokenEncoder = new TextEncoder();

async function hash(secret) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', tokenEncoder.encode(secret))));
}

// Recovery capabilities keep the original participant ID and draw unchanged.
const recoveryPattern = /^r1\.([a-f0-9]{64})\.([a-f0-9]{64})$/;

async function recoverySignature(room, participantId) {
  const key = await crypto.subtle.importKey('raw', tokenEncoder.encode(room.admin_hash),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key,
    tokenEncoder.encode('santa-recovery-v1:' + room.id + ':' + participantId))));
}

function verify(left, right) {
  if (typeof left !== "string" || typeof right !== 'string' || !secretPattern.test(left) || left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return diff === 0;
}

function reply(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

const fail = (status, message) => reply({ error: message }, status);
const count = result => result.meta.changes;

function nameValue(raw, limit) {
  if (typeof raw !== 'string') return '';
  const value = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  return value.length >= 2 && value.length <= limit && !/[\p{C}]/u.test(value) ? value : '';
}

export async function santaApi(request, env, getEntropy = quantumEntropy) {
  const action = new URL(request.url).pathname.slice('/api/santa/'.length);
  if (request.method !== 'POST') return fail(405, 'Используйте POST.');
  if (!request.headers.get('Content-Type')?.startsWith('application/json')) {
    return fail(415, 'Ожидается JSON.');
  }

  let body;
  try {
    const raw = await request.text();
    if (raw.length > 4096) return fail(413, 'Запрос слишком большой.');
    body = JSON.parse(raw);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
  } catch {
    return fail(400, 'Не удалось прочитать запрос.');
  }

  try {
    const db = env.DB;
    if (action === 'create') {
      if (!verify(body.setup ?? '', env.SANTA_SETUP_KEY)) return fail(403, 'Неверный ключ создания.');
      const title = nameValue(body.title, 72);
      if (!title) return fail(400, 'Введите название обмена от 2 до 72 символов.');
      const room = randomHex(12);
      const admin = randomHex(32);
      await db.prepare('INSERT INTO rooms (id, title, admin_hash) VALUES (?, ?, ?)')
        .bind(room, title, await hash(admin)).run();
      return reply({ room, admin }, 201);
    }

    if (typeof body.room !== 'string' || !roomPattern.test(body.room)) {
      return fail(404, 'Ссылка на обмен недействительна.');
    }

    const id = body.room;
    const room = await db.prepare(`
      SELECT id, title, admin_hash, revision, drawn_at, source,
        (SELECT COUNT(*) FROM participants WHERE room_id = rooms.id) AS total
      FROM rooms WHERE id = ?
    `).bind(id).first();
    if (!room) return fail(404, 'Ссылка на обмен недействительна.');

    const admin = typeof body.admin === 'string' && secretPattern.test(body.admin)
      && verify(await hash(body.admin), room.admin_hash);
    const guest = typeof body.guest === 'string' && secretPattern.test(body.guest)
      ? await hash(body.guest) : null;

    if (action === 'view' && body.recoveryKey !== undefined) {
      if (!admin) return fail(403, 'Действие доступно организатору.');
      if (typeof body.recoveryKey !== 'string' || !secretPattern.test(body.recoveryKey))
        return fail(400, 'Проверьте участника.');
      if (!room.drawn_at) return fail(409, 'Восстановление доступно после жеребьёвки.');
      const person = await db.prepare('SELECT id FROM participants WHERE room_id = ? AND id = ?')
        .bind(id, body.recoveryKey).first();
      if (!person) return fail(404, 'Участник не найден.');
      const signature = await recoverySignature(room, person.id);
      return reply({ recovery: 'r1.' + person.id + '.' + signature });
    }

    if (action === 'view') {
      if (body.admin && !admin) return fail(403, 'Ссылка организатора недействительна.');
      const result = { title: room.title, total: room.total, drawnAt: room.drawn_at,
        source: room.source, me: null };
      if (admin) {
        const roster = await db.prepare(`
          SELECT p.id, p.name, r.revision, r.drawn_at, r.source
          FROM rooms r LEFT JOIN participants p ON p.room_id = r.id
          WHERE r.id = ? ORDER BY p.name COLLATE NOCASE, p.id
        `).bind(id).all();
        const current = roster.results[0];
        result.roster = roster.results.filter(p => p.id).map(({ id: key, name }) => ({ key, name }));
        result.revision = current.revision;
        result.drawnAt = current.drawn_at;
        result.source = current.source;
        result.total = result.roster.length;
      }
      let participantId = guest;
      const recovered = typeof body.guest === 'string' ? recoveryPattern.exec(body.guest) : null;
      if (!admin && room.drawn_at && recovered &&
          verify(recovered[2], await recoverySignature(room, recovered[1]))) {
        participantId = recovered[1];
      }
      if (participantId) {
        result.me = await db.prepare(`
          SELECT p.name, recipient.name AS recipient, recipient.wish
          FROM participants p JOIN rooms r ON r.id = p.room_id
          LEFT JOIN participants recipient ON recipient.room_id = p.room_id
            AND recipient.id = json_extract(r.assignments, '$.' || p.id)
          WHERE p.room_id = ? AND p.id = ?
        `).bind(id, participantId).first();
      }
      return reply(result);
    }

    if (action === 'join') {
      const name = nameValue(body.name, 64);
      const wish = typeof body.wish === 'string' ? body.wish.trim() : '';
      if (!guest || !name || wish.length > 400) return fail(400, 'Проверьте имя и пожелание.');
      const key = name.toLowerCase().replaceAll('ё', 'е');
      const existing = await db.prepare('SELECT name FROM participants WHERE room_id = ? AND id = ?')
        .bind(id, guest).first();
      if (existing) return reply({ name: existing.name });
      if (room.drawn_at) return fail(409, 'Регистрация уже закрыта.');

      const inserted = await db.prepare(`
        INSERT INTO participants (room_id, id, name, name_key, wish)
        SELECT id, ?, ?, ?, ? FROM rooms
        WHERE id = ? AND drawn_at IS NULL AND
          (SELECT COUNT(*) FROM participants WHERE room_id = rooms.id) < ?
        ON CONFLICT DO NOTHING
      `).bind(guest, name, key, wish, id, MAX_PARTICIPANTS).run();
      if (count(inserted)) return reply({ name }, 201);

      const current = await db.prepare(`
        SELECT r.drawn_at, (SELECT COUNT(*) FROM participants WHERE room_id = r.id) AS total,
          (SELECT name FROM participants WHERE room_id = r.id AND id = ?) AS own_name
        FROM rooms r WHERE r.id = ?
      `).bind(guest, id).first();
      if (current.own_name) return reply({ name: current.own_name });
      if (current.drawn_at) return fail(409, 'Регистрация уже закрыта.');
      if (current.total >= MAX_PARTICIPANTS) return fail(409, 'В обмене уже 80 участников.');
      return fail(409, 'Это имя уже есть в списке. Если у вас тёзка, добавьте фамилию.');
    }

    if (action === 'remove' || action === 'draw') {
      if (!admin) return fail(403, 'Действие доступно организатору.');
      if (room.drawn_at) {
        return action === 'draw' ? reply({ drawnAt: room.drawn_at })
          : fail(409, 'Жеребьёвка уже проведена.');
      }
      if (action === 'remove') {
        if (typeof body.key !== 'string' || !secretPattern.test(body.key)) return fail(400, 'Проверьте участника.');
        const removed = await db.prepare(`
          DELETE FROM participants WHERE room_id = ? AND id = ?
            AND EXISTS (SELECT 1 FROM rooms WHERE id = ? AND drawn_at IS NULL)
        `).bind(id, body.key, id).run();
        return count(removed) ? reply({ ok: true }) : fail(409, 'Список изменился. Обновите страницу.');
      }

      if (body.revision !== room.revision) return fail(409, 'Список изменился. Проверьте его и повторите.');
      if (room.total < 2) return fail(409, 'Для жеребьёвки нужны хотя бы двое.');
      const roster = await db.prepare('SELECT id FROM participants WHERE room_id = ? ORDER BY id').bind(id).all();

      let entropy;
      try {
        entropy = await getEntropy();
      } catch {
        return fail(503, 'Квантовый источник сейчас недоступен. Попробуйте запустить жеребьёвку чуть позже.');
      }
      const ids = roster.results.map(p => p.id);
      if (ids.length !== room.total) return fail(409, 'Список изменился. Проверьте его и повторите.');
      const assignments = await makeAssignments(ids, entropy.bytes);
      const now = new Date().toISOString();

      const saved = await db.prepare(`
        UPDATE rooms SET drawn_at = ?, source = ?, assignments = ?
        WHERE id = ? AND revision = ? AND drawn_at IS NULL
      `).bind(now, entropy.source, JSON.stringify(assignments), id, room.revision).run();
      if (count(saved)) return reply({ drawnAt: now });
      const current = await db.prepare('SELECT drawn_at FROM rooms WHERE id = ?').bind(id).first();
      return current.drawn_at ? reply({ drawnAt: current.drawn_at })
        : fail(409, 'Список изменился. Проверьте его и повторите.');
    }

    return fail(404, 'Такой команды нет.');
  } catch (error) {
    console.error('Santa request failed', action, error?.message);
    return fail(500, 'Сервис временно недоступен. Попробуйте ещё раз.');
  }
}

const pages = {
  "/": {
    "type": "text/html; charset=utf-8",
    "body": "<!doctype html>\n<html lang=\"ru\">\n<head>\n  <meta charset=\"utf-8\">\n  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n  <meta name=\"referrer\" content=\"no-referrer\">\n  <meta name=\"theme-color\" content=\"#161531\">\n  <meta name=\"description\" content=\"Новогодний обмен подарками с квантовой жеребьёвкой.\">\n  <title>Квантовый Тайный Санта</title>\n  <link rel=\"stylesheet\" href=\"/santa.css\">\n  <script defer src=\"/santa.js\"></script>\n</head>\n<body>\n  <div class=\"shell\">\n    <header class=\"masthead\"><a class=\"brand\" href=\"/\" aria-label=\"Квантовый Санта\"><span class=\"orbital\" aria-hidden=\"true\">✳</span><span>КВАНТОВЫЙ САНТА</span></a><span class=\"season\">Новогодний обмен</span></header>\n    <main>\n      <div class=\"layout\">\n        <section class=\"hero\" aria-labelledby=\"title\">\n          <div class=\"sky\" aria-hidden=\"true\">\n            <div class=\"halo\"></div>\n            <div class=\"orbit orbit-a\"></div><div class=\"orbit orbit-b\"></div><div class=\"orbit orbit-c\"></div>\n            <span class=\"glint g1\">✦</span><span class=\"glint g2\">✦</span><span class=\"glint g3\">✧</span><span class=\"glint g4\">✦</span><span class=\"glint g5\">✧</span><span class=\"glint g6\">✦</span>\n            <div class=\"parcel\"><div class=\"parcel-top\"></div><div class=\"parcel-front\"></div><div class=\"parcel-side\"></div><div class=\"bow bow-a\"></div><div class=\"bow bow-b\"></div></div>\n            <span class=\"particle p1\"></span><span class=\"particle p2\"></span><span class=\"particle p3\"></span>\n          </div>\n          <h1 id=\"title\">Квантовый<br><em>Тайный Санта</em></h1>\n          <p>Кому достанется ваш подарок, решит квантовая жеребьёвка.</p>\n        </section>\n        <section class=\"station\" aria-label=\"Обмен подарками\">\n          <div id=\"app\"><div class=\"panel\"><p class=\"muted\">Загружаем обмен…</p></div></div>\n          <div id=\"message\" role=\"status\" aria-live=\"polite\"></div>\n          <noscript><p>Включите JavaScript, чтобы зарегистрироваться и открыть результат.</p></noscript>\n        </section>\n      </div>\n      <details class=\"rules\"><summary>Как проходит жеребьёвка</summary><div><p>Сначала участники регистрируются по общей ссылке. Когда список готов, организатор запускает жеребьёвку и регистрация закрывается.</p><p>Квантовый генератор участвует в случайном выборе распределения. Каждый дарит одному человеку и получает один подарок. Подарок самому себе исключён.</p><p>Имя получателя и его пожелания открываются по личной ссылке участника.</p></div></details>\n    </main>\n    <footer><span>Квантовый Тайный Санта</span><span>Каждому по подарку <span aria-hidden=\"true\">✦</span></span></footer>\n  </div>\n</body>\n</html>\n"
  },
  "/santa.css": {
    "type": "text/css; charset=utf-8",
    "body": ":root{color-scheme:dark;--bg:#161531;--paper:#fff8f2;--ink:#201936;--muted:#685d73;--violet:#5939aa;--light:#cec5e6;--warm:#ffd095;--line:#e5dbe7;--error:#982e4d;font:16px/1.5 system-ui,-apple-system,BlinkMacSystemFont,\"Segoe UI\",sans-serif}\n*{box-sizing:border-box}\nbody{margin:0;min-height:100vh;color:#f8f3ff;background:radial-gradient(ellipse at 22% 32%,#382458 0%,transparent 47%),radial-gradient(ellipse at 96% 75%,#242048 0%,transparent 39%),var(--bg)}\nbutton,input,textarea{font:inherit}\nbutton{cursor:pointer}\nbutton:disabled{cursor:default;opacity:.55}\na{color:inherit}\n[hidden]{display:none!important}\n:focus-visible{outline:3px solid #ec8d5b;outline-offset:4px}\n.shell{max-width:1200px;margin:auto;padding:0 42px}\n.masthead{min-height:85px;border-bottom:1px solid #ded2ff30;display:flex;align-items:center;justify-content:space-between;gap:12px}\n.brand{display:flex;align-items:center;gap:11px;font-size:.8rem;font-weight:800;letter-spacing:.13em;text-decoration:none}\n.orbital{width:34px;height:34px;display:grid;place-items:center;border:1px solid #ffc58aa6;border-radius:50%;font-size:1.2rem;color:var(--warm)}\n.season{color:var(--light);font-size:.9rem}\n.layout{display:grid;grid-template-columns:1fr minmax(340px,.81fr);gap:clamp(28px,6vw,88px);align-items:center;padding:clamp(32px,6vw,78px) 0 40px}\n.hero{min-width:0}\n.hero h1{font-family:Georgia,\"Times New Roman\",serif;font-size:clamp(2.6rem,5.9vw,5rem);line-height:.99;font-weight:400;letter-spacing:-.055em;margin:0}\n.hero h1 em{font-weight:400;color:var(--warm)}\n.hero p{max-width:340px;color:var(--light);font-size:1.06rem;margin:22px 0 0}\n.sky{position:relative;isolation:isolate;height:clamp(174px,24vw,284px);max-width:460px;margin:-16px 0 10px;overflow:hidden}\n.halo{position:absolute;inset:3% 0 7%;background:radial-gradient(ellipse at 50% 51%,#c875ce70 0%,#aa609851 21%,#5c3d9261 44%,transparent 70%);filter:blur(8px)}\n.orbit{position:absolute;left:50%;top:50%;width:78%;height:38%;border:1px solid #efcbff75;border-radius:50%}\n.orbit-a{transform:translate(-50%,-50%) rotate(-25deg);box-shadow:0 0 16px #e797e952}\n.orbit-b{transform:translate(-50%,-50%) rotate(27deg);border-color:#ffbb8c7a}\n.orbit-c{transform:translate(-50%,-50%) rotate(-3deg);width:90%;height:51%;border-style:dotted;border-color:#f1c9ed59}\n.glint,.particle{position:absolute;z-index:2;color:#ffe1b8;text-shadow:0 0 15px #fca9a8}\n.glint{font-size:1.12rem}\n.g1{top:16%;left:22%;font-size:.9rem}.g2{top:26%;right:17%;font-size:1.55rem}.g3{bottom:13%;right:25%;color:#d4b4ff}.g4{bottom:22%;left:13%;font-size:1.15rem}.g5{top:10%;left:64%;font-size:.7rem}.g6{bottom:9%;left:30%;font-size:.7rem}\n.particle{width:7px;height:7px;border-radius:50%;background:#ffbf8e;box-shadow:0 0 10px #ffb8a8}\n.p1{left:13%;top:52%}.p2{right:16%;bottom:36%;background:#d4abff;box-shadow:0 0 12px #d4abff}.p3{left:34%;top:18%;width:5px;height:5px}\n.parcel{position:absolute;z-index:1;left:50%;top:52%;width:135px;height:125px;transform:translate(-50%,-50%) rotate(-9deg) scale(1.05);filter:drop-shadow(0 10px 24px #16112f9c)}\n.parcel-front,.parcel-side,.parcel-top{position:absolute;inset:0}\n.parcel-front{clip-path:polygon(6% 35%,52% 52%,52% 99%,6% 77%);background:linear-gradient(90deg,#a053a9 25%,#ffd491 25% 36%,#894290 36%);box-shadow:inset 0 0 40px #3a1e82}\n.parcel-side{clip-path:polygon(52% 52%,96% 29%,96% 72%,52% 99%);background:linear-gradient(90deg,#522d83 64%,#e9a266 64% 76%,#663286 76%)}\n.parcel-top{clip-path:polygon(6% 35%,49% 13%,96% 29%,52% 52%);background:linear-gradient(29deg,transparent 44%,#ffd592 44% 54%,transparent 54%),linear-gradient(-30deg,#d48dce 40%,#ffdb9c 40% 49%,#dc9ad7 49%)}\n.bow{position:absolute;z-index:1;top:12px;width:37px;height:24px;left:50%;border:4px solid #ffe0a4;box-shadow:0 0 14px #ffa67368}\n.bow-a{transform:translateX(-93%) rotate(25deg);border-radius:82% 65% 22% 68%}\n.bow-b{transform:rotate(-37deg);border-radius:65% 82% 68% 22%}\n.station{min-width:0}\n.panel{padding:clamp(24px,4vw,43px);border-radius:26px;background:var(--paper);color:var(--ink);box-shadow:0 20px 84px #100c29a6}\n.panel h2{font-family:Georgia,\"Times New Roman\",serif;overflow-wrap:anywhere;font-size:clamp(1.7rem,3.2vw,2.45rem);font-weight:400;line-height:1.12;letter-spacing:-.025em;margin:0 0 10px}\n.panel p{margin:0 0 19px}\n.panel p:last-child{margin-bottom:0}\n.badge{display:inline-flex;align-items:center;gap:8px;border-radius:99px;padding:5px 11px;background:#eae0f5;color:#442775;font-size:.875rem;font-weight:700;margin-bottom:18px}\n.badge::before{content:\"\";width:7px;height:7px;border-radius:50%;background:#7959c4}\n.badge.finished{background:#e3f1e7;color:#1b593d}\n.badge.finished::before{background:#2b8460}\n.muted{color:var(--muted);overflow-wrap:anywhere}\n.forms{display:grid;gap:15px}\nlabel{display:block;color:var(--ink);font-weight:700;font-size:.9rem;margin-bottom:5px}\nlabel span{font-weight:400;color:var(--muted)}\ninput,textarea{width:100%;padding:10px 12px;background:#fffcfa;border:1px solid #cbbbd4;border-radius:10px;color:var(--ink);min-width:0}\ninput::placeholder,textarea::placeholder{color:#776781}\ntextarea{resize:vertical;min-height:80px;max-height:230px}\n.primary,.secondary,.text-button{display:inline-flex;min-height:44px;align-items:center;justify-content:center;gap:8px;border-radius:10px;font-weight:700;text-align:center;text-decoration:none}\n.primary{padding:10px 16px;background:var(--violet);color:#fff;border:1px solid transparent}\n.primary:hover:enabled{background:#442686}\n.secondary{padding:9px 13px;background:#f4edf7;color:#452a78;border:1px solid #e2d4ec}\n.secondary:hover:enabled,.secondary:hover[href]{background:#ece2f2}\n.text-button{padding:3px 8px;color:#643a90;background:transparent;border:0;font-size:.875rem}\n.actions{display:flex;flex-wrap:wrap;gap:9px;align-items:center;margin-top:15px}\n.wide{width:100%}\n.linkbox{margin-top:18px;border-top:1px solid var(--line);padding-top:15px}\n.linkbox div{display:flex;gap:6px;align-items:stretch}\n.linkbox input{font-size:.875rem}\n.linkbox button{flex:none}\n.roster{list-style:none;padding:0;margin:16px 0 19px;max-height:240px;overflow:auto;border-top:1px solid var(--line)}\n.roster li{display:flex;align-items:center;justify-content:space-between;gap:8px;border-bottom:1px solid var(--line);padding:6px 0;min-height:42px;overflow-wrap:anywhere}\n.confirm{margin-top:13px;padding:14px;border:1px solid #e3d0eb;background:#f6eef8;border-radius:12px}\n.confirm p{margin-bottom:0}\n.recipient{padding:15px;border:1px solid #e4cde9;border-radius:13px;background:#f5eaf5;margin:20px 0;overflow-wrap:anywhere}\n.recipient strong{display:block;font-size:1.35rem;margin-top:3px}\n.recipient p{margin:9px 0 0;white-space:pre-wrap}\n.facts{font-size:.875rem}\n#message:empty{display:none}\n#message{margin:10px 0 0;padding:10px 14px;border-radius:10px;color:#fff5f2;background:#423265;border:1px solid #745592}\n#message[data-error]{background:#672c4e;border-color:#b66086}\n.rules{margin:0 0 25px;border-top:1px solid #ded2ff30;border-bottom:1px solid #ded2ff30;padding:13px 0;color:var(--light)}\n.rules summary{cursor:pointer;color:#f7efff;font-weight:650}\n.rules div{max-width:56ch}\n.rules p{margin:10px 0}\nfooter{display:flex;justify-content:space-between;gap:12px;color:var(--light);font-size:.83rem;padding:0 0 24px}\nfooter span span{color:var(--warm)}\n@media(max-width:750px){.shell{padding:0 22px}.masthead{min-height:68px}.layout{grid-template-columns:1fr;gap:25px;padding:29px 0 32px}.hero{text-align:center}.sky{margin:-15px auto 3px;max-width:360px}.parcel{transform:translate(-50%,-50%) rotate(-9deg) scale(.85)}.hero p{margin:13px auto 0;font-size:1rem}.panel{border-radius:20px}.station{width:min(100%,540px);margin:auto}}\n@media(max-width:390px){.season{display:none}.shell{padding:0 16px}.linkbox div{flex-direction:column}.linkbox button{align-self:start}}\n"
  },
  "/santa.js": {
    "type": "application/javascript; charset=utf-8",
    "body": "(() => {\n  'use strict';\n\n  const app = document.querySelector('#app');\n  const message = document.querySelector('#message');\n  const locationURL = new URL(location.href);\n  const room = locationURL.searchParams.get('r');\n  const fragment = new URLSearchParams(locationURL.hash.slice(1));\n  const setup = fragment.get('setup');\n  const admin = fragment.get('admin');\n  const guestKey = 'quantum-santa:' + room;\n  let guest = fragment.get('gift') || storedGuest();\n  let state = null;\n  let busy = false;\n  let dialog = null;\n  let revealed = false;\n  let recoveredLink = null;\n  if (fragment.has('gift') && guest) storeGuest();\n\n  function storedGuest() {\n    try { return localStorage.getItem(guestKey); }\n    catch { return null; }\n  }\n\n  function storeGuest() {\n    try { localStorage.setItem(guestKey, guest); }\n    catch { /* The copyable personal link works without browser storage. */ }\n  }\n\n  function escape(value) {\n    return String(value ?? '').replace(/[&<>\"']/g, char => ({\n      '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;',\n    })[char]);\n  }\n\n  function panel(content) {\n    app.innerHTML = '<div class=\"panel\">' + content + '</div>';\n  }\n\n  function feedback(text, error = false) {\n    message.textContent = text;\n    message.toggleAttribute('data-error', error);\n  }\n\n  function link(tokenName, token, id = room) {\n    const url = new URL('/', location.origin);\n    if (id) url.searchParams.set('r', id);\n    if (tokenName) url.hash = new URLSearchParams([[tokenName, token]]).toString();\n    return url.href;\n  }\n\n  async function api(action, fields = {}) {\n    const response = await fetch('/api/santa/' + action, {\n      method: 'POST',\n      headers: { 'Content-Type': 'application/json' },\n      body: JSON.stringify({ room, admin, guest: admin ? null : guest, ...fields }),\n      cache: 'no-store',\n    });\n    const data = await response.json();\n    if (!response.ok) throw new Error(data.error || 'Сервис временно недоступен.');\n    return data;\n  }\n\n  function copyField(id, label, value) {\n    return '<div class=\"linkbox\"><label for=\"' + id + '\">' + label + '</label><div>' +\n      '<input id=\"' + id + '\" readonly value=\"' + escape(value) + '\" spellcheck=\"false\">' +\n      '<button class=\"secondary\" type=\"button\" data-copy=\"' + id + '\">Копировать</button></div></div>';\n  }\n\n  function header(status) {\n    const done = Boolean(state.drawnAt);\n    return '<div class=\"badge' + (done ? ' finished' : '') + '\">' + status + '</div><h2>' + escape(state.title) + '</h2>';\n  }\n\n  function totalText(total) {\n    const tens = total % 100;\n    const ones = total % 10;\n    return total + ' ' + (tens >= 11 && tens <= 14 ? 'участников' :\n      ones === 1 ? 'участник' : ones >= 2 && ones <= 4 ? 'участника' : 'участников');\n  }\n\n  function showAdmin() {\n    const done = Boolean(state.drawnAt);\n    const list = state.roster.length ? '<ul class=\"roster\" aria-label=\"Список участников\">' +\n      state.roster.map(person => '<li><span>' + escape(person.name) + '</span>' +\n        (done ? '<button class=\"text-button\" type=\"button\" data-recover=\"' + escape(person.key) + '\">Восстановить ссылку</button>' : '<button class=\"text-button\" type=\"button\" data-remove=\"' + person.key +\n          '\" aria-label=\"Удалить ' + escape(person.name) + '\">Удалить</button>') + '</li>').join('') + '</ul>' : '';\n    let confirm = '';\n    if (dialog?.action === 'draw') {\n      confirm = '<div class=\"confirm\"><p>В жеребьёвке участвуют все из текущего списка. После запуска список закроется, а пары сохранятся.</p>' +\n        '<div class=\"actions\"><button class=\"primary\" data-do=\"confirm\">Подтвердить жеребьёвку</button><button class=\"secondary\" data-do=\"cancel\">Отмена</button></div></div>';\n    }\n    if (dialog?.action === 'remove') {\n      confirm = '<div class=\"confirm\"><p>Удалить участника <strong>' + escape(dialog.name) +\n        '</strong> из списка?</p><div class=\"actions\"><button class=\"primary\" data-do=\"confirm\">Да, удалить</button>' +\n        '<button class=\"secondary\" data-do=\"cancel\">Отмена</button></div></div>';\n    }\n    panel(header(done ? 'Жеребьёвка проведена' : 'Регистрация открыта') +\n      '<p class=\"muted\">' + (done ? 'Участники могут открыть свой результат по личной ссылке.' :\n        'Пригласите участников и запустите жеребьёвку, когда все зарегистрируются.') + '</p>' +\n      copyField('invite', 'Общая ссылка для участников', link()) +\n      '<h3 class=\"facts\">' + totalText(state.total) + '</h3>' + list +\n      (done ? '<p class=\"muted facts\">Квантовый источник · ' + escape(state.source) + '</p>' :\n        '<div class=\"actions\"><button class=\"primary\" data-do=\"askDraw\"' +\n        (state.total < 2 || dialog ? ' disabled' : '') + '>Провести жеребьёвку</button>' +\n        '<button class=\"secondary\" data-do=\"refresh\">Обновить список</button></div>' +\n        (state.total < 2 ? '<p class=\"muted facts\">Для жеребьёвки нужны хотя бы двое.</p>' : '')) +\n      (recoveredLink ? copyField('recovered-link', 'Восстановленная личная ссылка', recoveredLink) +\n        '<button class=\"secondary\" data-do=\"hideRecovery\">Скрыть ссылку</button>' : '') + confirm);\n  }\n\n  function showParticipant() {\n    const done = Boolean(state.drawnAt);\n    const title = header(done ? 'Жеребьёвка проведена' : 'Регистрация открыта');\n    if (state.me) {\n      const me = state.me;\n      const result = revealed && me.recipient ? '<div class=\"recipient\"><span>Вы дарите подарок</span><strong>' +\n        escape(me.recipient) + '</strong>' + (me.wish ? '<p>' + escape(me.wish) + '</p>' : '') + '</div>' : '';\n      panel(title +\n        '<p class=\"muted\">Вы в списке под именем <strong>' + escape(me.name) + '</strong>.</p>' +\n        (done ? (result || '<button class=\"primary wide\" data-do=\"reveal\">Открыть получателя</button>') :\n          '<p>Сохраните личную ссылку. По ней можно вернуться за результатом с любого устройства.</p>' +\n          '<button class=\"secondary\" data-do=\"refresh\">Проверить результат</button>') +\n        copyField('personal', 'Ваша личная ссылка', link('gift', guest)));\n    } else if (done) {\n      panel(title + '<p class=\"muted\">Регистрация закрыта. Откройте сохранённую личную ссылку. Если потеряли её, обратитесь к организатору за восстановлением.</p>');\n    } else {\n      panel(title + '<p class=\"muted\">' + totalText(state.total) + ' в списке. Запишитесь, чтобы принять участие.</p>' +\n        '<form id=\"join\" class=\"forms\"><div><label for=\"name\">Ваше имя</label><input id=\"name\" name=\"name\" required minlength=\"2\" maxlength=\"64\" ' +\n        'autocomplete=\"name\" placeholder=\"Имя и фамилия\"></div><div><label for=\"wish\">Пожелание к подарку <span>· по желанию</span></label>' +\n        '<textarea id=\"wish\" name=\"wish\" maxlength=\"400\" placeholder=\"Что вас порадует?\"></textarea></div>' +\n        '<button class=\"primary wide\" type=\"submit\">Участвовать</button></form>');\n    }\n  }\n\n  async function refresh({ quiet = false } = {}) {\n    if (!room) return;\n    try {\n      const current = await api('view');\n      const changed = JSON.stringify(current) !== JSON.stringify(state);\n      if (quiet && (!changed || busy || dialog)) return;\n      const values = new FormData(app.querySelector('#join') || document.createElement('form'));\n      state = current;\n      if (admin) showAdmin(); else showParticipant();\n      const form = document.querySelector('#join');\n      if (form) {\n        form.elements.name.value = values.get('name') ?? '';\n        form.elements.wish.value = values.get('wish') ?? '';\n      }\n    } catch (error) {\n      if (quiet) return;\n      if (!state) panel('<h2>Не удалось открыть обмен</h2><button class=\"secondary\" data-do=\"refresh\">Попробовать ещё раз</button>');\n      feedback(error.message, true);\n    }\n  }\n\n  function showCreate() {\n    panel('<h2>Создать обмен</h2><p class=\"muted\">После создания появятся общая ссылка для участников и отдельная ссылка организатора.</p>' +\n      '<form id=\"create\" class=\"forms\"><div><label for=\"event\">Название обмена</label><input id=\"event\" name=\"title\" required minlength=\"2\" ' +\n      'maxlength=\"72\" value=\"Квантовый Тайный Санта\"></div><button class=\"primary\" type=\"submit\">Создать обмен</button></form>');\n  }\n\n  async function run(button, action) {\n    if (busy) return;\n    busy = true;\n    button.disabled = true;\n    feedback('');\n    try { await action(); }\n    catch (error) { feedback(error.message, true); }\n    finally {\n      busy = false;\n      button.disabled = false;\n    }\n  }\n\n  app.addEventListener('submit', event => {\n    event.preventDefault();\n    const fields = Object.fromEntries(new FormData(event.target));\n    const button = event.submitter || event.target.querySelector('button');\n    if (event.target.id === 'join') {\n      run(button, async () => {\n        guest ||= Array.from(crypto.getRandomValues(new Uint8Array(32)),\n          b => b.toString(16).padStart(2, '0')).join('');\n        storeGuest();\n        await api('join', fields);\n        await refresh();\n        feedback('Вы зарегистрировались. Скопируйте личную ссылку.');\n      });\n    }\n    if (event.target.id === 'create') {\n      run(button, async () => {\n        const created = await api('create', { ...fields, setup });\n        const adminLink = link('admin', created.admin, created.room);\n        history.replaceState(null, '', '/');\n        panel('<div class=\"badge\">Регистрация открыта</div><h2>Обмен создан</h2>' +\n          copyField('new-invite', 'Общая ссылка для участников', link(null, null, created.room)) +\n          copyField('new-admin', 'Личная ссылка организатора', adminLink) +\n          '<div class=\"actions\"><a class=\"primary\" href=\"' + escape(adminLink) + '\">Открыть управление</a></div>');\n      });\n    }\n  });\n\n  app.addEventListener('click', async event => {\n    const button = event.target.closest('button');\n    if (!button || busy) return;\n    if (button.dataset.copy) {\n      const input = document.getElementById(button.dataset.copy);\n      try {\n        await navigator.clipboard.writeText(input.value);\n        feedback('Ссылка скопирована.');\n      } catch {\n        input.focus();\n        input.select();\n        feedback('Ссылка выделена. Скопируйте её.');\n      }\n    }\n    if (button.dataset.recover) {\n      run(button, async () => {\n        recoveredLink = null;\n        const result = await api('view', { recoveryKey: button.dataset.recover });\n        if (typeof result.recovery !== 'string' || !/^r1\\.[a-f0-9]{64}\\.[a-f0-9]{64}$/.test(result.recovery))\n          throw new Error('Восстановление ещё недоступно на сервере.');\n        recoveredLink = link('gift', result.recovery);\n        showAdmin();\n        feedback('Скопируйте ссылку и передайте только этому участнику.');\n      });\n      return;\n    }\n    if (button.dataset.remove) {\n      const person = state.roster.find(p => p.key === button.dataset.remove);\n      dialog = { action: 'remove', ...person };\n      showAdmin();\n      app.querySelector('[data-do=\"confirm\"]').focus();\n    }\n    switch (button.dataset.do) {\n      case 'hideRecovery':\n        recoveredLink = null;\n        showAdmin();\n        feedback('');\n        break;\n      case 'refresh':\n        dialog = null;\n        feedback('');\n        await refresh();\n        break;\n      case 'reveal':\n        revealed = true;\n        showParticipant();\n        break;\n      case 'askDraw':\n        dialog = { action: 'draw', revision: state.revision };\n        showAdmin();\n        app.querySelector('[data-do=\"confirm\"]').focus();\n        break;\n      case 'cancel':\n        dialog = null;\n        showAdmin();\n        break;\n      case 'confirm':\n        run(button, async () => {\n          const operation = dialog;\n          dialog = null;\n          button.textContent = operation.action === 'draw' ? 'Запрашиваем квантовые числа…' : 'Удаляем…';\n          try {\n            await api(operation.action, { revision: operation.revision, key: operation.key });\n          } finally {\n            await refresh();\n          }\n          feedback(operation.action === 'draw' ? 'Жеребьёвка проведена.' : 'Участник удалён.');\n        });\n        break;\n    }\n  });\n\n  if (setup && !room) {\n    showCreate();\n  } else if (room) {\n    refresh();\n    setInterval(() => {\n      if (!document.hidden && !busy && !dialog && state && !state.drawnAt && (admin || state.me)) {\n        refresh({ quiet: true });\n      }\n    }, 25000);\n  } else {\n    panel('<h2>Обмен подарками</h2><p class=\"muted\">Для регистрации откройте общую ссылку, которую прислал организатор. Если вы уже зарегистрировались, вернитесь по личной ссылке.</p>');\n  }\n})();\n"
  }
};
const headers = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'self' https://chatgpt.com https://*.chatgpt.com; object-src 'none'; base-uri 'none'; form-action 'self'",
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/santa/')) return santaApi(request, env);
    const page = pages[pathname];
    if (!Object.hasOwn(pages, pathname) || !page) {
      return new Response('Страница не найдена.', { status: 404, headers });
    }
    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET, HEAD' } });
    }
    return new Response(request.method === 'HEAD' ? null : page.body, {
      headers: { ...headers, 'Content-Type': page.type, 'Cache-Control': 'no-cache' },
    });
  },
};
