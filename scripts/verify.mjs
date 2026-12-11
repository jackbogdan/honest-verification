#!/usr/bin/env node
/**
 * Targeted changed-file verification router (`verify`).
 *
 * Reads `formal/bindings.json` so edits to formally-bound TypeScript files
 * automatically trigger zero-mock Lean conformance replay locally (no Lean install needed),
 * Tier 1.5 deterministic simulation, Tier 1 real E2E, and the Lean proof gate when available.
 *
 * Fails closed: executable changes that match zero checks fail instead of passing 0/0.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { envWithElan, hasLake } from './lean-check.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BINDINGS_FILE = path.join(REPO_ROOT, 'formal', 'bindings.json');

const PROSE_ONLY_RE = /^(?:README\.md|LICENSE|\.gitignore|docs\/.*\.md)$/;
const EXECUTABLE_RE = /\.(?:[cm]?[jt]sx?|lean|ya?ml)$|^package\.json$|^formal\/bindings\.json$/;

function listTestFiles(relDir, pattern = /\.test\.ts$/) {
  const fullDir = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    const rel = path.posix.join(relDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTestFiles(rel, pattern));
    } else if (entry.isFile() && pattern.test(entry.name)) {
      results.push(rel);
    }
  }
  return results.sort();
}

function detectChangedFiles(baseRef) {
  try {
    const working = execFileSync('git', ['diff', '--name-only', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' });
    const untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd: REPO_ROOT, encoding: 'utf8' });
    let committed = '';
    if (baseRef) {
      committed = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], { cwd: REPO_ROOT, encoding: 'utf8' });
    }
    return [...new Set(`${working}\n${untracked}\n${committed}`.split('\n').map((s) => s.trim()).filter(Boolean))].sort();
  } catch {
    return [];
  }
}

export function planVerification(changedFiles, { all = false, leanAvailable = false } = {}) {
  const bindings = JSON.parse(fs.readFileSync(BINDINGS_FILE, 'utf8'));
  const boundSources = new Set(bindings.libraries.flatMap((lib) => lib.boundSources));

  if (all) {
    const gates = ['census', 'unit', 'conformance', 'sim', 'e2e'];
    if (leanAvailable) gates.push('lean');
    return { gates, advisories: leanAvailable ? [] : ['Lean not installed locally; CI formal-verify will run Lean proofs.'], unmappedExecutable: [] };
  }

  const gates = new Set();
  const advisories = [];
  const unmappedExecutable = [];

  for (const file of changedFiles) {
    if (PROSE_ONLY_RE.test(file) || file.startsWith('examples/')) {
      continue;
    }
    let matched = false;

    if (boundSources.has(file)) {
      gates.add('conformance');
      gates.add('sim');
      gates.add('e2e');
      if (leanAvailable) gates.add('lean');
      else advisories.push(`${file} is bound in formal/bindings.json -> conformance replay runs locally; CI formal-verify verifies Lean proofs.`);
      matched = true;
    }

    if (file.startsWith('formal/')) {
      gates.add('conformance');
      if (leanAvailable) gates.add('lean');
      else advisories.push(`${file} changed -> CI formal-verify required (Lean not found locally).`);
      matched = true;
    }

    if (file === 'src/lease-token.ts' || file.startsWith('tests/unit/')) {
      gates.add('census');
      gates.add('unit');
      gates.add('e2e');
      if (file === 'src/lease-token.ts') gates.add('sim');
      matched = true;
    }

    if (file === 'src/server.ts') {
      gates.add('sim');
      gates.add('e2e');
      matched = true;
    }

    if (file.startsWith('tests/e2e/')) {
      gates.add('e2e');
      matched = true;
    }

    if (file.startsWith('tests/sim/')) {
      gates.add('census');
      gates.add('sim');
      if (file.startsWith('tests/sim/lib/')) {
        gates.add('unit');
      }
      matched = true;
    }

    if (file.startsWith('tests/conformance/')) {
      gates.add('conformance');
      matched = true;
    }

    if (file.startsWith('scripts/') || file === 'package.json' || file.startsWith('.github/workflows/')) {
      gates.add('census');
      gates.add('unit');
      gates.add('conformance');
      gates.add('sim');
      gates.add('e2e');
      matched = true;
    }

    if (!matched && EXECUTABLE_RE.test(file)) {
      unmappedExecutable.push(file);
    }
  }

  const order = ['census', 'unit', 'conformance', 'sim', 'e2e', 'lean'];
  return {
    gates: order.filter((g) => gates.has(g)),
    advisories: [...new Set(advisories)],
    unmappedExecutable,
  };
}

function getGateCommands() {
  return {
    census: ['node', ['scripts/test-census.mjs']],
    unit: ['node', ['--test', ...listTestFiles('tests/unit')]],
    conformance: ['node', ['--test', ...listTestFiles('tests/conformance')]],
    sim: ['node', ['--test', ...listTestFiles('tests/sim', /\.sim\.test\.ts$/)]],
    e2e: ['node', ['--test', ...listTestFiles('tests/e2e')]],
    lean: ['node', ['scripts/lean-check.mjs', '--check-vectors']],
  };
}

function main() {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const planOnly = args.includes('--plan');
  const baseIdx = args.indexOf('--base');
  const baseRef = baseIdx >= 0 ? args[baseIdx + 1] : null;
  const filesIdx = args.indexOf('--files');
  const explicitFiles = [];
  if (filesIdx >= 0) {
    for (let i = filesIdx + 1; i < args.length && !args[i].startsWith('--'); i += 1) {
      explicitFiles.push(args[i]);
    }
  }

  const changed = all ? [] : (explicitFiles.length > 0 ? explicitFiles : detectChangedFiles(baseRef));
  const leanAvailable = hasLake(envWithElan());
  const plan = planVerification(changed, { all, leanAvailable });

  if (plan.unmappedExecutable.length > 0) {
    console.error('[FAIL CLOSED] Executable files matched zero verification gates:');
    for (const f of plan.unmappedExecutable) console.error(`  - ${f}`);
    process.exit(1);
  }

  if (!all && changed.length === 0) {
    console.log('verify: no changed files detected (use --all to run every gate).');
    process.exit(0);
  }

  console.log(`verify plan: ${all ? 'ALL' : `${changed.length} changed file(s)`} -> gates=[${plan.gates.join(', ') || 'none (docs-only)'}]`);
  for (const adv of plan.advisories) {
    console.log(`  advisory: ${adv}`);
  }

  if (planOnly || plan.gates.length === 0) {
    process.exit(0);
  }

  const gateCommands = getGateCommands();
  let passed = 0;
  for (const gate of plan.gates) {
    const [cmd, cmdArgs] = gateCommands[gate];
    console.log(`\n--- gate: ${gate} ---`);
    const res = spawnSync(cmd, cmdArgs, { cwd: REPO_ROOT, env: envWithElan(), stdio: 'inherit' });
    if (res.status !== 0) {
      console.error(`\nverify: FAIL at gate '${gate}' (${passed}/${plan.gates.length} passed)`);
      process.exit(res.status ?? 1);
    }
    passed += 1;
  }

  console.log(`\nverify: PASS ${passed}/${plan.gates.length}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
