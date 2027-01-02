// @ts-check
/** @import { Inventory, Outcome } from './contracts.mjs' */
import os from 'node:os';
import path from 'node:path';
import { object } from './capabilities.mjs';
import { json, normalize } from './normalize.mjs';
import { execute } from './transport.mjs';

// Reads what is installed. It downloads nothing and sends no text to a model.
const script = `
ObjC.import('NaturalLanguage');
const contextual = $.NLContextualEmbedding.contextualEmbeddingWithLanguage('en');
const sentence = $.NLEmbedding.sentenceEmbeddingForLanguage('en');
JSON.stringify({
  contextual: contextual.isNil() ? null : {
    id: ObjC.unwrap(contextual.modelIdentifier), ready: Boolean(contextual.hasAvailableAssets),
    tokens: Number(contextual.maximumSequenceLength),
  },
  sentence: !sentence.isNil(),
})`;

/** @typedef {{ id: string, type: 'chat' | 'embedding', resolved?: unknown, contextWindow?: unknown }} AppleRow */

/** @param {string} text @returns {AppleRow[]} */
function searchModels(text) {
  const found = json(text);
  if (!object(found)) throw new Error('Invalid reply');
  const { contextual, sentence } = found;
  /** @type {AppleRow[]} */
  const rows = [];
  if (object(contextual) && contextual.ready === true) {
    rows.push({ id: 'nl-contextual-embedding', type: 'embedding', resolved: contextual.id, contextWindow: contextual.tokens });
  }
  if (sentence === true) rows.push({ id: 'nl-sentence-embedding', type: 'embedding' });
  return rows;
}

/** Ask the two system programs by full path. Other programs are also named `fm`.
 * @param {NodeJS.ProcessEnv} env @param {string} [dir] @returns {Promise<Inventory>} */
export async function appleInventory(env, dir = '/usr/bin') {
  /** @param {string} name @param {readonly string[]} args @returns {Promise<Outcome<string>>} */
  const run = (name, args) => execute({
    command: path.join(dir, name), args, input: '', cwd: os.tmpdir(), env, timeoutMs: 5000,
  });
  const [search, chat] = await Promise.all([
    run('osascript', ['-l', 'JavaScript', '-e', script]), run('fm', ['available', '--model', 'system']),
  ]);
  /** @type {AppleRow[]} */
  const rows = chat.ok && chat.value === 'System model available' ? [{ id: 'system', type: 'chat' }] : [];
  try {
    if (search.ok) rows.push(...searchModels(search.value));
    else if (!rows.length) return normalize('apple.models', search);
  } catch {
    if (!rows.length) return normalize('apple.models', { ok: false, reason: 'invalid-response' });
  }
  return normalize('apple.models', { ok: true, value: JSON.stringify(rows) });
}
