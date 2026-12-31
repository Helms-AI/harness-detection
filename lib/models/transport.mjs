// @ts-check
/** @import { Outcome, ProcessRequest } from './contracts.mjs' */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { json, object } from './normalize.mjs';

const limit = 4 * 1024 * 1024;
const signedOut = /\b(?:not (?:logged|signed) in|not authenticated|unauthenticated|login required|authentication required|no authentication information found|please (?:log|sign) in)\b/i;

/** @type {Outcome<string>} */
const invalid = { ok: false, reason: 'invalid-response' };

// The SDK server uses byte-counted JSON-RPC and may stay open after replying.
// Read one correlated response, ignoring notifications and unrelated responses.
/** @typedef {{ input: string, read: (chunk: Buffer) => Outcome<string> | null }} RpcExchange */
/** @param {NonNullable<ProcessRequest['rpc']>} method @returns {RpcExchange} */
function exchange(method) {
  const id = 1;
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params: {} });
  let pending = Buffer.alloc(0);
  return {
    input: 'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body,
    read(chunk) {
      pending = Buffer.concat([pending, chunk]);
      for (;;) {
        const end = pending.indexOf('\r\n\r\n');
        if (end < 0) return pending.length > 8192 ? invalid : null;
        const header = pending.toString('latin1', 0, end);
        const lengths = header.split('\r\n').filter(line => /^Content-Length:/i.test(line));
        const length = Number(/^Content-Length:\s*(\d+)$/i.exec(lengths[0] ?? '')?.[1]);
        if (end > 8192 || lengths.length !== 1 || !length || length > limit) return invalid;
        const start = end + 4;
        if (pending.length < start + length) return null;
        const message = json(pending.toString('utf8', start, start + length));
        pending = pending.subarray(start + length);
        if (!object(message) || message.jsonrpc !== '2.0') return invalid;
        if (message.id !== id) continue;
        if ('method' in message) return invalid;
        if ('error' in message) {
          const error = message.error;
          if ('result' in message || !object(error) || typeof error.message !== 'string') return invalid;
          return { ok: false, reason: signedOut.test(error.message) ? 'signed-out' : 'failed' };
        }
        return object(message.result) ? { ok: true, value: JSON.stringify(message.result) } : invalid;
      }
    },
  };
}

/** @param {ProcessRequest} request @returns {Promise<Outcome<string>>} */
export function execute({ command, args, input, rpc, env, cwd, timeoutMs }) {
  return new Promise(resolve => {
    const group = process.platform !== 'win32';
    const child = spawn(command, args, {
      cwd, env, shell: false, windowsHide: true, detached: group, stdio: 'pipe',
    });
    let done = false;
    let size = 0;
    let diagnostic = '';
    const request = rpc && exchange(rpc);
    /** @type {Buffer[]} */
    const chunks = [];
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);

    /** @param {Outcome<string>} result */
    function finish(result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.pid && (child.exitCode === null || (!result.ok && result.reason === 'timeout'))) {
        try {
          if (group) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { /* already exited */ }
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(result);
    }
    /** @param {Buffer} chunk */
    function withinBudget(chunk) {
      size += chunk.length;
      if (size > limit) finish({ ok: false, reason: 'output-limit' });
      return !done;
    }
    child.stdout.on('data', chunk => {
      if (!withinBudget(chunk)) return;
      if (request) {
        try {
          const reply = request.read(chunk);
          if (reply) finish(reply);
        } catch { finish(invalid); }
      } else chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (withinBudget(chunk) && diagnostic.length < 4096) diagnostic += chunk.toString('utf8', 0, 4096);
    });
    child.once('error', () => finish({ ok: false, reason: 'failed' }));
    child.once('close', code => {
      if (done) return;
      const value = Buffer.concat(chunks).toString('utf8').trim();
      if ((code !== 0 || !value || !/^[{[]/.test(value)) && signedOut.test(diagnostic + '\n' + value.slice(0, 4096))) {
        finish({ ok: false, reason: 'signed-out' });
      } else if (code !== 0) finish({ ok: false, reason: 'failed' });
      else if (request) finish(invalid);
      else finish({ ok: true, value });
    });
    child.stdin.on('error', () => { /* the process may exit before reading stdin */ });
    if (request) child.stdin.write(request.input);
    else child.stdin.end(input);
  });
}

// Only read metadata from a running loopback server. Never follow redirects or launch the CLI.
/** @param {number} timeoutMs @param {string} [model] @returns {Promise<Outcome<string>>} */
export function ollamaMetadata(timeoutMs, model) {
  return new Promise(resolve => {
    const endpoint = model ? 'show' : 'tags';
    const request = http.request('http://127.0.0.1:11434/api/' + endpoint, {
      agent: false, method: model ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
    }, response => {
      if (response.statusCode !== 200) return finish({ ok: false, reason: 'offline' });
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      response.on('error', offline);
      response.on('data', chunk => {
        size += chunk.length;
        if (size > limit) finish({ ok: false, reason: 'output-limit' });
        else chunks.push(chunk);
      });
      response.on('end', () => finish({ ok: true, value: Buffer.concat(chunks).toString('utf8') }));
    });
    const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), timeoutMs);
    function offline() { finish({ ok: false, reason: 'offline' }); }
    /** @param {Outcome<string>} result */
    function finish(result) {
      clearTimeout(timer);
      request.destroy();
      resolve(result);
    }
    request.once('error', offline);
    request.end(model ? JSON.stringify({ model }) : undefined);
  });
}
