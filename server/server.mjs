import { createServer } from 'node:http';
import worker from './dist/server/index.js';
import { openDatabase, sqliteBinding } from './lib/sqlite.mjs';

const port = Number(process.env.PORT ?? '3000');
const host = process.env.HOST ?? '127.0.0.1';
const limit = 4096;
const allowedMethods = ['GET', 'HEAD', 'POST'];

process.umask(0o077);
const database = openDatabase(process.env.SANTA_DB ?? 'data/santa.sqlite');
const env = { DB: sqliteBinding(database), SANTA_SETUP_KEY: process.env.SANTA_SETUP_KEY };

async function dispatch(incoming) {
  const { method, headers } = incoming;
  if (!allowedMethods.includes(method)) return new Response(null, { status: 405 });

  let body;
  if (method === 'POST') {
    if (Number(headers['content-length']) > limit) {
      incoming.resume();
      return new Response(null, { status: 413 });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > limit) {
        incoming.resume();
        return new Response(null, { status: 413 });
      }
      chunks.push(chunk);
    }
    body = Buffer.concat(chunks);
  }

  return worker.fetch(new Request('http://localhost' + incoming.url, { method, headers, body }), env);
}

const server = createServer({ requestTimeout: 15000 }, async (incoming, outgoing) => {
  try {
    const response = await dispatch(incoming);
    const body = response.body ? Buffer.from(await response.arrayBuffer()) : undefined;
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(body);
  } catch (error) {
    console.error('HTTP request failed:', error.message);
    outgoing.writeHead(500, { 'Cache-Control': 'no-store' });
    outgoing.end();
  }
});

server.listen(port, host, () => console.log('Quantum Santa listening at http://' + host + ':' + server.address().port));
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => server.close(() => database.close()));
}
