import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { loadOperations, loadScopePolicy, planUserBatches } from '../backend/policy.mjs';

const file = (name) => fileURLToPath(new URL(name, import.meta.url));
const policy = loadScopePolicy(file('../backend/scope-allowlist.json'));
const operations = loadOperations(file('../backend/catalog/'), policy);
await build({
  entryPoints: [file('./worker.mjs')], outfile: file('../dist/server/index.js'),
  bundle: true, format: 'esm', platform: 'browser', target: 'es2022', logLevel: 'info',
  loader: { '.html': 'text', '.css': 'text', '.txt': 'text', '.js': 'text' },
  define: { __FEISHU_CATALOG__: JSON.stringify({
    policy, operations: [...operations], batches: planUserBatches(policy, operations),
  }) },
});
