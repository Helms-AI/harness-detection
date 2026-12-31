// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { listModels } from '../lib/models/index.mjs';
import { modelTool } from '../lib/models/tool.mjs';
import { executable, invoke, sandbox } from './sandbox.mjs';

const ids = ['copilot'];
const privateLabel = 'sk-private-fixture';
const server = `
const fs = require('node:fs');
const assert = require('node:assert/strict');
const frame = data => {
  const body = JSON.stringify({jsonrpc:'2.0', ...data});
  return 'Content-Length: '+Buffer.byteLength(body)+'\\r\\n\\r\\n'+body;
};
process.stdin.once('data', chunk => {
  const [header, body] = chunk.toString().split('\\r\\n\\r\\n');
  assert.equal(header, 'Content-Length: '+Buffer.byteLength(body));
  const request = JSON.parse(body);
  const { id } = request;
  assert.deepEqual(request, {jsonrpc:'2.0', id, method:'models.list', params:{}});
  assert.equal(typeof id, 'number');
  assert.deepEqual(process.argv.slice(2), ['--headless','--stdio','--no-auto-update','--log-level','none',
    '--disable-client-telemetry','--disable-builtin-mcps']);
  assert(!process.env.SENTINEL);
  assert.notEqual(process.cwd(), process.env.HOME);
  fs.appendFileSync(process.env.HOME+'/calls', (process.env.COPILOT_HOME ?? '-')+'\\n');
`;

/** @param {string} bin @param {string} body */
function copilot(bin, body) {
  executable(path.join(bin, 'copilot'), server + body + '\n});');
}

test('Copilot SPI refresh and cached picker share exact chat selectors, capabilities and effort', async t => {
  const { env, root } = sandbox(t);
  env.SENTINEL = privateLabel;
  env.COPILOT_HOME = path.join(root, 'profile');
  const models = [
    { id: 'GPT-5.4-mini', name: 'Étiquette 🔭', vendor: 'Other', provider: { id: privateLabel },
      policy: { state: 'enabled', terms: privateLabel }, billing: { note: privateLabel },
      capabilities: { supports: { reasoningEffort: true, vision: true, toolCalls: false },
        limits: { max_context_window_tokens: 123456 } },
      supportedReasoningEfforts: ['minimal', 'xhigh', 'minimal', privateLabel], defaultReasoningEffort: 'xhigh' },
    { id: 'auto', capabilities: { supports: { reasoningEffort: false } } },
    { id: 'other[1m]' }, { id: 'other[1m]' },
    { id: 'choice:fast', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'high' },
    { id: 'disabled', policy: { state: 'disabled' } },
  ];
  copilot(env.PATH, `
    const notice = frame({method:'log',params:{message:'${privateLabel}'}});
    const unrelated = frame({id:id+1,result:{models:[{id:'wrong'}]}});
    const reply = Buffer.from(frame({id,result:{models:${JSON.stringify(models)},decisionModels:[{id:'decision'}]}}));
    process.stdout.write(notice+unrelated+'Content-');
    const cut = reply.indexOf('🔭')+1;
    setTimeout(()=>process.stdout.write(reply.subarray(8,cut)),10);
    setTimeout(()=>process.stdout.write(reply.subarray(cut)),20);
    setInterval(()=>{},1000); // A real stdio server outlives its reply.
  `);
  const params = { harnessIds: ids, mode: 'refresh' };
  const wire = invoke(env, ['scripts/spi-provider.mjs'], JSON.stringify({
    spi: '0.2', contract: 'harness-discovery@1', id: 'models', op: 'list-models', params,
  }));
  /** @type {import('../lib/models/contracts.mjs').HarnessModels} */
  const row = JSON.parse(wire).result.harnesses[0];
  assert.equal(row.status, 'reported');
  assert.equal(row.installation, 'cli');
  assert.equal(row.source, 'copilot.models.list');
  assert.equal(row.freshness, 'live');
  assert.deepEqual(row.models.map(m => m.id), ['GPT-5.4-mini', 'auto', 'other[1m]', 'choice:fast']);
  assert.deepEqual(row.models[0]?.capabilities, { kind: 'chat', contextWindow: 123456, vision: true, tools: false });
  assert.deepEqual(row.models[0]?.effort, { status: 'reported', source: 'reasoning-levels',
    values: ['minimal', 'xhigh'], default: 'xhigh' });
  assert.deepEqual(row.models.map(m => m.effort.status), ['reported', 'unsupported', 'unreported', 'reported']);
  assert.equal(row.models[3]?.effort.default, null);
  const { structuredContent: snapshot } = await modelTool({
    view: 'picker', harness_ids: ids, include_effort: true, mode: 'cache-only',
  }, env);
  assert('view' in snapshot && snapshot.view === 'picker');
  const picker = snapshot.harnesses[0];
  assert.equal(picker?.freshness, 'cached');
  assert.deepEqual(picker.providers, [{ id: null, name: 'GitHub Copilot' }]);
  assert.deepEqual(picker.models.map(m => [m.routeId, m.effort]),
    row.models.map(m => ['copilot||' + m.id + '|', m.effort]));
  const cache = path.join(env.HARNESS_DETECTION_HOME, 'models-v1');
  const raw = fs.readFileSync(path.join(cache, fs.readdirSync(cache)[0] ?? ''), 'utf8');
  assert.doesNotMatch(wire + raw + JSON.stringify(snapshot), /private-fixture|Étiquette|billing|profile|decision/);
  const other = await listModels({ harnessIds: ids, mode: 'cache-only' }, { env: { ...env, COPILOT_HOME: root } });
  assert.equal(other.harnesses[0]?.reason, 'cache-miss');
  assert.equal(fs.readFileSync(path.join(root, 'calls'), 'utf8'), env.COPILOT_HOME + '\n');
});

test('Copilot distinguishes missing, signed-out, forbidden and empty results without exposing errors', async t => {
  const { env, root } = sandbox(t);
  const refresh = async () => (await listModels({ harnessIds: ids, mode: 'refresh' }, { env })).harnesses[0];
  assert.equal((await refresh())?.reason, 'no-cli');
  fs.mkdirSync(path.join(root, '.copilot'));
  const configured = await refresh();
  assert.equal(configured?.installation, 'config-only');
  assert.equal(configured?.reason, 'no-cli');
  for (const [response, status, reason] of [
    [{ error: { code: -32603, message: 'Not authenticated. ' + privateLabel } }, 'signed-out', null],
    [{ error: { code: -32603, message: 'No authentication information found.' } }, 'signed-out', null],
    [{ error: { code: -32603, message: '403 Forbidden: not authorized ' + privateLabel } }, 'unavailable', 'failed'],
    [{ result: { models: [] } }, 'unreported', null],
    [{ result: { models: [{ id: privateLabel }] } }, 'unavailable', 'invalid-response'],
    [{ result: { models: [{ name: 'no selector' }] } }, 'unavailable', 'invalid-response'],
    [{ result: { models: 'invalid' } }, 'unavailable', 'invalid-response'],
    [{ result: [] }, 'unavailable', 'invalid-response'],
    [{ result: { models: [] }, method: 'unexpected' }, 'unavailable', 'invalid-response'],
    [{ result: { models: [] }, error: {} }, 'unavailable', 'invalid-response'],
    [{ jsonrpc: '1.0', result: { models: [] } }, 'unavailable', 'invalid-response'],
  ]) {
    copilot(env.PATH, 'process.stdout.write(frame({id,...' + JSON.stringify(response) + '}))');
    const row = await refresh();
    assert.deepEqual([row?.status, row?.reason, row?.models], [status, reason, []]);
    assert.ok(!JSON.stringify(row).includes(privateLabel));
  }
});

test('Copilot rejects incomplete, invalid or unrelated messages from the CLI', async t => {
  const { env } = sandbox(t);
  const nested = '{"jsonrpc":"2.0","id":1,"result":{"models":[],"extra":' + '['.repeat(20000) + ']'.repeat(20000) + '}}';
  for (const output of [
    'Content-Length: 100\r\n\r\n{}', 'Content-Length: 1\r\n\r\n{', 'Content-Length: -1\r\n\r\n{}',
    'Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}', 'X'.repeat(9000),
    'Content-Length: 5000000\r\n\r\n', JSON.stringify({models: [{id: 'wrong'}]}),
    'Content-Length: ' + Buffer.byteLength(nested) + '\r\n\r\n' + nested,
  ]) {
    copilot(env.PATH, 'process.stdout.write(' + JSON.stringify(output) + ',()=>process.exit(0))');
    const row = (await listModels({ harnessIds: ids, mode: 'refresh' }, { env })).harnesses[0];
    assert.equal(row?.status, 'unavailable');
    assert.equal(row?.reason, 'invalid-response');
  }
});
