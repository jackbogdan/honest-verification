#!/usr/bin/env node
/**
 * Content-based test census for Tier 3 pure unit tests and Tier 1.5 simulation tests.
 *
 * Tests are judged strictly by what they DO (imports, transitive effects, mocks,
 * test doubles, real simulation harness usage), never by filename exemptions
 * (.protocol.test.ts, .contract.test.ts, .sim.test.ts, etc.).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_UNIT_MODULE_MOCKS = 1;
const MAX_UNIT_TEST_DOUBLES = 11;
const MAX_SIM_MODULE_MOCKS = 0;
const MAX_SIM_TEST_DOUBLES = 0;

const IMPURE_MODULE_RULES = [
  ['touches filesystem', /^(?:node:)?fs(?:\/promises)?$|^(?:fs-extra|glob|fast-glob|tmp)$/],
  ['spawns processes', /^(?:node:)?(?:child_process|worker_threads|cluster)$|^(?:execa|cross-spawn)$/],
  ['uses network or sockets', /^(?:node:)?(?:http|https|http2|net|tls|dgram|dns)$|^(?:ws|undici|axios|got)$/],
  ['reads host machine', /^(?:node:)?(?:os|inspector|v8|readline)$/],
  ['opens database', /^(?:node:sqlite|better-sqlite3|bun:sqlite|pg|mysql2)$/],
  ['renders UI or drives browser', /^(?:playwright|@playwright\/.*|puppeteer|jsdom|happy-dom|@testing-library\/.*|svelte)$/],
];

const DIRECT_EFFECT_PATTERNS = [
  ['writes files or temp directories', /\b(?:mkdtemp|tmpdir|writeFile|appendFile|mkdir|unlink|rm|rename|copyFile)(?:Sync)?\s*\(/],
  ['opens servers or sockets', /\bcreateServer\s*\(|\.listen\s*\(|new\s+WebSocket\s*\(/],
  ['calls global fetch or network APIs', /\bfetch\s*\(|\bXMLHttpRequest\b|\bEventSource\b/],
  ['spawns child processes', /(?<![.\w$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/],
  ['reads or mutates process environment', /\bprocess\.(?:env|exit|chdir|cwd)\b/],
  ['touches browser globals', /\b(?:window|document|localStorage|sessionStorage|navigator)\./],
];

const MODULE_MOCK_RE = /\b(?:vi|jest)\.(?:mock|doMock)\s*\(|\bmock\.module\s*\(/g;
const TEST_DOUBLE_RE = /\b(?:vi|jest)\.(?:fn|spyOn|stubGlobal|stubEnv)\s*\(|\bmock\.(?:fn|method)\s*\(|\bsinon\.(?:stub|spy|mock)\s*\(/g;
const IMPORT_RE = /\bimport\s+(?!type\b)(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
const GAMING_SUFFIX_RE = /\.(?:protocol|contract|faults?|unit-pure)\.test\.[cm]?[jt]sx?$/;
const SIM_FILE_RE = /\.sim\.test\.[cm]?[jt]sx?$/;

const SIM_HARNESS_RUN_RE = /\b(?:runSim|defineSim)\s*\(/;
const SIM_PLANTED_BUG_RE = /\bverifyCatchesBug\s*\(/;

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function walkTests(dir, pattern = /\.test\.[cm]?[jt]sx?$/) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkTests(full, pattern));
    } else if (entry.isFile() && pattern.test(entry.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

function extractImportSpecifiers(cleanSource) {
  const specs = [];
  for (const match of cleanSource.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2];
    if (spec) specs.push(spec);
  }
  return specs;
}

function resolveLocalImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.js`,
    `${base}.mjs`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function inspectTransitiveEffects(filePath, visited = new Set(), depth = 0) {
  const canonical = path.resolve(filePath);
  if (visited.has(canonical)) return [];
  visited.add(canonical);

  const raw = fs.readFileSync(canonical, 'utf8');
  const clean = stripComments(raw);
  const rel = path.relative(REPO_ROOT, canonical);
  const findings = [];

  for (const [label, pattern] of DIRECT_EFFECT_PATTERNS) {
    if (pattern.test(clean)) {
      findings.push(depth === 0 ? label : `${label} (transitively via ${rel})`);
    }
  }

  for (const spec of extractImportSpecifiers(clean)) {
    const impureMatch = IMPURE_MODULE_RULES.find(([, re]) => re.test(spec));
    if (impureMatch) {
      findings.push(
        depth === 0
          ? `${impureMatch[0]} (imports '${spec}')`
          : `${impureMatch[0]} (imports '${spec}' via ${rel})`,
      );
      continue;
    }
    const localTarget = resolveLocalImport(canonical, spec);
    if (localTarget) {
      findings.push(...inspectTransitiveEffects(localTarget, visited, depth + 1));
    }
  }

  return findings;
}

function inspectTransitiveMocks(filePath, visited = new Set(), depth = 0) {
  const canonical = path.resolve(filePath);
  if (visited.has(canonical)) return { moduleMocks: 0, testDoubles: 0, findings: [] };
  visited.add(canonical);

  const raw = fs.readFileSync(canonical, 'utf8');
  const clean = stripComments(raw);
  const rel = path.relative(REPO_ROOT, canonical);
  let moduleMocks = (clean.match(MODULE_MOCK_RE) ?? []).length;
  let testDoubles = (clean.match(TEST_DOUBLE_RE) ?? []).length;
  const findings = [];

  if (depth > 0 && moduleMocks > 0) {
    findings.push(`mocks ${moduleMocks} module(s) transitively via ${rel}`);
  }
  if (depth > 0 && testDoubles > 0) {
    findings.push(`creates ${testDoubles} test double(s) transitively via ${rel}`);
  }

  for (const spec of extractImportSpecifiers(clean)) {
    const localTarget = resolveLocalImport(canonical, spec);
    if (localTarget) {
      const child = inspectTransitiveMocks(localTarget, visited, depth + 1);
      moduleMocks += child.moduleMocks;
      testDoubles += child.testDoubles;
      findings.push(...child.findings);
    }
  }

  return { moduleMocks, testDoubles, findings };
}

export function isSimulationTestPath(filePath) {
  const rel = path.relative(REPO_ROOT, path.resolve(filePath)).replaceAll(path.sep, '/');
  return SIM_FILE_RE.test(rel) || rel.startsWith('tests/sim/');
}

/**
 * Classifies a Tier 1.5 deterministic simulation test (`tests/sim/*.sim.test.ts`).
 *
 * Real I/O (HTTP servers, temp-dir persistence, crash/restart) is EXPECTED here,
 * so unlike Tier 3 unit tests, I/O imports are permitted. Instead, the census
 * enforces strict Anti-Mock Simulation Rules:
 *   1. Zero module mocks (`moduleMocks === 0`, direct or transitive).
 *   2. Zero mock/spy test doubles (`testDoubles === 0`, direct or transitive).
 *   3. Must drive the real simulation harness (`defineSim`/`runSim`) and validate
 *      at least one planted bug (`verifyCatchesBug`) so mocked unit tests cannot
 *      hide under `tests/sim/`.
 */
export function classifySimulationTest(filePath) {
  const canonical = path.resolve(filePath);
  const rel = path.relative(REPO_ROOT, canonical);
  const raw = fs.readFileSync(canonical, 'utf8');
  const clean = stripComments(raw);
  const violations = [];

  const mockScan = inspectTransitiveMocks(canonical);
  if (mockScan.moduleMocks > MAX_SIM_MODULE_MOCKS) {
    violations.push(`mocks ${mockScan.moduleMocks} module(s) (simulation max allowed: ${MAX_SIM_MODULE_MOCKS})`);
  }
  if (mockScan.testDoubles > MAX_SIM_TEST_DOUBLES) {
    violations.push(`creates ${mockScan.testDoubles} test double(s) (simulation max allowed: ${MAX_SIM_TEST_DOUBLES})`);
  }
  violations.push(...mockScan.findings);

  if (!SIM_HARNESS_RUN_RE.test(clean)) {
    violations.push('does not drive the simulation harness (missing defineSim/runSim call)');
  }
  if (!SIM_PLANTED_BUG_RE.test(clean)) {
    violations.push('missing mandatory planted-bug check (expected verifyCatchesBug call)');
  }

  return {
    file: rel,
    tier: 'sim',
    verdict: violations.length === 0 ? 'keep' : 'reject',
    moduleMocks: mockScan.moduleMocks,
    testDoubles: mockScan.testDoubles,
    violations,
    notes: [],
  };
}

export function auditUnitTestFile(filePath) {
  const canonical = path.resolve(filePath);
  const rel = path.relative(REPO_ROOT, canonical);
  const raw = fs.readFileSync(canonical, 'utf8');
  const clean = stripComments(raw);
  const violations = [];

  const moduleMocks = (clean.match(MODULE_MOCK_RE) ?? []).length;
  if (moduleMocks > MAX_UNIT_MODULE_MOCKS) {
    violations.push(`mocks ${moduleMocks} modules (max allowed: ${MAX_UNIT_MODULE_MOCKS})`);
  }

  const testDoubles = (clean.match(TEST_DOUBLE_RE) ?? []).length;
  if (testDoubles > MAX_UNIT_TEST_DOUBLES) {
    violations.push(`creates ${testDoubles} test doubles (max allowed: ${MAX_UNIT_TEST_DOUBLES})`);
  }

  const effects = [...new Set(inspectTransitiveEffects(canonical))];
  violations.push(...effects);

  const notes = [];
  if (GAMING_SUFFIX_RE.test(rel)) {
    notes.push('filename suffix grants no exemption; judged purely by runtime behavior');
  }

  return {
    file: rel,
    tier: 'unit',
    verdict: violations.length === 0 ? 'keep' : 'reject',
    moduleMocks,
    testDoubles,
    violations,
    notes,
  };
}

export function auditTestFile(filePath) {
  return isSimulationTestPath(filePath)
    ? classifySimulationTest(filePath)
    : auditUnitTestFile(filePath);
}

function main() {
  const args = process.argv.slice(2);
  const jsonMode = args.includes('--json');
  const explicitPaths = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--path' && args[i + 1]) {
      explicitPaths.push(path.resolve(REPO_ROOT, args[++i]));
    }
  }

  const targets = explicitPaths.length > 0
    ? explicitPaths
    : [
        ...walkTests(path.join(REPO_ROOT, 'tests', 'unit')),
        ...walkTests(path.join(REPO_ROOT, 'tests', 'sim'), SIM_FILE_RE),
      ];

  const results = targets.map(auditTestFile);
  const rejected = results.filter((r) => r.verdict === 'reject');

  if (jsonMode) {
    console.log(JSON.stringify({ ok: rejected.length === 0, checked: results.length, results }, null, 2));
  } else {
    const unitCount = results.filter((r) => r.tier === 'unit').length;
    const simCount = results.filter((r) => r.tier === 'sim').length;
    console.log(
      `Test census: checked ${results.length} file(s) (${unitCount} unit, ${simCount} simulation).`,
    );
    for (const r of results) {
      const icon = r.verdict === 'keep' ? 'PASS' : 'REJECT';
      console.log(`  [${icon}] [${r.tier}] ${r.file} (mocks=${r.moduleMocks}, doubles=${r.testDoubles})`);
      for (const note of r.notes) {
        console.log(`         note: ${note}`);
      }
      for (const v of r.violations) {
        console.log(`         - ${v}`);
      }
    }
    if (rejected.length > 0) {
      console.log('');
      console.log('Move impure or mock-heavy behavior to a Tier 1 real E2E test (tests/e2e/)');
      console.log('or a zero-mock Tier 1.5 deterministic simulation (tests/sim/*.sim.test.ts),');
      console.log('or prove invariants in Lean 4 + conformance vectors (formal/ + tests/conformance/).');
    }
  }

  process.exit(rejected.length === 0 ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
