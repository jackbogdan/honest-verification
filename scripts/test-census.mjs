#!/usr/bin/env node
/**
 * Content-based test census for Tier 3 unit tests.
 *
 * Tests are judged strictly by what they DO (imports, transitive effects, mocks,
 * test doubles), never by their filename suffix (.protocol.test.ts, .contract.test.ts, etc.).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MAX_MODULE_MOCKS = 1;
const MAX_TEST_DOUBLES = 11;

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

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function walkUnitTests(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkUnitTests(full));
    } else if (entry.isFile() && /\.test\.[cm]?[jt]sx?$/.test(entry.name)) {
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

export function auditUnitTestFile(filePath) {
  const canonical = path.resolve(filePath);
  const rel = path.relative(REPO_ROOT, canonical);
  const raw = fs.readFileSync(canonical, 'utf8');
  const clean = stripComments(raw);
  const violations = [];

  const moduleMocks = (clean.match(MODULE_MOCK_RE) ?? []).length;
  if (moduleMocks > MAX_MODULE_MOCKS) {
    violations.push(`mocks ${moduleMocks} modules (max allowed: ${MAX_MODULE_MOCKS})`);
  }

  const testDoubles = (clean.match(TEST_DOUBLE_RE) ?? []).length;
  if (testDoubles > MAX_TEST_DOUBLES) {
    violations.push(`creates ${testDoubles} test doubles (max allowed: ${MAX_TEST_DOUBLES})`);
  }

  const effects = [...new Set(inspectTransitiveEffects(canonical))];
  violations.push(...effects);

  const notes = [];
  if (GAMING_SUFFIX_RE.test(rel)) {
    notes.push('filename suffix grants no exemption; judged purely by runtime behavior');
  }

  return {
    file: rel,
    verdict: violations.length === 0 ? 'keep' : 'reject',
    moduleMocks,
    testDoubles,
    violations,
    notes,
  };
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
    : walkUnitTests(path.join(REPO_ROOT, 'tests', 'unit'));

  const results = targets.map(auditUnitTestFile);
  const rejected = results.filter((r) => r.verdict === 'reject');

  if (jsonMode) {
    console.log(JSON.stringify({ ok: rejected.length === 0, checked: results.length, results }, null, 2));
  } else {
    console.log(`Test census: checked ${results.length} unit test file(s).`);
    for (const r of results) {
      const icon = r.verdict === 'keep' ? 'PASS' : 'REJECT';
      console.log(`  [${icon}] ${r.file} (mocks=${r.moduleMocks}, doubles=${r.testDoubles})`);
      for (const note of r.notes) {
        console.log(`         note: ${note}`);
      }
      for (const v of r.violations) {
        console.log(`         - ${v}`);
      }
    }
    if (rejected.length > 0) {
      console.log('');
      console.log('Move impure or mock-heavy behavior to a Tier 1 real E2E test (tests/e2e/),');
      console.log('or prove invariants in Lean 4 + conformance vectors (formal/ + tests/conformance/).');
    }
  }

  process.exit(rejected.length === 0 ? 0 : 1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main();
