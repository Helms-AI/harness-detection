// @ts-check
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** @typedef {{ severity: string, file?: string, message: string }} Finding */
/** @typedef {{ name: 'antigravity-validate', ok: boolean, exitCode: number | null, findings: Finding[], error: string | null }} Validation */
/** @typedef {{ repoRoot: string, output: readonly string[], env: NodeJS.ProcessEnv }} ValidationInput */

/** @param {unknown} value @returns {value is Finding} */
function isFinding(value) {
  return typeof value === 'object' && value !== null &&
    'severity' in value && typeof value.severity === 'string' &&
    'message' in value && typeof value.message === 'string' &&
    (!('file' in value) || typeof value.file === 'string');
}

/** @param {unknown} report @returns {Finding[]} */
function readReport(report) {
  if (!report || typeof report !== 'object' ||
      !('manifest' in report) || report.manifest !== '.antigravity-plugin/plugin.json' ||
      !('findings' in report) || !Array.isArray(report.findings) || !report.findings.every(isFinding)) {
    throw new Error('Invalid agy validation report');
  }
  const failures = report.findings.filter(f => f.severity !== 'note');
  if (failures.length) return failures;
  const counts = 'components' in report && report.components;
  if (!counts || typeof counts !== 'object' ||
      !('hooks' in counts) || counts.hooks !== 1 ||
      !('mcpServers' in counts) || counts.mcpServers !== 1 ||
      !('skills' in counts) || counts.skills !== 4) {
    throw new Error('Expected one Antigravity hook, one MCP server and four skills');
  }
  return [];
}

/** @param {ValidationInput} input @returns {Validation} */
export function validateAntigravity({ repoRoot, output, env }) {
  const name = 'antigravity-validate';
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'hd-agy-'));
  let exitCode = null;
  try {
    // Claude validates these two files in the complete vendor package.
    const claudeFiles = new Set(['.mcp.json', 'hooks/hooks.json']);
    for (const rel of output) {
      fs.cpSync(path.join(repoRoot, rel), path.join(stage, rel), {
        recursive: true,
        filter: src => !claudeFiles.has(path.relative(repoRoot, src).split(path.sep).join('/')),
      });
    }
    const result = spawnSync('agy', ['plugin', 'validate', '--strict', '--json', stage], {
      cwd: repoRoot, env, encoding: 'utf8',
    });
    exitCode = result.status;
    if (result.error) throw result.error;
    const findings = readReport(JSON.parse(result.stdout));
    const ok = exitCode === 0 && findings.length === 0;
    const details = findings.map(f => [f.file, f.message].filter(Boolean).join(': ')).join(', ');
    return { name, ok, exitCode, findings, error: ok ? null : details || 'agy validation failed' };
  } catch (error) {
    return { name, ok: false, exitCode, findings: [],
      error: error instanceof Error ? error.message : 'Antigravity validation failed' };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
