import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { executable, sandbox } from './sandbox.mjs';

test('Antigravity has a short server key and Codex retains its server identity', () => {
  const config = JSON.parse(fs.readFileSync('mcp_config.json', 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['hd']);
  const { service, operations } = JSON.parse(fs.readFileSync('operations.spec.json', 'utf8'));
  for (const { mcp } of operations) {
    if (mcp) assert.ok(`mcp_${service.name}_hd_${mcp.name}`.length <= 64, mcp.name);
  }
  const result = spawnSync(process.execPath, ['tools/dev.mjs', 'codex', '--dry-run'], { encoding: 'utf8' });
  assert.match(result.stdout, /mcp_servers\.harness-detection\.command/);
});

test('strict Antigravity staging preserves native files and fails closed on validator failures', t => {
  const { env } = sandbox(t);
  executable(path.join(env.PATH, 'agy'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    const dir = args.at(-1);
    const present = file => fs.existsSync(path.join(dir, file));
    if (!args.includes('--strict') || !args.includes('--json') ||
        !['.antigravity-plugin/plugin.json','hooks.json','mcp_config.json','skills','scripts','lib'].every(present) ||
        ['.mcp.json','hooks/hooks.json','AGENTS.md'].some(present)) process.exit(3);
    console.log(process.env.REPORT);
    process.exitCode = Number(process.env.EXIT);
  `);
  const report = (findings = []) => JSON.stringify({ manifest: '.antigravity-plugin/plugin.json',
    components: { hooks: 1, mcpServers: 1, skills: 4 }, findings });
  for (const [output, exit, expected] of [
    [report([{ severity: 'note', message: 'optional logo' }]), 0, true],
    [report(), 1, false], ['invalid', 0, false], ['{}', 0, false],
    [report([{ severity: 'warning', file: 'hooks/hooks.json', message: 'unexpected' }]), 0, false],
    [report([{ severity: 'error', file: 'hooks.json', message: 'invalid' }]), 0, false],
    [report().replace('"hooks":1', '"hooks":0'), 0, false],
  ]) {
    const result = spawnSync(process.execPath, ['tools/dev.mjs', 'check', '--skip-test', '--json'], {
      encoding: 'utf8', env: { ...env, PATH: [env.PATH, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
        REPORT: output, EXIT: String(exit) },
    });
    const check = JSON.parse(result.stdout).checks.find(c => c.name === 'antigravity-validate');
    assert.equal(check.skipped, undefined);
    assert.equal(check.ok, expected, output);
    assert.equal(result.status, expected ? 0 : 1);
  }
});
