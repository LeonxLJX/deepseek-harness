#!/usr/bin/env node
/**
 * Attribute plugin lifecycle failures in the harness.
 *
 * Root cause: "Everything is a Plugin" means a single agent run can fail in
 * several distinct phases - discovery, dependency resolution, activation,
 * tool registration, execution, shutdown - and each phase surfaces a different
 * kind of error. Treating all of them as one opaque failure makes the agent
 * retry a bad plugin config, or give up on a transient transport error. With
 * no shared phase classifier, every caller re-implements the guess.
 *
 * Dependency-free and side-effect free, following the existing
 * scripts/attribute-chunk-bytes.mjs convention.
 *
 *   node scripts/classify-plugin-failure.mjs --check
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(fileURLToPath(new URL('.', import.meta.url)), '..');

export const PHASES = Object.freeze([
  'discovery', 'dependency', 'activation', 'registration', 'execution', 'shutdown',
]);

/** Ordered: specific signatures first, generic network/timeout last. */
const RULES = Object.freeze([
  { phase: 'discovery', kind: 'config', pattern: /plugin not found|unknown plugin|manifest missing|ENOENT/i,
    reason: 'plugin or its manifest is absent', hint: 'Fix the plugin id / path; retrying cannot create it.' },
  { phase: 'dependency', kind: 'config', pattern: /peer dependency|version conflict|cannot resolve|MODULE_NOT_FOUND|unsupported api version/i,
    reason: 'dependency or version constraint unsatisfied', hint: 'Align versions or install the missing dependency.' },
  { phase: 'activation', kind: 'config', pattern: /duplicate (tool|plugin|name)|already registered|invalid (config|options|schema)|validation fail/i,
    reason: 'plugin config invalid or collides with another plugin', hint: 'Resolve the collision; this is deterministic, do not retry.' },
  { phase: 'activation', kind: 'transient', pattern: /EACCES|permission denied|resource busy|EBUSY/i,
    reason: 'local resource temporarily unavailable', hint: 'A short bounded backoff may help.' },
  { phase: 'registration', kind: 'config', pattern: /tool name|invalid tool|annotation|schema conflict/i,
    reason: 'tool registration rejected', hint: 'Fix the tool name/annotations in the plugin manifest.' },
  { phase: 'execution', kind: 'transient', pattern: /timeout|timed out|ECONNRESET|socket hang up|5\d{2}|unavailable|rate.?limit/i,
    reason: 'plugin execution hit a transient upstream failure', hint: 'Bounded jittered retry is appropriate.' },
  { phase: 'execution', kind: 'permanent', pattern: /unauthori[sz]ed|401|403|quota|invalid argument|400|422/i,
    reason: 'plugin execution rejected the request', hint: 'Fix credentials or arguments; retry reproduces the failure.' },
]);

export function attributePluginFailure(error, phase = 'execution') {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const inPhase = RULES.filter((r) => r.phase === phase);
  const rule = [...inPhase, ...RULES].find((r) => r.pattern.test(msg));
  if (!rule) {
    return { phase, kind: 'unknown', retryable: false, reason: 'unrecognised signature',
      hint: 'Log the raw error and add a rule once the signature is known.', message: msg };
  }
  return { phase: rule.phase, kind: rule.kind, retryable: rule.kind === 'transient',
    reason: rule.reason, hint: rule.hint, message: msg };
}

export function formatAttribution(a) {
  return `[${a.phase}/${a.kind}] retryable=${a.retryable} :: ${a.reason}\n  hint: ${a.hint}`;
}

/** Self-check: every rule must have a valid phase, a reason and a hint. */
export function check() {
  const errors = [];
  for (const r of RULES) {
    if (!PHASES.includes(r.phase)) errors.push(`unknown phase ${r.phase}`);
    if (!r.reason || !r.hint) errors.push(`incomplete rule for ${r.phase}`);
  }
  // A phase with no config rule would silently misclassify deterministic errors.
  for (const p of ['discovery', 'dependency', 'activation', 'registration']) {
    if (!RULES.some((r) => r.phase === p && r.kind === 'config')) errors.push(`phase ${p} has no config rule`);
  }
  let manifestOk = true;
  try {
    const pkg = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
    manifestOk = Boolean(pkg.name);
  } catch { errors.push('package.json unreadable from repo root'); manifestOk = false; }
  return { errors, rules: RULES.length, phases: PHASES.length, manifestOk };
}

if (process.argv[1]?.endsWith('classify-plugin-failure.mjs')) {
  const r = check();
  console.log(`Plugin failure policy: ${r.rules} rules across ${r.phases} lifecycle phases`);
  if (r.errors.length) { for (const e of r.errors) console.error(`  - ${e}`); }
  else console.log('OK: rules complete, every config phase covered.');
  if (!process.argv.includes('--check')) {
    for (const [phase, msg] of [
      ['discovery', 'plugin not found: @dsh/plugin-ghost'],
      ['dependency', 'MODULE_NOT_FOUND: cannot resolve @dsh/core'],
      ['activation', 'duplicate tool name "read_file" already registered'],
      ['execution', '504 Gateway Timeout from tool provider'],
      ['execution', '401 Unauthorized: invalid api key'],
    ]) console.log(`\n${msg}\n  ${formatAttribution(attributePluginFailure(msg, phase))}`);
  }
  process.exitCode = r.errors.length ? 1 : 0;
}
