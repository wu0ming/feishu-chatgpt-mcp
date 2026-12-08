import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const sharedProtocol = '../backend/protocol.mjs';
const protocol = existsSync(new URL(sharedProtocol, import.meta.url)) ? sharedProtocol : 'protocol.mjs';
const assets = Object.fromEntries(['dashboard.html', 'dashboard.css', 'dashboard.js'].map((name) => [name, read(name)]));
mkdirSync(new URL('dist/server/', import.meta.url), { recursive: true });
writeFileSync(new URL('dist/server/index.js', import.meta.url), [
  `const dashboardAssets = ${JSON.stringify(assets)};`,
  read(protocol), read('dashboard-api.mjs'), read('worker.js'),
].join('\n'));
