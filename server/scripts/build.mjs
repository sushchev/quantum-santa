import { mkdir, readFile, writeFile } from 'node:fs/promises';

const read = file => readFile(new URL('../' + file, import.meta.url), 'utf8');
const [quantum, api, worker, html, css, js] = await Promise.all(
  ['lib/quantum.mjs', 'lib/santa-api.mjs', 'worker/index.js', 'web/index.html',
    'web/santa.css', 'web/santa.js'].map(read),
);
const pages = {
  '/': { type: 'text/html; charset=utf-8', body: html },
  '/santa.css': { type: 'text/css; charset=utf-8', body: css },
  '/santa.js': { type: 'application/javascript; charset=utf-8', body: js },
};
const dist = new URL('../dist/server/', import.meta.url);
await mkdir(dist, { recursive: true });
await writeFile(new URL('index.js', dist),
  quantum + '\n' + api.replace(/^import[^\n]+\n/, '') +
  '\nconst pages = ' + JSON.stringify(pages, null, 2) + ';\n' + worker);
