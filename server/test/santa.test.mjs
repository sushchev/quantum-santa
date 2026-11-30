import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeAssignments } from '../lib/quantum.mjs';
import { santaApi } from '../lib/santa-api.mjs';

import { openDatabase, sqliteBinding } from '../lib/sqlite.mjs';
const fixtureEntropy = async () => ({ bytes: crypto.getRandomValues(new Uint8Array(64)), source: 'Fixture' });
const secret = char => char.repeat(64);

function service() {
  const setup = secret('f');
  const env = { SANTA_SETUP_KEY: setup, DB: sqliteBinding(openDatabase(':memory:')) };

  return async (action, fields, status = 200, entropy = fixtureEntropy) => {
    const request = new Request('https://santa.example/api/santa/' + action, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ setup, ...fields }),
    });
    const response = await santaApi(request, env, entropy);
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  };
}

test('a permutation gives exactly one recipient and no participant draws themselves', async () => {
  for (let size = 2; size <= 80; size++) {
    const ids = Array.from({ length: size }, (_, i) => String(i));
    const pairs = await makeAssignments(ids, (await fixtureEntropy()).bytes);
    assert.equal(Object.keys(pairs).length, size);
    assert.deepEqual(new Set(Object.values(pairs)), new Set(ids));
    assert.ok(ids.every(id => pairs[id] !== id));
  }
});

test('an entire exchange survives retries, races and QRNG unavailability', async () => {
  const api = service();
  await api('create', { title: 'Санта', setup: '' }, 403);
  const { room, admin } = await api('create', { title: 'Санта' }, 201);
  await api('draw', { room, admin, revision: 0 }, 409);
  const people = ['Алёна', 'Борис', 'Вера', 'Глеб'];
  for (const [i, name] of people.entries()) {
    await api('join', { room, guest: secret(String(i)), name, wish: 'Пожелание ' + i }, 201);
  }
  await api('join', { room, guest: secret('0'), name: people[0] });
  await api('join', { room, guest: secret('b'), name: '  аЛеНа ' }, 409);
  assert.equal((await api('view', { room })).total, 4);
  assert.equal((await api('view', { room, guest: secret('1') })).me.recipient, null);
  await api('draw', { room, revision: 4 }, 403);
  await api('draw', { room, admin, revision: 4 }, 503, () => { throw new Error('Offline'); });
  assert.equal((await api('view', { room, admin })).drawnAt, null);

  let release, ready;
  const hold = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { ready = resolve; });
  const staleDraw = api('draw', { room, admin, revision: 4 }, 409, async () => {
    ready();
    await hold;
    return fixtureEntropy();
  });
  await entered;
  const current = await api('view', { room, admin });
  await api('remove', { room, admin, key: current.roster.find(p => p.name === 'Глеб').key });
  await api('join', { room, guest: secret('3'), name: 'Глеб', wish: 'Пожелание 3' }, 201);
  release();
  await staleDraw;

  const draws = await Promise.all([
    api('draw', { room, admin, revision: 6 }),
    api('draw', { room, admin, revision: 6 }),
  ]);
  assert.equal(draws[0].drawnAt, draws[1].drawnAt);
  const pairs = new Map();
  for (const [i, name] of people.entries()) {
    const { me } = await api('view', { room, guest: secret(String(i)) });
    assert.equal(me.name, name);
    assert.notEqual(me.recipient, name);
    assert.equal(me.wish, 'Пожелание ' + people.indexOf(me.recipient));
    pairs.set(name, me.recipient);
  }
  assert.deepEqual(new Set(pairs.values()), new Set(people));
  const publicView = await api('view', { room });
  assert.equal(publicView.me, null);
  assert.equal(publicView.roster, undefined);
  const adminView = await api('view', { room, admin });
  assert.equal(adminView.source, 'Fixture');
  assert.ok(adminView.roster.every(p => !p.recipient && !p.wish));
  await api('join', { room, guest: secret('a'), name: 'Дима' }, 409);
  await api('remove', { room, admin, key: adminView.roster[0].key }, 409);
});

test('admin recovery preserves old links and existing assignments', async () => {
  const api = service();
  const { room, admin } = await api('create', { title: 'Восстановление' }, 201);
  await api('join', { room, guest: secret('1'), name: 'Первый' }, 201);
  await api('join', { room, guest: secret('2'), name: 'Второй' }, 201);
  const roster = (await api('view', { room, admin })).roster;
  const recoveryKey = roster.find(p => p.name === 'Первый').key;
  await api('view', { room, admin, recoveryKey }, 409);
  await api('draw', { room, admin, revision: 2 });
  const original = await api('view', { room, guest: secret('1') });
  const other = await api('view', { room, guest: secret('2') });
  await api('view', { room, recoveryKey }, 403);
  await api('view', { room, admin: secret('c'), recoveryKey }, 403);
  await api('view', { room, admin, recoveryKey: secret('c') }, 404);
  const recovered = await api('view', { room, admin, recoveryKey });
  assert.deepEqual(Object.keys(recovered), ['recovery']);
  assert.match(recovered.recovery, /^r1\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
  assert.deepEqual(await api('view', { room, guest: recovered.recovery }), original);
  assert.deepEqual(await api('view', { room, guest: secret('1') }), original);
  assert.deepEqual(await api('view', { room, guest: secret('2') }), other);
  const tampered = recovered.recovery.slice(0, -1) + (recovered.recovery.endsWith('0') ? '1' : '0');
  assert.equal((await api('view', { room, guest: tampered })).me, null);
  const secondRoom = await api('create', { title: 'Другая комната' }, 201);
  assert.equal((await api('view', { room: secondRoom.room, guest: recovered.recovery })).me, null);
});
