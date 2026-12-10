#!/usr/bin/env node
/**
 * Mechanically-bound Lean 4 verification gate:
 * 1. Builds all pure-stdlib Lean 4 libraries (`lake build`)
 * 2. Scans for `sorry`, `admit`, or custom `axiom` declarations
 * 3. Runs kernel `#print axioms` on every public theorem (strictly propext/Quot.sound/Classical.choice only;
 *    explicitly forbids `sorryAx`, `Lean.ofReduceBool`, `Lean.trustCompiler`, and custom axioms)
 * 4. Runs bounded BFS audit (`JobLeaseFormal.runBoundedAudit`) verifying safe=0 and all buggy models > 0
 * 5. Exports or checks deterministic JSON conformance vectors (`--export-vectors` | `--check-vectors`)
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FORMAL_DIR = path.join(REPO_ROOT, 'formal');
const BINDINGS_FILE = path.join(FORMAL_DIR, 'bindings.json');
const ALLOWED_AXIOMS = new Set(['propext', 'Quot.sound', 'Classical.choice']);

export function envWithElan(baseEnv = process.env) {
  const elanHome = baseEnv.ELAN_HOME || path.join(os.homedir(), '.elan');
  const elanBin = path.join(elanHome, 'bin');
  const curPath = baseEnv.PATH ?? '';
  const nextPath = fs.existsSync(elanBin) && !curPath.split(':').includes(elanBin)
    ? `${elanBin}:${curPath}`
    : curPath;
  return { ...baseEnv, PATH: nextPath };
}

export function hasLake(env = envWithElan()) {
  const probe = spawnSync('lake', ['--version'], { env, encoding: 'utf8', timeout: 10_000 });
  return probe.status === 0;
}

function stripLeanCommentsAndStrings(source) {
  let out = '';
  let i = 0;
  let blockDepth = 0;
  let inString = false;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '-') { blockDepth += 1; i += 2; }
      else if (ch === '-' && next === '/') { blockDepth -= 1; i += 2; }
      else { if (ch === '\n') out += '\n'; i += 1; }
      continue;
    }
    if (inString) {
      if (ch === '\\' && i + 1 < source.length) { i += 2; continue; }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += '""'; i += 1; }
    else if (ch === '/' && next === '-') { blockDepth = 1; i += 2; }
    else if (ch === '-' && next === '-') { while (i < source.length && source[i] !== '\n') i += 1; }
    else { out += ch; i += 1; }
  }
  return out;
}

function scanLeanFiles(files) {
  const sorries = [];
  const customAxioms = [];
  const theorems = [];

  for (const rel of files) {
    const full = path.join(REPO_ROOT, rel);
    const cleaned = stripLeanCommentsAndStrings(fs.readFileSync(full, 'utf8'));
    const lines = cleaned.split('\n');
    const nsStack = [];

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      const lineNo = idx + 1;

      const nsOpen = /^\s*namespace\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(line);
      if (nsOpen) nsStack.push(nsOpen[1]);
      const nsEnd = /^\s*end\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(line);
      if (nsEnd && nsStack.length > 0) nsStack.pop();

      if (/\b(?:sorry|admit)\b/.test(line)) {
        sorries.push(`${rel}:${lineNo}`);
      }
      const axMatch = /^\s*(?:private\s+)?axiom\s+([A-Za-z_][A-Za-z0-9_'.]*)/.exec(line);
      if (axMatch) {
        customAxioms.push(`${rel}:${lineNo} (${axMatch[1]})`);
      }
      const thmMatch = /^\s*theorem\s+([A-Za-z_][A-Za-z0-9_'.]*)/.exec(line);
      if (thmMatch) {
        const qualified = nsStack.length > 0 ? `${nsStack.join('.')}.${thmMatch[1]}` : thmMatch[1];
        theorems.push({ name: qualified, file: rel, line: lineNo });
      }
    }
  }
  return { sorries, customAxioms, theorems };
}

function parseAxiomAudit(output) {
  const checked = [];
  const violations = [];
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    const noAxioms = /^'([^']+)' does not depend on any axioms$/.exec(line);
    if (noAxioms) {
      checked.push({ theorem: noAxioms[1], axioms: [] });
      continue;
    }
    const deps = /^'([^']+)' depends on axioms:\s*\[([^\]]*)\]$/.exec(line);
    if (deps) {
      const theorem = deps[1];
      const axioms = deps[2].split(',').map((s) => s.trim()).filter(Boolean);
      checked.push({ theorem, axioms });
      const bad = axioms.filter((a) => !ALLOWED_AXIOMS.has(a));
      if (bad.length > 0) {
        violations.push({ theorem, forbiddenAxioms: bad });
      }
    }
  }
  return { checked, violations };
}

function main() {
  const args = process.argv.slice(2);
  const exportVectors = args.includes('--export-vectors');
  const checkVectors = args.includes('--check-vectors');
  const cleanBuild = args.includes('--clean');
  const env = envWithElan();

  if (!hasLake(env)) {
    console.error('ERROR: Lean 4 / lake not found on PATH (or ~/.elan/bin).');
    console.error('Install Lean 4.36.0 via elan: https://github.com/leanprover/elan');
    process.exit(1);
  }

  const bindings = JSON.parse(fs.readFileSync(BINDINGS_FILE, 'utf8'));
  const lib = bindings.libraries[0];

  if (cleanBuild) {
    spawnSync('lake', ['clean'], { cwd: FORMAL_DIR, env, encoding: 'utf8', timeout: 60_000 });
  }

  // 1. Build
  const buildStart = Date.now();
  const build = spawnSync('lake', ['build'], { cwd: FORMAL_DIR, env, encoding: 'utf8', timeout: 180_000 });
  const buildMs = Date.now() - buildStart;
  if (build.status !== 0) {
    console.error(`Lean build FAILED (${buildMs}ms):`);
    console.error(build.stdout);
    console.error(build.stderr);
    process.exit(1);
  }
  console.log(`[PASS] lake build (${lib.name}) in ${buildMs}ms`);

  // 2. Source scan (0 sorry, 0 custom axiom)
  const { sorries, customAxioms, theorems } = scanLeanFiles(lib.leanSources);
  if (sorries.length > 0 || customAxioms.length > 0) {
    console.error('[FAIL] Source hygiene violations:');
    for (const s of sorries) console.error(`  - sorry/admit at ${s}`);
    for (const a of customAxioms) console.error(`  - custom axiom at ${a}`);
    process.exit(1);
  }
  console.log(`[PASS] Source hygiene: 0 sorry, 0 custom axioms (${theorems.length} public theorems)`);

  // 3. Strict kernel #print axioms audit
  const auditScript = [
    `import ${lib.name}`,
    ...theorems.map((t) => `#print axioms ${t.name}`),
  ].join('\n');
  const auditStart = Date.now();
  const auditRun = spawnSync('lake', ['env', 'lean', '--stdin'], {
    cwd: FORMAL_DIR,
    env,
    input: auditScript,
    encoding: 'utf8',
    timeout: 120_000,
  });
  const auditMs = Date.now() - auditStart;
  const combinedAudit = `${auditRun.stdout ?? ''}\n${auditRun.stderr ?? ''}`;
  const parsedAudit = parseAxiomAudit(combinedAudit);
  if (
    auditRun.status !== 0 ||
    parsedAudit.checked.length !== theorems.length ||
    parsedAudit.violations.length > 0
  ) {
    console.error(`[FAIL] Kernel axiom audit (${parsedAudit.checked.length}/${theorems.length} checked):`);
    for (const v of parsedAudit.violations) {
      console.error(`  - ${v.theorem}: forbidden axioms [${v.forbiddenAxioms.join(', ')}]`);
    }
    if (auditRun.status !== 0) console.error(combinedAudit.trim());
    process.exit(1);
  }
  console.log(`[PASS] Kernel axiom audit: ${parsedAudit.checked.length}/${theorems.length} clean in ${auditMs}ms (allowed: propext, Quot.sound, Classical.choice)`);

  // 4. Bounded BFS audit
  if (lib.boundedAuditExpr) {
    const bfsRun = spawnSync('lake', ['env', 'lean', '--stdin'], {
      cwd: FORMAL_DIR,
      env,
      input: `import ${lib.name}\n#eval ${lib.boundedAuditExpr}\n`,
      encoding: 'utf8',
      timeout: 60_000,
    });
    const bfsOut = `${bfsRun.stdout ?? ''}`.trim();
    const safeMatch = /safe_violations=(\d+)/.exec(bfsOut);
    const bug1Match = /bug1_stale_lease=(\d+)/.exec(bfsOut);
    const bug2Match = /bug2_resurrection=(\d+)/.exec(bfsOut);
    const bug3Match = /bug3_self_approve=(\d+)/.exec(bfsOut);
    const bfsOk =
      bfsRun.status === 0 &&
      safeMatch?.[1] === '0' &&
      Number(bug1Match?.[1] ?? 0) > 0 &&
      Number(bug2Match?.[1] ?? 0) > 0 &&
      Number(bug3Match?.[1] ?? 0) > 0;
    if (!bfsOk) {
      console.error(`[FAIL] Bounded BFS audit unexpected result: ${bfsOut || bfsRun.stderr}`);
      process.exit(1);
    }
    console.log(`[PASS] Bounded BFS audit: ${bfsOut.replace(/^"|"$/g, '')}`);
  }

  // 5. Export or check conformance vectors
  if (exportVectors || checkVectors) {
    const vecRun = spawnSync('lake', ['exe', 'export-vectors'], {
      cwd: FORMAL_DIR,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    if (vecRun.status !== 0) {
      console.error('[FAIL] lake exe export-vectors failed:');
      console.error(vecRun.stderr);
      process.exit(1);
    }
    const generated = vecRun.stdout;
    const targetPath = path.join(REPO_ROOT, lib.vectorsFile);

    if (exportVectors) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, generated, 'utf8');
      console.log(`[PASS] Exported conformance vectors -> ${lib.vectorsFile}`);
    } else if (checkVectors) {
      const checkedIn = fs.existsSync(targetPath) ? fs.readFileSync(targetPath, 'utf8') : null;
      if (checkedIn !== generated) {
        console.error(`[FAIL] Conformance vectors out of sync with Lean model: ${lib.vectorsFile}`);
        console.error('       Run `npm run lean:export-vectors` and commit the updated file.');
        process.exit(1);
      }
      console.log(`[PASS] Conformance vectors fresh: ${lib.vectorsFile} matches Lean output byte-for-byte`);
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
