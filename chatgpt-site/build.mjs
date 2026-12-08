import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const sharedProtocol = '../backend/protocol.mjs';
const protocol = existsSync(new URL(sharedProtocol, import.meta.url)) ? sharedProtocol : 'protocol.mjs';
mkdirSync(new URL('dist/server/', import.meta.url), { recursive: true });
writeFileSync(new URL('dist/server/index.js', import.meta.url), read(protocol) + '\n' + read('worker.js'));
