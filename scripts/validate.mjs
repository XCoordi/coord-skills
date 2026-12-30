#!/usr/bin/env node
/**
 * Zero-dependency repository validator for XCoordi/coord-skills.
 * Verifies:
 *  1. UTF-8 without BOM & pure LF line endings on all text files (no symlinks).
 *  2. Valid JSON syntax on all *.json files and catalog.json consistency.
 *  3. Every SKILL.md under skills/<name> and templates/<name> has valid YAML frontmatter
 *     with `name` (matching directory slug) and non-empty `description`.
 *  4. Every .mjs/.js script under skills/<name>/scripts/ passes `node --check`.
 *  5. Basic public-repo sanitization guardrails (no personal local paths).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const TEXT_EXTENSIONS = new Set([
  '.json',
  '.md',
  '.markdown',
  '.txt',
  '.mjs',
  '.js',
  '.cjs',
  '.ts',
  '.py',
  '.yml',
  '.yaml',
  '.sh',
]);
const TEXT_FILENAMES = new Set(['LICENSE', '.gitattributes', '.gitignore']);
const SKIP_DIRS = new Set(['.git', 'node_modules']);

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BLOCK_SCALAR_HEADER_RE = /^([>|])(?:([+-])([1-9]?)|([1-9])([+-]?))?(?:\s+#.*)?$/;
const PERSONAL_WIN_USER_PATH_RE = /[A-Za-z]:\\Users\\(?!you\\)[^\s"'`<>]+/gi;

const errors = [];

function fail(msg) {
  errors.push(msg);
}

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      fail(`Symlink is not allowed in repository: ${relative(REPO_ROOT, fullPath)}`);
      continue;
    }
    if (entry.isDirectory()) {
      walkFiles(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
}

function isTextFile(filePath) {
  const name = basename(filePath);
  if (TEXT_FILENAMES.has(name)) {
    return true;
  }
  return TEXT_EXTENSIONS.has(extname(name).toLowerCase());
}

function stripQuotes(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Lightweight YAML frontmatter parser compatible with Coord's `parseFrontmatter`
 * (supports single-line scalars, quoted strings, YAML lists, and `>`/`|` block scalars).
 */
function parseSkillFrontmatter(content) {
  if (!content.startsWith('---\n')) {
    return null;
  }
  const endMarker = content.indexOf('\n---', 4);
  if (endMarker === -1) {
    return null;
  }
  const after = content.slice(endMarker + 4);
  if (after.length > 0 && !after.startsWith('\n')) {
    return null;
  }
  const rawHeader = content.slice(4, endMarker);
  const data = {};
  let activeListKey = null;
  let activeBlock = null;

  const flushBlock = () => {
    if (!activeBlock) return;
    const joined =
      activeBlock.style === '|'
        ? activeBlock.lines.join('\n')
        : activeBlock.lines.map((l) => l.trim()).filter(Boolean).join(' ');
    data[activeBlock.key] = joined.trim();
    activeBlock = null;
  };

  for (const line of rawHeader.split('\n')) {
    if (activeBlock) {
      if (/^[ \t]*$/.test(line)) {
        activeBlock.lines.push('');
        continue;
      }
      const indent = /^ */.exec(line)[0].length;
      if (indent === 0) {
        flushBlock();
      } else {
        if (activeBlock.indent === null) {
          activeBlock.indent = indent;
        }
        if (indent < activeBlock.indent) {
          flushBlock();
        } else {
          activeBlock.lines.push(line.slice(activeBlock.indent));
          continue;
        }
      }
    }

    const listMatch = /^\s*-\s+(.*)$/.exec(line);
    if (listMatch && activeListKey) {
      const item = stripQuotes(listMatch[1]);
      if (item) {
        if (!Array.isArray(data[activeListKey])) {
          data[activeListKey] = [];
        }
        data[activeListKey].push(item);
      }
      continue;
    }

    activeListKey = null;
    if (!line.trim() || line.trim().startsWith('#')) {
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kvMatch) {
      continue;
    }
    const key = kvMatch[1];
    const rest = kvMatch[2].trim();
    if (rest === '') {
      activeListKey = key;
      data[key] = [];
      continue;
    }
    const blockMatch = BLOCK_SCALAR_HEADER_RE.exec(rest);
    if (blockMatch) {
      activeBlock = { key, style: blockMatch[1], indent: null, lines: [] };
      continue;
    }
    data[key] = stripQuotes(rest);
  }
  flushBlock();
  return data;
}

// 1. Scan all files for UTF-8 BOM, pure LF, JSON syntax, and personal paths.
const allFiles = walkFiles(REPO_ROOT);
let scriptCount = 0;

for (const filePath of allFiles) {
  const rel = relative(REPO_ROOT, filePath).replace(/\\/g, '/');
  if (!isTextFile(filePath)) {
    continue;
  }
  const buf = readFileSync(filePath);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    fail(`${rel}: contains UTF-8 BOM.`);
  }
  const text = buf.toString('utf8');
  if (text.includes('\r')) {
    fail(`${rel}: contains CR/CRLF line endings (pure LF required).`);
  }
  if (extname(filePath).toLowerCase() === '.json') {
    try {
      JSON.parse(text);
    } catch (err) {
      fail(`${rel}: invalid JSON (${err.message}).`);
    }
  }
  if (rel !== 'scripts/validate.mjs') {
    const pathMatches = [...text.matchAll(PERSONAL_WIN_USER_PATH_RE)].map((m) => m[0]);
    if (pathMatches.length > 0) {
      fail(`${rel}: contains personal Windows user path (${pathMatches[0]}).`);
    }
  }
  if (/^(?:skills|templates)\/[^/]+\/scripts\/.+\.(?:mjs|js)$/.test(rel)) {
    scriptCount += 1;
    try {
      execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
    } catch (err) {
      fail(`${rel}: JavaScript syntax check failed (${err.message}).`);
    }
  }
}

// 2. Discover & validate every SKILL.md under skills/* and templates/*
const discoveredSkills = new Map();
const discoveredTemplates = new Map();

function inspectSkillGroup(groupDirName, targetMap) {
  const groupRoot = join(REPO_ROOT, groupDirName);
  if (!existsSync(groupRoot)) {
    return;
  }
  for (const entry of readdirSync(groupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const slug = entry.name;
    if (!SKILL_SLUG_RE.test(slug)) {
      fail(`${groupDirName}/${slug}: directory name must match ${SKILL_SLUG_RE}.`);
    }
    const skillMdPath = join(groupRoot, slug, 'SKILL.md');
    const relPath = `${groupDirName}/${slug}`;
    if (!existsSync(skillMdPath)) {
      fail(`${relPath}: missing required SKILL.md.`);
      continue;
    }
    const content = readFileSync(skillMdPath, 'utf8');
    const fm = parseSkillFrontmatter(content);
    if (!fm) {
      fail(`${relPath}/SKILL.md: missing or malformed YAML frontmatter (--- ... ---).`);
      continue;
    }
    if (typeof fm.name !== 'string' || !SKILL_SLUG_RE.test(fm.name)) {
      fail(`${relPath}/SKILL.md: frontmatter "name" must match ${SKILL_SLUG_RE}.`);
    } else if (fm.name !== slug) {
      fail(`${relPath}/SKILL.md: frontmatter name "${fm.name}" does not match directory "${slug}".`);
    }
    if (typeof fm.description !== 'string' || fm.description.trim().length < 10) {
      fail(`${relPath}/SKILL.md: frontmatter "description" must be a non-empty string (>= 10 chars).`);
    }
    targetMap.set(slug, { path: relPath, frontmatter: fm });
  }
}

inspectSkillGroup('skills', discoveredSkills);
inspectSkillGroup('templates', discoveredTemplates);

if (discoveredSkills.size + discoveredTemplates.size === 0) {
  fail('No SKILL.md files found under skills/ or templates/.');
}

// 3. Validate catalog.json consistency
const catalogPath = join(REPO_ROOT, 'catalog.json');
if (!existsSync(catalogPath)) {
  fail('Missing root catalog.json.');
} else {
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf8'));
  if (catalog.catalogVersion !== 1 || !Array.isArray(catalog.skills)) {
    fail('catalog.json: requires catalogVersion === 1 and skills array.');
  } else {
    const checkCatalogList = (entries, expectedMap, label) => {
      const seen = new Set();
      for (const item of entries) {
        for (const reqField of ['name', 'description', 'path']) {
          if (typeof item[reqField] !== 'string' || !item[reqField].trim()) {
            fail(`catalog.json (${label}): entry missing non-empty "${reqField}".`);
          }
        }
        if (!Array.isArray(item.runtime) || item.runtime.length === 0) {
          fail(`catalog.json (${label}): entry "${item.name}" requires non-empty runtime array.`);
        }
        if (!Array.isArray(item.tags)) {
          fail(`catalog.json (${label}): entry "${item.name}" requires tags array.`);
        }
        if (seen.has(item.name)) {
          fail(`catalog.json (${label}): duplicate entry "${item.name}".`);
        }
        seen.add(item.name);

        const found = expectedMap.get(item.name);
        if (!found) {
          fail(`catalog.json (${label}): "${item.name}" not found under ${label}/.`);
        } else if (found.path !== item.path) {
          fail(`catalog.json (${label}): path "${item.path}" does not match "${found.path}".`);
        }
      }
      for (const slug of expectedMap.keys()) {
        if (!seen.has(slug)) {
          fail(`catalog.json (${label}): discovered directory "${label}/${slug}" is not listed in catalog.json.`);
        }
      }
    };

    checkCatalogList(catalog.skills, discoveredSkills, 'skills');
    if (Array.isArray(catalog.templates)) {
      checkCatalogList(catalog.templates, discoveredTemplates, 'templates');
    }
  }
}

if (errors.length > 0) {
  console.error(`Validation failed with ${errors.length} error(s):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `[validate] OK: ${allFiles.length} files checked, ${discoveredSkills.size} skill(s), ${discoveredTemplates.size} template(s), ${scriptCount} script(s) syntax-checked.`,
);
