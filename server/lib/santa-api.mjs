import { makeAssignments, quantumEntropy } from './quantum.mjs';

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
