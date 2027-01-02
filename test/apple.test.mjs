// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { adapters, probe } from '../lib/models/adapters.mjs';
import { appleInventory } from '../lib/models/apple.mjs';
import { listModels } from '../lib/models/index.mjs';
import { sandbox, executable } from './sandbox.mjs';

const languages = { contextual: { id: '5C45D94E-BAB4', ready: true, tokens: 256 }, sentence: true };
/** @param {unknown} value */
const prints = value => 'console.log(' + JSON.stringify(typeof value === 'string' ? value : JSON.stringify(value)) + ')';

/** @param {import('node:test').TestContext} t @param {string} osascript @param {string} [fm] */
function system(t, osascript, fm) {
  const { env, root } = sandbox(t);
  const dir = path.join(root, 'system');
  fs.mkdirSync(dir);
  executable(path.join(dir, 'osascript'), osascript);
  if (fm) executable(path.join(dir, 'fm'), fm);
  return { env, dir };
}

test('Apple reports the search models and the chat model that are ready on this Mac', async t => {
  const { env, dir } = system(t, prints(languages), prints('System model available'));
  const found = await appleInventory(env, dir);
  assert.equal(found.status, 'reported');
  assert.equal(found.scope, 'local');
  assert.deepEqual(found.models.map(m => [m.id, m.provider, m.resolvedId, m.capabilities.kind, m.capabilities.contextWindow]), [
    ['system', 'apple', null, 'chat', null],
    ['nl-contextual-embedding', 'apple', '5C45D94E-BAB4', 'embedding', 256],
    ['nl-sentence-embedding', 'apple', null, 'embedding', null],
  ]);
});

test('Apple leaves out models that are not ready', async t => {
  const missing = { contextual: { id: 'x', ready: false, tokens: 256 }, sentence: false };
  const refused = 'console.error("You have not agreed to the terms"); process.exit(1)';
  const { env, dir } = system(t, prints(missing), refused);
  const found = await appleInventory(env, dir);
  assert.equal(found.status, 'unreported');
  assert.deepEqual(found.models, []);
});

test('One Apple source still counts when the other fails', async t => {
  const chatOnly = system(t, 'process.exit(1)', prints('System model available'));
  assert.deepEqual((await appleInventory(chatOnly.env, chatOnly.dir)).models.map(m => m.id), ['system']);
  const searchOnly = system(t, prints(languages));
  assert.deepEqual((await appleInventory(searchOnly.env, searchOnly.dir)).models.map(m => m.id),
    ['nl-contextual-embedding', 'nl-sentence-embedding']);
  const broken = system(t, prints('not json'));
  assert.equal((await appleInventory(broken.env, broken.dir)).reason, 'invalid-response');
  const failed = system(t, 'process.exit(1)', prints('System model unavailable'));
  assert.equal((await appleInventory(failed.env, failed.dir)).reason, 'failed');
});

test('Apple never runs a program of the same name from PATH', async t => {
  const { env, root } = sandbox(t);
  const mark = path.join(root, 'ran');
  for (const name of ['fm', 'osascript']) executable(path.join(env.PATH, name), 'require("node:fs").writeFileSync(' + JSON.stringify(mark) + ',"")');
  const adapter = adapters.get('apple');
  assert.ok(adapter);
  await probe(adapter, undefined, env);
  await listModels({ harnessIds: ['apple'], mode: 'refresh' }, { env });
  assert.ok(!fs.existsSync(mark));
});

test('Apple is absent on other systems', async t => {
  const { env } = sandbox(t);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  assert.ok(platform);
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  const row = (await listModels({ harnessIds: ['apple'], mode: 'refresh' }, { env })).harnesses[0];
  assert.equal(row?.installation, 'absent');
  assert.equal(row?.kind, 'local');
  assert.deepEqual(row?.models, []);
});
