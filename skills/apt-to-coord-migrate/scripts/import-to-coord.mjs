#!/usr/bin/env node
/**
 * import-to-coord.mjs
 *
 * Zero-dependency Node.js (>= 22.5, built-in node:sqlite) importer that loads
 * a migration bundle exported by `export-apt-project.mjs` into a target Coord
 * SQLite database and syncs `.agents/` assets into the target project folder.
 *
 * Strict guarantees:
 * - Verifies manifest.json + SHA-256 integrity of apt-state.json and all agent files.
 * - Supports `--dry-run` (zero DB mutations, zero disk writes).
 * - Automatically backs up an existing target `coord.db` (`*.bak-<timestamp>`) via
 *   SQLite `VACUUM INTO` (WAL-consistent snapshot) before any write.
 * - Performs all SQLite writes in a single `BEGIN IMMEDIATE ... COMMIT` transaction.
 * - Imports historical APT threads strictly as non-active terminal readonly/archived
 *   records (`activeSessionId=null`, `externalSessionId=null`, `resumeState='none'`,
 *   `worktree.enabled=false`) so Coord never triggers live processes or orphan recovery.
 * - Advances `sequences` (`project_id = '__global__'`) for `task`, `thread`, `decision`
 *   across both imported records and on-disk `.agents/tasks/` dossiers.
 */

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';

const EXPECTED_BUNDLE_FORMAT = 'apt-to-coord-migration-bundle';
const EXPECTED_SCHEMA_VERSION = '1.0.0';
const GLOBAL_SEQUENCE_SCOPE = '__global__';
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]*$/;
const TASK_LABELS_MAX_COUNT = 32;
const TASK_LABEL_MAX_LENGTH = 64;
const TASK_ISSUE_REF_MAX_LENGTH = 120;
const TASK_DOSSIER_PATH_MAX_LENGTH = 260;
const DECISION_MAX_OPTIONS = 9;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const CANONICAL_ROOT_TASK_RE = /^tasks\/(tsk-\d+)\.md$/i;
const CANONICAL_ARCHIVED_TASK_RE = /^tasks\/archive\/(\d{4}-(?:0[1-9]|1[0-2]))\/(tsk-\d+)\.md$/i;
const DISK_TASK_FILENAME_RE = /^tsk-(\d+)\.md$/i;
const ARCHIVE_MONTH_DIR_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const SECTION_HEADING_ALIASES = new Map([
  ['背景与目标', 'background'],
  ['背景', 'background'],
  ['目标', 'background'],
  ['背景与需求', 'background'],
  ['background', 'background'],
  ['background & goals', 'background'],
  ['context', 'background'],
  ['设计方案', 'solution'],
  ['解决方案', 'solution'],
  ['技术方案', 'solution'],
  ['方案设计', 'solution'],
  ['solution', 'solution'],
  ['design', 'solution'],
  ['design & solution', 'solution'],
  ['当前待办与路线图', 'todos'],
  ['待办与路线图', 'todos'],
  ['当前待办', 'todos'],
  ['待办事项', 'todos'],
  ['todos', 'todos'],
  ['todo', 'todos'],
  ['checklist', 'todos'],
  ['roadmap', 'todos'],
  ['todos & roadmap', 'todos'],
  ['关联文档', 'docs'],
  ['关联文档与链接', 'docs'],
  ['关联文件', 'docs'],
  ['相关文档', 'docs'],
  ['参考文档', 'docs'],
  ['docs', 'docs'],
  ['linked docs', 'docs'],
  ['linked documents', 'docs'],
  ['references', 'docs'],
  ['执行时间线', 'timeline'],
  ['处理经过（时间线）', 'timeline'],
  ['处理经过(时间线)', 'timeline'],
  ['处理经过', 'timeline'],
  ['时间线', 'timeline'],
  ['timeline', 'timeline'],
  ['execution timeline', 'timeline'],
]);

function assertNodeRuntime() {
  const raw = String(process.versions?.node || '');
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(raw);
  const major = m ? Number(m[1]) : 0;
  const minor = m ? Number(m[2]) : 0;
  if (major < 22 || (major === 22 && minor < 5)) {
    throw new Error(
      `Node.js >= 22.5.0 is required (current: v${raw || 'unknown'}). ` +
        `[需要 Node.js >= 22.5.0 以使用内置 node:sqlite（当前：v${raw || 'unknown'}）]`,
    );
  }
}

async function loadNodeSqlite() {
  try {
    const mod = await import('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') {
      return mod;
    }
  } catch (err) {
    throw new Error(
      `Built-in node:sqlite module is unavailable: ${err?.message || String(err)}`,
    );
  }
  throw new Error('Built-in node:sqlite DatabaseSync is unavailable in this Node runtime.');
}

function printUsage() {
  const text = [
    'Usage: node import-to-coord.mjs [options]',
    '',
    'Required:',
    '  --bundle <dir>                    Migration bundle directory created by export-apt-project.mjs',
    '  --target-project-path <path>      Target machine project root directory (must exist)',
    '',
    'Options:',
    '  --db <path>                       Target Coord SQLite DB path (default: ~/.coord/coord.db)',
    '  --project-name <name>             Custom display name for the imported Coord project',
    '  --project-id <id>                 Custom Coord project ID (default: prj-<slug>-<hash6>)',
    '  --provider <id>                   Default coordinator primaryProvider (default: claude)',
    '  --dry-run                         Validate bundle, plan layout, check conflicts without writing',
    '  --overwrite-agents                Overwrite existing files under <target>/.agents/ (default: skip)',
    '  --archive-layout <mode>           "tsk078" (default: archived -> archive/YYYY-MM/) or "preserve"',
    '  --remap-ids                       Remap colliding tsk-/thr-/dec- IDs past sequences.__global__',
    '  --on-duplicate-project <mode>     "abort" (default) or "replace" if target path/ID exists in DB',
    '  --archive-all-threads             Mark all imported threads as archived (default: archived/completed)',
    '  --no-backup                       Skip automatic SQLite backup before modifying an existing DB',
    '  -h, --help                        Show this help message',
    '',
    'Example:',
    '  node import-to-coord.mjs --bundle "D:\\Temp\\myapp-bundle" --target-project-path "D:\\Work\\MyApp" --db "D:\\Temp\\test-coord.db" --dry-run',
    '',
  ].join('\n');
  process.stdout.write(text);
}

function parseArgs(argv) {
  const opts = {
    bundleDir: '',
    targetProjectPath: '',
    dbPath: '',
    projectName: '',
    projectId: '',
    provider: 'claude',
    dryRun: false,
    overwriteAgents: false,
    archiveLayout: 'tsk078',
    remapIds: false,
    onDuplicateProject: 'abort',
    archiveAllThreads: false,
    noBackup: false,
    help: false,
  };

  const readVal = (idx, flag, inline) => {
    if (inline !== undefined) {
      if (!inline) throw new Error(`Flag ${flag} requires a non-empty value.`);
      return { val: inline, nextIdx: idx };
    }
    const next = argv[idx + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag ${flag} requires a value.`);
    }
    return { val: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    const eqIdx = arg.indexOf('=');
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    const inline = eqIdx === -1 ? undefined : arg.slice(eqIdx + 1);

    switch (flag) {
      case '--bundle': {
        const res = readVal(i, flag, inline);
        opts.bundleDir = res.val;
        i = res.nextIdx;
        break;
      }
      case '--target-project-path': {
        const res = readVal(i, flag, inline);
        opts.targetProjectPath = res.val;
        i = res.nextIdx;
        break;
      }
      case '--db': {
        const res = readVal(i, flag, inline);
        opts.dbPath = res.val;
        i = res.nextIdx;
        break;
      }
      case '--project-name': {
        const res = readVal(i, flag, inline);
        opts.projectName = res.val;
        i = res.nextIdx;
        break;
      }
      case '--project-id': {
        const res = readVal(i, flag, inline);
        opts.projectId = res.val;
        i = res.nextIdx;
        break;
      }
      case '--provider': {
        const res = readVal(i, flag, inline);
        opts.provider = res.val.trim().toLowerCase();
        i = res.nextIdx;
        break;
      }
      case '--archive-layout': {
        const res = readVal(i, flag, inline);
        opts.archiveLayout = res.val.trim().toLowerCase();
        i = res.nextIdx;
        break;
      }
      case '--on-duplicate-project': {
        const res = readVal(i, flag, inline);
        opts.onDuplicateProject = res.val.trim().toLowerCase();
        i = res.nextIdx;
        break;
      }
      case '--dry-run':
        opts.dryRun = true;
        break;
      case '--overwrite-agents':
        opts.overwriteAgents = true;
        break;
      case '--remap-ids':
        opts.remapIds = true;
        break;
      case '--archive-all-threads':
        opts.archiveAllThreads = true;
        break;
      case '--no-backup':
        opts.noBackup = true;
        break;
      default:
        throw new Error(`Unknown argument: "${arg}". Run with --help for usage.`);
    }
  }

  if (!['tsk078', 'preserve'].includes(opts.archiveLayout)) {
    throw new Error(`Invalid --archive-layout "${opts.archiveLayout}": expected "tsk078" or "preserve".`);
  }
  if (!['abort', 'replace'].includes(opts.onDuplicateProject)) {
    throw new Error(
      `Invalid --on-duplicate-project "${opts.onDuplicateProject}": expected "abort" or "replace".`,
    );
  }
  if (!PROVIDER_ID_RE.test(opts.provider)) {
    throw new Error(`Invalid --provider "${opts.provider}": expected lowercase slug matching ${PROVIDER_ID_RE}.`);
  }

  return opts;
}

function stripWindowsVerbatimPrefix(rawPath) {
  if (rawPath.startsWith('\\\\?\\UNC\\')) {
    const rest = rawPath.slice('\\\\?\\UNC\\'.length);
    if (rest.length > 0 && !rest.startsWith('\\')) {
      return `\\\\${rest}`;
    }
    return rawPath;
  }
  if (rawPath.startsWith('\\\\?\\')) {
    const rest = rawPath.slice('\\\\?\\'.length);
    if (/^[A-Za-z]:[\\/]/.test(rest)) {
      return rest;
    }
  }
  return rawPath;
}

function canonicalizeExistingDir(rawPath, label) {
  const resolved = resolve(rawPath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} does not exist: "${resolved}"`);
  }
  const st = statSync(resolved);
  if (!st.isDirectory()) {
    throw new Error(`${label} is not a directory: "${resolved}"`);
  }
  const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
  return stripWindowsVerbatimPrefix(fn(resolved));
}

function toNormalizedPathKey(rawPath) {
  const cleaned = stripWindowsVerbatimPrefix(resolve(rawPath));
  let posix = cleaned.replace(/\\/g, '/');
  if (posix.length > 1 && !/^[A-Za-z]:\/$/.test(posix)) {
    posix = posix.replace(/\/+$/, '');
  }
  if (/^[A-Za-z]:$/.test(posix)) {
    posix = `${posix}/`;
  }
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function slugify(value, fallback = 'project') {
  const s = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  return s || fallback;
}

function toValidIso(raw, fallbackIso) {
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return fallbackIso;
}

function parseSeqNumber(prefix, id) {
  const re = new RegExp(`^${prefix}-(\\d+)$`, 'i');
  const m = re.exec(String(id || '').trim());
  if (!m) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function formatSeqId(prefix, seq) {
  return `${prefix}-${String(seq).padStart(3, '0')}`;
}

function formatArchiveYearMonth(rawDate, fallbackIso) {
  const iso = toValidIso(rawDate, fallbackIso);
  const ym = iso.slice(0, 7);
  return ARCHIVE_MONTH_DIR_RE.test(ym) ? ym : fallbackIso.slice(0, 7);
}

function sanitizeLabel(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(CONTROL_CHAR_RE, '').trim().slice(0, TASK_LABEL_MAX_LENGTH);
}

function normalizeTaskLabels(list) {
  const out = [];
  const seen = new Set();
  for (const item of list || []) {
    const clean = sanitizeLabel(item);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= TASK_LABELS_MAX_COUNT) break;
  }
  return out;
}

function normalizeIssueRef(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.replace(CONTROL_CHAR_RE, '').trim().slice(0, TASK_ISSUE_REF_MAX_LENGTH);
  return clean || null;
}

function normalizeProviderId(raw, fallback = 'antigravity') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  if (clean && PROVIDER_ID_RE.test(clean)) {
    return clean.slice(0, 64);
  }
  return fallback;
}

function isContainedRel(relPath) {
  return Boolean(
    relPath &&
      !isAbsolute(relPath) &&
      relPath !== '..' &&
      !relPath.startsWith('../') &&
      !relPath.startsWith('..\\'),
  );
}

function verifyAndLoadBundle(bundleDir) {
  const manifestPath = join(bundleDir, 'manifest.json');
  const aptStatePath = join(bundleDir, 'apt-state.json');

  if (!existsSync(manifestPath)) {
    throw new Error(`Bundle missing manifest.json: "${manifestPath}"`);
  }
  if (!existsSync(aptStatePath)) {
    throw new Error(`Bundle missing apt-state.json: "${aptStatePath}"`);
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.format !== EXPECTED_BUNDLE_FORMAT) {
    throw new Error(
      `Unsupported bundle format "${manifest.format}" (expected "${EXPECTED_BUNDLE_FORMAT}").`,
    );
  }
  if (manifest.schemaVersion !== EXPECTED_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported bundle schemaVersion "${manifest.schemaVersion}" (expected "${EXPECTED_SCHEMA_VERSION}").`,
    );
  }

  const aptStateBuf = readFileSync(aptStatePath);
  const actualStateSha = sha256Buffer(aptStateBuf);
  if (
    manifest.integrity?.aptStateSha256 &&
    manifest.integrity.aptStateSha256 !== actualStateSha
  ) {
    throw new Error(
      `Bundle integrity mismatch for apt-state.json: expected ${manifest.integrity.aptStateSha256}, got ${actualStateSha}.`,
    );
  }

  const aptState = JSON.parse(aptStateBuf.toString('utf8'));
  const manifestFiles = Array.isArray(manifest.integrity?.files)
    ? manifest.integrity.files
    : [];

  const verifiedFiles = [];
  for (const entry of manifestFiles) {
    const relPosix = String(entry.relativePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!relPosix.startsWith('agents/') || relPosix.includes('..') || CONTROL_CHAR_RE.test(relPosix)) {
      throw new Error(`Unsafe relativePath in bundle manifest: "${entry.relativePath}"`);
    }
    const absPath = resolve(bundleDir, ...relPosix.split('/'));
    const relCheck = relative(bundleDir, absPath);
    if (!isContainedRel(relCheck)) {
      throw new Error(`Bundle file path escapes bundle directory: "${relPosix}"`);
    }
    if (!existsSync(absPath)) {
      throw new Error(`Bundle missing file declared in manifest: "${relPosix}"`);
    }
    const lst = lstatSync(absPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new Error(`Refusing symlink or non-file in bundle: "${relPosix}"`);
    }
    const buf = readFileSync(absPath);
    const actualSha = sha256Buffer(buf);
    if (entry.sha256 && actualSha !== entry.sha256) {
      throw new Error(
        `Bundle integrity mismatch for "${relPosix}": expected ${entry.sha256}, got ${actualSha}.`,
      );
    }
    verifiedFiles.push({
      bundleRelPosix: relPosix,
      agentRelPosix: relPosix.slice('agents/'.length),
      absPath,
      buffer: buf,
      sha256: actualSha,
    });
  }

  return { manifest, aptState, verifiedFiles };
}

/**
 * Parses an APT/Coord `.agents/tasks/tsk-NNN.md` markdown dossier to hydrate
 * Coord SQLite `tasks` (`background`, `solution`, `labels`, `issueRef`, `timeline`)
 * and `task_todos` rows.
 */
function parseDossierMarkdown(markdown, fallbackIso) {
  const normalized = String(markdown || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const lines = normalized.split('\n');

  const sections = {
    preamble: [],
    background: [],
    solution: [],
    todos: [],
    docs: [],
    timeline: [],
  };
  let current = 'preamble';
  let inFence = false;
  let fenceChar = '';

  for (const line of lines) {
    const fenceMatch = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      sections[current].push(line);
      continue;
    }
    if (!inFence) {
      const h2Match = /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
      if (h2Match) {
        const headingKey = h2Match[1].trim().toLowerCase();
        const mapped = SECTION_HEADING_ALIASES.get(headingKey);
        if (mapped) {
          current = mapped;
          continue;
        }
      }
    }
    sections[current].push(line);
  }

  // Extract preamble labels & issueRef
  const labels = [];
  let issueRef = null;
  for (const line of sections.preamble) {
    const labelMatch =
      /^[ \t]*[-*+][ \t]+(?:\*\*)?(?:标签|Labels?|Tags?)(?:\*\*)?[ \t]*[:：][ \t]*(.*)$/i.exec(
        line,
      );
    if (labelMatch && labelMatch[1]) {
      const parts = labelMatch[1]
        .split(/[,，、]/)
        .map((s) => s.replace(/`/g, '').trim())
        .filter(Boolean);
      labels.push(...parts);
    }
    const issueMatch =
      /^[ \t]*[-*+][ \t]+(?:\*\*)?(?:关联议题|关联\s*Issue|Issue(?:\s*Ref)?)(?:\*\*)?[ \t]*[:：][ \t]*(.*)$/i.exec(
        line,
      );
    if (issueMatch && issueMatch[1]) {
      const cleaned = issueMatch[1].replace(/`/g, '').trim();
      if (cleaned && !/^_暂无/.test(cleaned)) {
        issueRef = cleaned;
      }
    }
  }

  const cleanSectionBody = (arr) => {
    const text = arr.join('\n').trim();
    if (!text || /^_(?:待补充|暂无).*_$/.test(text)) {
      return '';
    }
    return text;
  };

  // Extract checklist todos
  const todos = [];
  let todoInFence = false;
  for (const line of sections.todos) {
    if (/^[ \t]*(`{3,}|~{3,})/.test(line)) {
      todoInFence = !todoInFence;
      continue;
    }
    if (todoInFence) continue;
    const m = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+(.+)$/.exec(line);
    if (!m) continue;
    const done = m[1].toLowerCase() === 'x';
    let title = m[2].trim();
    let explicitId = null;
    const idMatch = /[ \t]*<!--\s*todo:([A-Za-z0-9_-]+)\s*-->[ \t]*$/.exec(title);
    if (idMatch) {
      explicitId = idMatch[1];
      title = title.slice(0, idMatch.index).trim();
    }
    if (!title) continue;
    const thrRef = /\b(thr-\d+)\b/i.exec(title);
    todos.push({
      explicitId,
      title,
      done,
      mentionedThreadId: thrRef ? thrRef[1].toLowerCase() : null,
    });
  }

  // Extract timeline bullets
  const timeline = [];
  for (const line of sections.timeline) {
    const trimmed = line.trim();
    if (!trimmed || !/^[-*+]\s+/.test(trimmed)) continue;
    const body = trimmed.replace(/^[-*+]\s+/, '').trim();
    if (!body) continue;
    let timestamp = fallbackIso;
    let text = body;
    const dateMatch = /^\[(\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z?)?)\]\s*(.+)$/.exec(
      body,
    );
    if (dateMatch) {
      const rawDt = dateMatch[1];
      timestamp = /^\d{4}-\d{2}-\d{2}$/.test(rawDt)
        ? `${rawDt}T00:00:00.000Z`
        : toValidIso(rawDt, fallbackIso);
      text = dateMatch[2].trim();
    }
    if (!text) continue;
    const thrRef = /\b(thr-\d+)\b/i.exec(text);
    timeline.push({
      timestamp,
      text: text.slice(0, 1000),
      mentionedThreadId: thrRef ? thrRef[1].toLowerCase() : null,
    });
  }

  return {
    labels,
    issueRef,
    background: cleanSectionBody(sections.background),
    solution: cleanSectionBody(sections.solution),
    todos,
    timeline,
  };
}

function parseTopicMeta(content, fallbackTitle) {
  const normalized = String(content || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  let title = fallbackTitle;
  let summary = '';
  let keywords = [];

  const metaMatch = /<!--\s*pt:topic:meta\s+(\{[\s\S]*?\})\s*-->/.exec(normalized);
  if (metaMatch) {
    try {
      const parsed = JSON.parse(metaMatch[1]);
      if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim();
      if (typeof parsed.summary === 'string' && parsed.summary.trim()) summary = parsed.summary.trim();
      if (Array.isArray(parsed.keywords)) {
        keywords = parsed.keywords
          .filter((k) => typeof k === 'string' && k.trim())
          .map((k) => k.trim());
      }
    } catch {
      // Ignore malformed comment JSON
    }
  }
  if (title === fallbackTitle) {
    const hMatch = /^#{1,6}\s+(.+)$/m.exec(normalized.replace(/<!--[\s\S]*?-->/g, ''));
    if (hMatch && hMatch[1].trim()) {
      title = hMatch[1].trim();
    }
  }
  const lineBody = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  const lineCount = normalized.length === 0 ? 0 : lineBody.split('\n').length;
  const byteSize = Buffer.byteLength(normalized, 'utf8');
  return { title, summary, keywords, lineCount, byteSize };
}

function initializeCoordSchema(db) {
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS sequences (
      project_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      value INTEGER NOT NULL,
      PRIMARY KEY (project_id, kind)
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      parent_id TEXT,
      kind TEXT NOT NULL DEFAULT 'repo',
      default_provider_id TEXT,
      normalized_root_path TEXT,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_parent ON projects(parent_id);
    CREATE INDEX IF NOT EXISTS idx_projects_normalized_root_path ON projects(normalized_root_path);

    CREATE TABLE IF NOT EXISTS coordinators (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_coordinators_project ON coordinators(project_id);

    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      resume_state TEXT NOT NULL DEFAULT 'none',
      interrupted_reason TEXT,
      last_checkpoint_json TEXT,
      auto_resume_attempts INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id);
    CREATE INDEX IF NOT EXISTS idx_threads_resume_state ON threads(resume_state);

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);

    CREATE TABLE IF NOT EXISTS task_todos (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      done INTEGER NOT NULL DEFAULT 0,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_todos_task ON task_todos(task_id);
    CREATE INDEX IF NOT EXISTS idx_task_todos_project_task ON task_todos(project_id, task_id);

    CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_decisions_project ON decisions(project_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      coordinator_id TEXT NOT NULL,
      thread_id TEXT,
      provider_id TEXT NOT NULL,
      boot_id TEXT NOT NULL,
      external_session_id TEXT,
      pid INTEGER,
      proc_started_at INTEGER,
      state TEXT NOT NULL,
      last_seq INTEGER NOT NULL DEFAULT 0,
      resume_state TEXT NOT NULL DEFAULT 'none',
      interrupted_reason TEXT,
      last_checkpoint_json TEXT,
      auto_resume_attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_boot_state ON sessions(boot_id, state);
    CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_resume_state ON sessions(resume_state);

    CREATE TABLE IF NOT EXISTS session_transcripts (
      id TEXT PRIMARY KEY,
      session_id TEXT,
      target_key TEXT NOT NULL,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      content_json TEXT NOT NULL,
      model TEXT,
      usage_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_transcripts_target_seq ON session_transcripts(target_key, seq);
    CREATE INDEX IF NOT EXISTS idx_transcripts_project ON session_transcripts(project_id);
    CREATE INDEX IF NOT EXISTS idx_transcripts_session ON session_transcripts(session_id);

    CREATE TABLE IF NOT EXISTS queued_followups (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      target_key TEXT NOT NULL,
      prompt TEXT NOT NULL,
      provider_override TEXT,
      model_override TEXT,
      reasoning_effort TEXT,
      attachments_json TEXT,
      delivery_mode TEXT NOT NULL DEFAULT 'auto',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_queued_followups_scope
      ON queued_followups(project_id, target_key, created_at);

    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY,
      epoch TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      project_id TEXT,
      channel TEXT NOT NULL,
      type TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_epoch_seq ON events(epoch, seq);

    CREATE TABLE IF NOT EXISTS coordinator_inbox (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      coordinator_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      payload TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      delivered_turn_id TEXT,
      created_at TEXT NOT NULL,
      delivered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_inbox_coord_status ON coordinator_inbox(coordinator_id, status);

    CREATE TABLE IF NOT EXISTS memory_topics (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_topics_project ON memory_topics(project_id);

    CREATE TABLE IF NOT EXISTS prompt_mounts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_mounts_project ON prompt_mounts(project_id);

    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_skills_project ON skills(project_id);

    CREATE TABLE IF NOT EXISTS session_protocol_state (
      coordinator_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      external_session_id TEXT NOT NULL,
      protocol_hash TEXT NOT NULL,
      permission_mode TEXT NOT NULL,
      mounted_prompts_hash TEXT NOT NULL,
      thin_index_hash TEXT NOT NULL,
      thin_index_rev INTEGER NOT NULL DEFAULT 0,
      last_compaction_count INTEGER NOT NULL DEFAULT 0,
      observed_compaction_count INTEGER NOT NULL DEFAULT 0,
      last_used_context_tokens INTEGER NOT NULL DEFAULT 0,
      observed_used_context_tokens INTEGER NOT NULL DEFAULT 0,
      tokens_since_full_anchor INTEGER NOT NULL DEFAULT 0,
      turns_since_full_anchor INTEGER NOT NULL DEFAULT 0,
      last_turn_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (coordinator_id, provider_id, external_session_id)
    );

    CREATE TABLE IF NOT EXISTS turn_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      target_key TEXT NOT NULL,
      turn_seq INTEGER NOT NULL,
      cwd TEXT NOT NULL,
      repo_common_dir TEXT,
      branch TEXT,
      head_sha TEXT,
      tree_oid TEXT NOT NULL,
      commit_oid TEXT NOT NULL,
      file_count INTEGER NOT NULL DEFAULT 0,
      skipped_paths_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS target_rewind_epochs (
      target_key TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS session_compactions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      target_key TEXT NOT NULL,
      anchor_seq INTEGER NOT NULL,
      strategy TEXT NOT NULL,
      summary_source TEXT NOT NULL,
      focus TEXT,
      summary_markdown TEXT NOT NULL,
      previous_external_session_id TEXT,
      new_external_session_id TEXT,
      before_used_tokens INTEGER,
      after_estimated_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER,
      compaction_index INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS target_context_anchors (
      target_key TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      context_anchor_seq INTEGER NOT NULL DEFAULT 0,
      anchor_kind TEXT NOT NULL,
      compaction_id TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS context_window_budgets (
      scope_key TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      budget_value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS coordinator_goals (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      coordinator_id TEXT NOT NULL,
      task_id TEXT,
      objective TEXT NOT NULL,
      acceptance_criteria_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL,
      pause_reason TEXT,
      stop_reason TEXT,
      iteration INTEGER NOT NULL DEFAULT 0,
      max_iterations INTEGER NOT NULL DEFAULT 12,
      consecutive_errors INTEGER NOT NULL DEFAULT 0,
      consecutive_no_progress INTEGER NOT NULL DEFAULT 0,
      consecutive_idle_turns INTEGER NOT NULL DEFAULT 0,
      last_progress_fingerprint TEXT,
      last_summary TEXT,
      start_turn_seq INTEGER NOT NULL DEFAULT 0,
      last_turn_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_coordinator_goals_one_open
      ON coordinator_goals(coordinator_id)
      WHERE status IN ('active', 'paused', 'awaiting_user_confirmation');

    CREATE TABLE IF NOT EXISTS telemetry_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      session_id TEXT,
      thread_id TEXT,
      provider_id TEXT NOT NULL,
      account_key TEXT,
      model TEXT,
      status TEXT NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      cached_input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      priced INTEGER NOT NULL DEFAULT 0,
      latency_ms REAL,
      error_code TEXT,
      occurred_at TEXT NOT NULL,
      day_bucket TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plugin_states (
      plugin_id TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      backfilled_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS automation_configs (
      scope_key TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      watchdog_json TEXT,
      dossier_auto_json TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS task_dossier_drafts (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      base_editable_sha256 TEXT NOT NULL,
      proposed_background TEXT NOT NULL,
      proposed_solution TEXT NOT NULL,
      proposed_todos_markdown TEXT NOT NULL,
      summary TEXT NOT NULL,
      trigger_reason TEXT NOT NULL,
      engine TEXT,
      model TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, task_id)
    );

    CREATE TABLE IF NOT EXISTS api_session_messages (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      protocol TEXT,
      model TEXT,
      payload_json TEXT NOT NULL,
      token_estimate INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(session_key, seq)
    );
  `);

  // Ensure newer optional columns on pre-existing Coord DBs
  const ensureCol = (table, col, ddl) => {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table});`).all().map((r) => r.name));
    if (!cols.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl};`);
    }
  };
  ensureCol('projects', 'parent_id', 'TEXT');
  ensureCol('projects', 'kind', "TEXT NOT NULL DEFAULT 'repo'");
  ensureCol('projects', 'default_provider_id', 'TEXT');
  ensureCol('projects', 'normalized_root_path', 'TEXT');
  ensureCol('threads', 'resume_state', "TEXT NOT NULL DEFAULT 'none'");
  ensureCol('threads', 'interrupted_reason', 'TEXT');
  ensureCol('threads', 'last_checkpoint_json', 'TEXT');
  ensureCol('threads', 'auto_resume_attempts', 'INTEGER NOT NULL DEFAULT 0');
}

function inspectExistingDb(DatabaseSync, dbPath) {
  const empty = {
    exists: false,
    projects: [],
    taskIdsByProject: new Map(),
    threadIdsByProject: new Map(),
    decisionIdsByProject: new Map(),
    maxSeq: { task: 0, thread: 0, decision: 0 },
  };
  if (!existsSync(dbPath)) {
    return empty;
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name)),
    );

    const projects = [];
    if (tables.has('projects')) {
      const cols = new Set(db.prepare('PRAGMA table_info(projects)').all().map((r) => r.name));
      const hasNorm = cols.has('normalized_root_path');
      const rows = db
        .prepare(
          hasNorm
            ? 'SELECT id, normalized_root_path, payload FROM projects'
            : 'SELECT id, NULL AS normalized_root_path, payload FROM projects',
        )
        .all();
      for (const r of rows) {
        let parsed = {};
        try {
          parsed = JSON.parse(r.payload);
        } catch {
          parsed = {};
        }
        const rootPath = typeof parsed.rootPath === 'string' ? parsed.rootPath : '';
        projects.push({
          id: String(r.id),
          name: String(parsed.name || r.id),
          rootPath,
          normalizedRootPath:
            r.normalized_root_path || (rootPath ? toNormalizedPathKey(rootPath) : ''),
        });
      }
    }

    const readIds = (table, prefix) => {
      const byProject = new Map();
      let maxFound = 0;
      if (!tables.has(table)) return { byProject, maxFound };
      const rows = db.prepare(`SELECT id, project_id FROM ${table}`).all();
      for (const r of rows) {
        const pid = String(r.project_id);
        const id = String(r.id);
        if (!byProject.has(pid)) byProject.set(pid, new Set());
        byProject.get(pid).add(id);
        const n = parseSeqNumber(prefix, id);
        if (n > maxFound) maxFound = n;
      }
      return { byProject, maxFound };
    };

    const tasksInfo = readIds('tasks', 'tsk');
    const threadsInfo = readIds('threads', 'thr');
    const decisionsInfo = readIds('decisions', 'dec');

    const maxSeq = {
      task: tasksInfo.maxFound,
      thread: threadsInfo.maxFound,
      decision: decisionsInfo.maxFound,
    };

    if (tables.has('sequences')) {
      for (const kind of ['task', 'thread', 'decision']) {
        const row = db
          .prepare('SELECT MAX(value) AS max_val FROM sequences WHERE kind = ?')
          .get(kind);
        const val = Number(row?.max_val || 0);
        if (Number.isSafeInteger(val) && val > maxSeq[kind]) {
          maxSeq[kind] = val;
        }
      }
    }

    return {
      exists: true,
      projects,
      taskIdsByProject: tasksInfo.byProject,
      threadIdsByProject: threadsInfo.byProject,
      decisionIdsByProject: decisionsInfo.byProject,
      maxSeq,
    };
  } finally {
    db.close();
  }
}

function createBackupOfExistingDb(DatabaseSync, dbPath) {
  const now = new Date();
  const stamp = [
    now.getUTCFullYear(),
    String(now.getUTCMonth() + 1).padStart(2, '0'),
    String(now.getUTCDate()).padStart(2, '0'),
    '-',
    String(now.getUTCHours()).padStart(2, '0'),
    String(now.getUTCMinutes()).padStart(2, '0'),
    String(now.getUTCSeconds()).padStart(2, '0'),
  ].join('');

  let backupPath = `${dbPath}.bak-${stamp}`;
  let suffix = 1;
  while (existsSync(backupPath)) {
    backupPath = `${dbPath}.bak-${stamp}-${suffix}`;
    suffix += 1;
  }

  // Prefer SQLite VACUUM INTO for a consistent single-file snapshot (including WAL frames)
  let vacuumOk = false;
  let roDb = null;
  try {
    roDb = new DatabaseSync(dbPath, { readOnly: true });
    const escaped = backupPath.replace(/'/g, "''");
    roDb.exec(`VACUUM INTO '${escaped}';`);
    vacuumOk = existsSync(backupPath);
  } catch {
    vacuumOk = false;
  } finally {
    try {
      roDb?.close();
    } catch {
      // Ignore
    }
  }

  if (!vacuumOk) {
    copyFileSync(dbPath, backupPath);
    for (const ext of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${ext}`;
      if (existsSync(sidecar)) {
        copyFileSync(sidecar, `${backupPath}${ext}`);
      }
    }
  }

  return { backupPath, method: vacuumOk ? 'vacuum-into' : 'file-copy' };
}

function scanMaxDiskTaskSeq(projectRoot) {
  const tasksDir = join(projectRoot, '.agents', 'tasks');
  if (!existsSync(tasksDir)) return 0;
  let maxSeq = 0;

  const scanDir = (dir) => {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isFile()) continue;
      const m = DISK_TASK_FILENAME_RE.exec(ent.name);
      if (m) {
        const n = Number.parseInt(m[1], 10);
        if (Number.isSafeInteger(n) && n > maxSeq) maxSeq = n;
      }
    }
  };

  scanDir(tasksDir);
  const archiveDir = join(tasksDir, 'archive');
  if (existsSync(archiveDir)) {
    try {
      for (const sub of readdirSync(archiveDir, { withFileTypes: true })) {
        if (sub.isDirectory() && ARCHIVE_MONTH_DIR_RE.test(sub.name)) {
          scanDir(join(archiveDir, sub.name));
        }
      }
    } catch {
      // Ignore unreadable archive dir
    }
  }
  return maxSeq;
}

function assertSafeTargetAgentsWritePath(canonicalProjectRoot, targetRelPosix) {
  const agentsRoot = join(canonicalProjectRoot, '.agents');
  if (existsSync(agentsRoot)) {
    const st = lstatSync(agentsRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory ".agents" at "${agentsRoot}".`);
    }
  }
  const absPath = resolve(agentsRoot, ...targetRelPosix.split('/'));
  const relCheck = relative(agentsRoot, absPath);
  if (!isContainedRel(relCheck)) {
    throw new Error(`Target agent file escapes ".agents/": "${targetRelPosix}"`);
  }
  // Check existing intermediate segments for symlinks
  let probe = agentsRoot;
  const parts = targetRelPosix.split('/');
  for (let i = 0; i < parts.length; i += 1) {
    probe = join(probe, parts[i]);
    if (existsSync(probe)) {
      const lst = lstatSync(probe);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing to write through symlink at ".agents/${parts.slice(0, i + 1).join('/')}"`);
      }
    }
  }
  return absPath;
}

async function main() {
  assertNodeRuntime();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }
  if (!opts.bundleDir) {
    throw new Error('--bundle <dir> is required. Run with --help for usage.');
  }
  if (!opts.targetProjectPath) {
    throw new Error('--target-project-path <path> is required. Run with --help for usage.');
  }

  const bundleDir = canonicalizeExistingDir(opts.bundleDir, 'Bundle directory');
  const targetProjectRoot = canonicalizeExistingDir(
    opts.targetProjectPath,
    'Target project directory',
  );
  const targetDbPath = resolve(opts.dbPath || join(homedir(), '.coord', 'coord.db'));

  const { DatabaseSync } = await loadNodeSqlite();

  // 1. Verify bundle integrity (manifest + sha256 of apt-state.json & all agent files)
  const { manifest, aptState, verifiedFiles } = verifyAndLoadBundle(bundleDir);

  const nowIso = new Date().toISOString();
  const normalizedTargetRootKey = toNormalizedPathKey(targetProjectRoot);
  const projectName =
    opts.projectName.trim() ||
    String(manifest.source?.projectName || '').trim() ||
    basename(targetProjectRoot) ||
    'Migrated Project';

  const defaultHash = createHash('sha256')
    .update(normalizedTargetRootKey)
    .digest('hex')
    .slice(0, 6);
  const desiredProjectId =
    opts.projectId.trim() || `prj-${slugify(projectName, 'workspace')}-${defaultHash}`;
  const isGitRepo = existsSync(join(targetProjectRoot, '.git'));
  const defaultBranch =
    String(aptState.coordinator?.defaultBranch || manifest.source?.defaultBranch || '').trim() ||
    'main';

  // 2. Inspect existing target Coord DB (strictly read-only before planning)
  const existingDb = inspectExistingDb(DatabaseSync, targetDbPath);

  const duplicateByPath = existingDb.projects.find(
    (p) => p.normalizedRootPath === normalizedTargetRootKey,
  );
  const duplicateById = existingDb.projects.find((p) => p.id === desiredProjectId);
  const existingMatch = duplicateByPath || duplicateById || null;

  let projectId = desiredProjectId;
  let replaceProjectId = null;
  if (existingMatch) {
    if (opts.onDuplicateProject === 'abort') {
      throw new Error(
        `DUPLICATE_PROJECT: Target Coord DB already contains project "${existingMatch.id}" ` +
          `(${existingMatch.name}, root="${existingMatch.rootPath}"). ` +
          `Aborting to preserve idempotency. Re-run with --on-duplicate-project replace to replace ONLY this project, ` +
          `or specify a separate test DB via --db <path>.`,
      );
    }
    replaceProjectId = existingMatch.id;
    projectId = existingMatch.id;
  }

  // Collect IDs belonging to OTHER projects in target DB
  const occupiedTaskIds = new Set();
  const occupiedThreadIds = new Set();
  const occupiedDecisionIds = new Set();
  for (const [pid, ids] of existingDb.taskIdsByProject) {
    if (pid !== replaceProjectId) for (const id of ids) occupiedTaskIds.add(id);
  }
  for (const [pid, ids] of existingDb.threadIdsByProject) {
    if (pid !== replaceProjectId) for (const id of ids) occupiedThreadIds.add(id);
  }
  for (const [pid, ids] of existingDb.decisionIdsByProject) {
    if (pid !== replaceProjectId) for (const id of ids) occupiedDecisionIds.add(id);
  }

  const rawTasks = Array.isArray(aptState.tasks) ? aptState.tasks : [];
  const rawThreads = Array.isArray(aptState.threads) ? aptState.threads : [];
  const rawDecisions = Array.isArray(aptState.decisions) ? aptState.decisions : [];

  // 3. Plan Coord IDs (preserve 1:1 when free, fail-closed or --remap-ids when colliding)
  const taskIdMap = new Map(); // origTaskKey -> coordTaskId
  const origTaskLocalToCoord = new Map(); // origLocalId (e.g. tsk-001) -> coordTaskId
  const threadIdMap = new Map(); // origThreadId -> coordThreadId
  const origThreadLocalToCoord = new Map(); // origLocalId (e.g. thr-001) -> coordThreadId
  const decisionIdMap = new Map(); // origDecisionId -> coordDecisionId

  const conflicts = { tasks: [], threads: [], decisions: [] };
  const reservedTasks = new Set(occupiedTaskIds);
  const reservedThreads = new Set(occupiedThreadIds);
  const reservedDecisions = new Set(occupiedDecisionIds);

  let nextTaskSeq = Math.max(
    existingDb.maxSeq.task,
    Number(aptState.sequences?.maxTaskSeq || 0),
    ...rawTasks.map((t) => Math.max(Number(t.projectSeq) || 0, parseSeqNumber('tsk', t.localId))),
  );
  let nextThreadSeq = Math.max(
    existingDb.maxSeq.thread,
    Number(aptState.sequences?.maxThreadSeq || 0),
    ...rawThreads.map((t) =>
      Math.max(Number(t.projectSeq) || 0, parseSeqNumber('thr', t.localId || t.displayId)),
    ),
  );
  let nextDecisionSeq = Math.max(
    existingDb.maxSeq.decision,
    Number(aptState.sequences?.maxDecisionSeq || 0),
    ...rawDecisions.map((d) => parseSeqNumber('dec', d.id)),
  );

  const allocTaskId = (preferred) => {
    if (preferred && !reservedTasks.has(preferred)) {
      reservedTasks.add(preferred);
      return preferred;
    }
    if (preferred && occupiedTaskIds.has(preferred) && !opts.remapIds) {
      conflicts.tasks.push(preferred);
      return preferred;
    }
    nextTaskSeq += 1;
    let candidate = formatSeqId('tsk', nextTaskSeq);
    while (reservedTasks.has(candidate)) {
      nextTaskSeq += 1;
      candidate = formatSeqId('tsk', nextTaskSeq);
    }
    reservedTasks.add(candidate);
    return candidate;
  };

  const allocThreadId = (preferred) => {
    if (preferred && !reservedThreads.has(preferred)) {
      reservedThreads.add(preferred);
      return preferred;
    }
    if (preferred && occupiedThreadIds.has(preferred) && !opts.remapIds) {
      conflicts.threads.push(preferred);
      return preferred;
    }
    nextThreadSeq += 1;
    let candidate = formatSeqId('thr', nextThreadSeq);
    while (reservedThreads.has(candidate)) {
      nextThreadSeq += 1;
      candidate = formatSeqId('thr', nextThreadSeq);
    }
    reservedThreads.add(candidate);
    return candidate;
  };

  const allocDecisionId = (preferred) => {
    if (preferred && !reservedDecisions.has(preferred)) {
      reservedDecisions.add(preferred);
      return preferred;
    }
    if (preferred && occupiedDecisionIds.has(preferred) && !opts.remapIds) {
      conflicts.decisions.push(preferred);
      return preferred;
    }
    nextDecisionSeq += 1;
    let candidate = formatSeqId('dec', nextDecisionSeq);
    while (reservedDecisions.has(candidate)) {
      nextDecisionSeq += 1;
      candidate = formatSeqId('dec', nextDecisionSeq);
    }
    reservedDecisions.add(candidate);
    return candidate;
  };

  for (const t of rawTasks) {
    const preferred =
      parseSeqNumber('tsk', t.localId) > 0
        ? formatSeqId('tsk', parseSeqNumber('tsk', t.localId))
        : Number(t.projectSeq) > 0
          ? formatSeqId('tsk', Number(t.projectSeq))
          : '';
    const coordId = allocTaskId(preferred);
    taskIdMap.set(String(t.taskKey || preferred || coordId), coordId);
    if (preferred) origTaskLocalToCoord.set(preferred.toLowerCase(), coordId);
  }

  for (const th of rawThreads) {
    const preferred =
      parseSeqNumber('thr', th.localId) > 0
        ? formatSeqId('thr', parseSeqNumber('thr', th.localId))
        : parseSeqNumber('thr', th.displayId) > 0
          ? formatSeqId('thr', parseSeqNumber('thr', th.displayId))
          : Number(th.projectSeq) > 0
            ? formatSeqId('thr', Number(th.projectSeq))
            : '';
    const coordId = allocThreadId(preferred);
    threadIdMap.set(String(th.threadId || preferred || coordId), coordId);
    if (preferred) origThreadLocalToCoord.set(preferred.toLowerCase(), coordId);
  }

  for (const d of rawDecisions) {
    const decSeq = parseSeqNumber('dec', d.id);
    const preferred = decSeq > 0 ? formatSeqId('dec', decSeq) : '';
    const coordId = allocDecisionId(preferred);
    decisionIdMap.set(String(d.id || coordId), coordId);
  }

  const totalConflicts =
    conflicts.tasks.length + conflicts.threads.length + conflicts.decisions.length;
  if (totalConflicts > 0) {
    const preview = [
      conflicts.tasks.length > 0 ? `tasks=[${conflicts.tasks.slice(0, 6).join(', ')}]` : '',
      conflicts.threads.length > 0 ? `threads=[${conflicts.threads.slice(0, 6).join(', ')}]` : '',
      conflicts.decisions.length > 0 ? `decisions=[${conflicts.decisions.slice(0, 6).join(', ')}]` : '',
    ]
      .filter(Boolean)
      .join('; ');
    throw new Error(
      `ID_CONFLICT: Target Coord DB already uses ${totalConflicts} entity ID(s) in other projects (${preview}). ` +
        `Use a dedicated test DB via --db <path>, or pass --remap-ids to allocate fresh global IDs safely.`,
    );
  }

  // 4. Index bundle `.agents/` task dossiers & plan `.agents/` target file paths (including tsk-078 layering)
  const taskByOrigLocal = new Map();
  for (const t of rawTasks) {
    const origLocal =
      parseSeqNumber('tsk', t.localId) > 0
        ? formatSeqId('tsk', parseSeqNumber('tsk', t.localId))
        : Number(t.projectSeq) > 0
          ? formatSeqId('tsk', Number(t.projectSeq))
          : '';
    if (origLocal) {
      taskByOrigLocal.set(origLocal.toLowerCase(), t);
    }
  }

  const dossierBufferByOrigLocal = new Map();
  const plannedAgentWrites = [];
  const taskComputedDossierPath = new Map(); // coordTaskId -> '.agents/...'

  for (const vf of verifiedFiles) {
    const rootMatch = CANONICAL_ROOT_TASK_RE.exec(vf.agentRelPosix);
    const archMatch = CANONICAL_ARCHIVED_TASK_RE.exec(vf.agentRelPosix);
    const matchedOrigLocal = rootMatch
      ? rootMatch[1].toLowerCase()
      : archMatch
        ? archMatch[2].toLowerCase()
        : null;

    if (matchedOrigLocal) {
      dossierBufferByOrigLocal.set(matchedOrigLocal, vf.buffer);
    }

    let targetRelPosix = vf.agentRelPosix;
    if (matchedOrigLocal && taskByOrigLocal.has(matchedOrigLocal)) {
      const rawTask = taskByOrigLocal.get(matchedOrigLocal);
      const coordTaskId =
        origTaskLocalToCoord.get(matchedOrigLocal) ||
        taskIdMap.get(String(rawTask.taskKey || ''));
      const rawStatus = String(rawTask.status || 'active').toLowerCase();
      const coordStatus = rawStatus === 'archived' ? 'archived' : rawStatus === 'completed' ? 'completed' : 'active';

      if (opts.archiveLayout === 'tsk078') {
        if (coordStatus === 'archived') {
          const ym = formatArchiveYearMonth(
            rawTask.archivedAt || rawTask.updatedAt || rawTask.createdAt,
            nowIso,
          );
          targetRelPosix = `tasks/archive/${ym}/${coordTaskId}.md`;
        } else {
          targetRelPosix = `tasks/${coordTaskId}.md`;
        }
      } else {
        // preserve layout, only rename filename if task ID was remapped
        if (archMatch) {
          targetRelPosix = `tasks/archive/${archMatch[1]}/${coordTaskId}.md`;
        } else {
          targetRelPosix = `tasks/${coordTaskId}.md`;
        }
      }
      taskComputedDossierPath.set(coordTaskId, `.agents/${targetRelPosix}`);
    }

    plannedAgentWrites.push({
      sourceRel: vf.bundleRelPosix,
      targetRelPosix,
      buffer: vf.buffer,
    });
  }

  // 5. Build Coord-compliant entities
  const coordinatorId = `coord-${slugify(projectName, 'main')}-${defaultHash}`;
  const projectCreatedAt = toValidIso(aptState.coordinator?.createdAt, nowIso);

  const projectEntity = {
    id: projectId,
    name: projectName,
    rootPath: targetProjectRoot,
    parentId: null,
    kind: 'repo',
    defaultBranch,
    defaultProviderId: opts.provider,
    isGitRepo,
    activeCoordinatorId: coordinatorId,
    createdAt: projectCreatedAt,
    updatedAt: nowIso,
  };

  const fallbackProviders = opts.provider === 'codex' ? ['claude'] : ['codex'];
  const coordinatorEntity = {
    id: coordinatorId,
    projectId,
    title: `${projectName} 主控`,
    primaryProvider: opts.provider,
    fallbackProviders,
    model: null,
    externalSessionId: null,
    status: 'idle',
    tokenGeneration: 1,
    createdAt: projectCreatedAt,
    updatedAt: nowIso,
  };

  const coordThreads = [];
  const threadIdToCoordTaskId = new Map();

  for (const th of rawThreads) {
    const coordThreadId = threadIdMap.get(String(th.threadId || ''));
    if (!coordThreadId) continue;
    const coordTaskId = th.taskKey ? taskIdMap.get(String(th.taskKey)) || null : null;
    if (coordTaskId) {
      threadIdToCoordTaskId.set(coordThreadId, coordTaskId);
    }

    const createdAt = toValidIso(th.createdAt, nowIso);
    const updatedAt = toValidIso(th.updatedAt || th.lastCompletedAt || th.archivedAt, createdAt);
    const status = opts.archiveAllThreads || th.archived ? 'archived' : 'completed';
    const inboxGroup = status === 'archived' ? 'archived' : 'completed';
    const mode = th.threadType === 'review' ? 'review' : 'readonly';
    const provider = normalizeProviderId(th.engine, 'antigravity');
    const modelRaw = String(th.resolvedModel || th.model || '').trim();
    const model = modelRaw || null;
    const title = String(th.title || th.displayTitle || coordThreadId).trim() || coordThreadId;
    const prompt =
      String(th.taskPrompt || th.taskSnippet || title).trim() ||
      `[Migrated from APT] ${title}`;
    const summaryRaw = String(th.completionSummary || th.lastSummary || '').trim();
    const branch = String(th.branch || '').trim() || null;
    const baseBranch = String(th.baseRef || '').trim() || null;

    coordThreads.push({
      id: coordThreadId,
      projectId,
      coordinatorId,
      taskId: coordTaskId,
      title,
      prompt,
      mode,
      status,
      inboxGroup,
      provider,
      model,
      worktree: {
        enabled: false,
        path: null,
        branch,
        baseBranch,
        clean: true,
      },
      activeSessionId: null,
      externalSessionId: null,
      summary: summaryRaw || null,
      resumeState: 'none',
      interruptedReason: null,
      lastCheckpoint: null,
      autoResumeAttempts: 0,
      createdAt,
      updatedAt,
    });
  }

  const validCoordThreadIds = new Set(coordThreads.map((t) => t.id));
  const coordTasks = [];
  const coordTaskTodos = [];
  const usedTodoIds = new Set();

  for (const t of rawTasks) {
    const coordTaskId = taskIdMap.get(String(t.taskKey || ''));
    if (!coordTaskId) continue;

    const origLocal =
      parseSeqNumber('tsk', t.localId) > 0
        ? formatSeqId('tsk', parseSeqNumber('tsk', t.localId))
        : Number(t.projectSeq) > 0
          ? formatSeqId('tsk', Number(t.projectSeq))
          : '';
    const createdAt = toValidIso(t.createdAt, nowIso);
    const updatedAt = toValidIso(t.updatedAt || t.archivedAt || t.completedAt, createdAt);

    const rawStatus = String(t.status || 'active').toLowerCase();
    const wasBlocked = rawStatus === 'blocked';
    const coordStatus =
      rawStatus === 'archived' ? 'archived' : rawStatus === 'completed' ? 'completed' : 'active';

    const dossierBuf = origLocal ? dossierBufferByOrigLocal.get(origLocal.toLowerCase()) : null;
    const parsedDossier = dossierBuf
      ? parseDossierMarkdown(dossierBuf.toString('utf8'), createdAt)
      : { labels: [], issueRef: null, background: '', solution: '', todos: [], timeline: [] };

    const mergedLabels = normalizeTaskLabels([
      ...(Array.isArray(t.labels) ? t.labels : []),
      ...parsedDossier.labels,
      ...(wasBlocked ? ['blocked'] : []),
    ]);
    const issueRef = normalizeIssueRef(t.issueRef || parsedDossier.issueRef);

    // Compute canonical dossierPath
    let dossierPath = taskComputedDossierPath.get(coordTaskId);
    if (!dossierPath) {
      if (opts.archiveLayout === 'tsk078' && coordStatus === 'archived') {
        const ym = formatArchiveYearMonth(t.archivedAt || updatedAt, nowIso);
        dossierPath = `.agents/tasks/archive/${ym}/${coordTaskId}.md`;
      } else {
        dossierPath = `.agents/tasks/${coordTaskId}.md`;
      }
    }
    dossierPath = dossierPath.replace(CONTROL_CHAR_RE, '').slice(0, TASK_DOSSIER_PATH_MAX_LENGTH);

    const mappedThreadIds = [];
    const seenTid = new Set();
    for (const origTid of Array.isArray(t.threadIds) ? t.threadIds : []) {
      const mapped = threadIdMap.get(String(origTid));
      if (mapped && validCoordThreadIds.has(mapped) && !seenTid.has(mapped)) {
        seenTid.add(mapped);
        mappedThreadIds.push(mapped);
      }
    }

    // Build task todos
    parsedDossier.todos.forEach((td, idx) => {
      let todoId = td.explicitId
        ? `${coordTaskId}-${td.explicitId}`
        : `${coordTaskId}-todo-${idx + 1}`;
      let dedupeIdx = 2;
      while (usedTodoIds.has(todoId)) {
        todoId = `${coordTaskId}-todo-${idx + 1}-${dedupeIdx}`;
        dedupeIdx += 1;
      }
      usedTodoIds.add(todoId);

      let linkedThr = null;
      if (td.mentionedThreadId) {
        const candidate = origThreadLocalToCoord.get(td.mentionedThreadId) || td.mentionedThreadId;
        if (validCoordThreadIds.has(candidate)) {
          linkedThr = candidate;
        }
      }

      coordTaskTodos.push({
        id: todoId,
        taskId: coordTaskId,
        projectId,
        title: td.title,
        done: td.done,
        threadId: linkedThr,
        createdAt,
        updatedAt,
      });
    });

    // Build timeline entries
    const timeline = parsedDossier.timeline.map((item) => {
      let linkedThr = null;
      if (item.mentionedThreadId) {
        const candidate = origThreadLocalToCoord.get(item.mentionedThreadId) || item.mentionedThreadId;
        if (validCoordThreadIds.has(candidate)) {
          linkedThr = candidate;
        }
      }
      return {
        timestamp: item.timestamp,
        text: item.text,
        threadId: linkedThr,
      };
    });
    if (timeline.length === 0) {
      timeline.push({
        timestamp: createdAt,
        text: `从 APT 迁移任务档案 [${coordTaskId}]`,
        threadId: null,
      });
      if (t.completedAt) {
        timeline.push({
          timestamp: toValidIso(t.completedAt, updatedAt),
          text: '任务状态更新为 `completed`',
          threadId: null,
        });
      }
      if (t.archivedAt) {
        timeline.push({
          timestamp: toValidIso(t.archivedAt, updatedAt),
          text: '任务状态更新为 `archived`',
          threadId: null,
        });
      }
    }

    const background = parsedDossier.background || String(t.summary || '').trim();
    const solution = parsedDossier.solution || '';

    coordTasks.push({
      id: coordTaskId,
      projectId,
      title: String(t.title || coordTaskId).trim() || coordTaskId,
      status: coordStatus,
      labels: mergedLabels,
      issueRef,
      dossierPath,
      background,
      solution,
      todos: [], // stored in task_todos table per SqliteCoordStore.saveTask convention
      timeline,
      threadIds: mappedThreadIds,
      createdAt,
      updatedAt,
    });
  }

  const coordDecisions = [];
  for (const d of rawDecisions) {
    const coordDecisionId = decisionIdMap.get(String(d.id || ''));
    if (!coordDecisionId) continue;

    const createdAt = toValidIso(d.createdAt, nowIso);
    const updatedAt = toValidIso(d.updatedAt || d.resolvedAt, createdAt);
    const rawStatus = String(d.status || 'pending').toLowerCase();
    const status =
      rawStatus === 'resolved'
        ? 'resolved'
        : rawStatus === 'dismissed'
          ? 'dismissed'
          : 'pending';
    const resolvedAt =
      status === 'resolved' || status === 'dismissed'
        ? toValidIso(d.resolvedAt || d.updatedAt, updatedAt)
        : null;

    let linkedThreadId = null;
    if (d.threadId) {
      const mapped =
        threadIdMap.get(String(d.threadId)) ||
        origThreadLocalToCoord.get(String(d.threadId).toLowerCase()) ||
        null;
      if (mapped && validCoordThreadIds.has(mapped)) {
        linkedThreadId = mapped;
      }
    }
    const linkedTaskId = linkedThreadId ? threadIdToCoordTaskId.get(linkedThreadId) || null : null;

    const title = String(d.title || coordDecisionId).trim() || coordDecisionId;
    const question = String(d.summary || title).trim() || title;

    const rawOpts = Array.isArray(d.options) ? d.options : [];
    const options = [];
    const seenOptIds = new Set();
    for (let i = 0; i < rawOpts.length && options.length < DECISION_MAX_OPTIONS; i += 1) {
      const rawO = rawOpts[i];
      if (!rawO || typeof rawO !== 'object') continue;
      let optId = String(rawO.id || `opt-${i + 1}`).trim() || `opt-${i + 1}`;
      if (seenOptIds.has(optId)) {
        optId = `${optId}-${i + 1}`;
      }
      seenOptIds.add(optId);
      const label = String(rawO.label || optId).trim() || optId;
      const optObj = { id: optId, label };
      if (typeof rawO.description === 'string' && rawO.description.trim()) {
        optObj.description = rawO.description.trim();
      }
      if (rawO.recommended === true) {
        optObj.recommended = true;
      }
      options.push(optObj);
    }
    if (options.length === 0) {
      options.push({
        id: d.resolvedOptionId || 'opt-migrated',
        label: d.resolvedOptionLabel || '已从 APT 迁移',
      });
    }

    const noteParts = [];
    if (d.resolvedOptionLabel) noteParts.push(String(d.resolvedOptionLabel).trim());
    if (d.resolvedCustomMessage) noteParts.push(String(d.resolvedCustomMessage).trim());
    if (status === 'dismissed' && d.dismissedBy && noteParts.length === 0) {
      noteParts.push(`dismissed by ${d.dismissedBy}`);
    }

    coordDecisions.push({
      id: coordDecisionId,
      projectId,
      coordinatorId,
      threadId: linkedThreadId,
      taskId: linkedTaskId,
      kind: 'choice',
      approvalRequestId: null,
      expiresAt: null,
      title,
      question,
      options,
      status,
      selectedOptionId: String(d.resolvedOptionId || '').trim() || null,
      resolutionNote: noteParts.length > 0 ? noteParts.join(' — ') : null,
      createdAt,
      resolvedAt,
    });
  }

  // Build MemoryTopic rows from bundle `.agents/rules/project-memory.md` and `.agents/memory/*.md`
  const coordMemoryTopics = [];
  for (const w of plannedAgentWrites) {
    if (w.targetRelPosix === 'rules/project-memory.md') {
      const meta = parseTopicMeta(w.buffer.toString('utf8'), `${projectName} Project Memory`);
      coordMemoryTopics.push({
        id: `${projectId}:mem:project-memory`,
        projectId,
        topic: 'project-memory',
        title: meta.title,
        summary: meta.summary,
        keywords: meta.keywords,
        filePath: '.agents/rules/project-memory.md',
        lineCount: meta.lineCount,
        byteSize: meta.byteSize,
        isThinIndex: true,
        updatedAt: nowIso,
      });
    } else if (/^memory\/[a-z0-9][a-z0-9-]{0,63}\.md$/i.test(w.targetRelPosix)) {
      const slug = w.targetRelPosix.slice('memory/'.length, -'.md'.length);
      const meta = parseTopicMeta(w.buffer.toString('utf8'), slug);
      coordMemoryTopics.push({
        id: `${projectId}:mem:${slug}`,
        projectId,
        topic: slug,
        title: meta.title,
        summary: meta.summary,
        keywords: meta.keywords,
        filePath: `.agents/${w.targetRelPosix}`,
        lineCount: meta.lineCount,
        byteSize: meta.byteSize,
        isThinIndex: false,
        updatedAt: nowIso,
      });
    }
  }

  // Compute global sequence floors across existing DB, imported entities, bundle metadata, and disk dossiers
  const diskTaskSeqExisting = scanMaxDiskTaskSeq(targetProjectRoot);
  let plannedBundleDiskTaskSeq = 0;
  for (const w of plannedAgentWrites) {
    const m = /(?:^|\/)tsk-(\d+)\.md$/i.exec(w.targetRelPosix);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isSafeInteger(n) && n > plannedBundleDiskTaskSeq) {
        plannedBundleDiskTaskSeq = n;
      }
    }
  }

  const finalSeqTask = Math.max(
    existingDb.maxSeq.task,
    Number(aptState.sequences?.maxTaskSeq || 0),
    diskTaskSeqExisting,
    plannedBundleDiskTaskSeq,
    ...coordTasks.map((t) => parseSeqNumber('tsk', t.id)),
  );
  const finalSeqThread = Math.max(
    existingDb.maxSeq.thread,
    Number(aptState.sequences?.maxThreadSeq || 0),
    ...coordThreads.map((t) => parseSeqNumber('thr', t.id)),
  );
  const finalSeqDecision = Math.max(
    existingDb.maxSeq.decision,
    Number(aptState.sequences?.maxDecisionSeq || 0),
    ...coordDecisions.map((d) => parseSeqNumber('dec', d.id)),
  );

  // Preview `.agents/` write vs skip plan
  let previewWriteCount = 0;
  let previewOverwriteCount = 0;
  let previewSkipCount = 0;
  for (const w of plannedAgentWrites) {
    const absPath = assertSafeTargetAgentsWritePath(targetProjectRoot, w.targetRelPosix);
    if (existsSync(absPath)) {
      if (opts.overwriteAgents) previewOverwriteCount += 1;
      else previewSkipCount += 1;
    } else {
      previewWriteCount += 1;
    }
  }

  if (opts.dryRun) {
    process.stdout.write(
      [
        '=== Coord Migration Dry-Run Report (No Changes Written) ===',
        `Bundle:          ${bundleDir} (integrity OK: ${verifiedFiles.length} agent files verified)`,
        `Target Project:  ${projectName} (${projectId})`,
        `Target Root:     ${targetProjectRoot} (isGitRepo=${isGitRepo})`,
        `Target DB:       ${targetDbPath} (${existingDb.exists ? 'exists' : 'will create new'})`,
        `Replace Mode:    ${replaceProjectId ? `will replace existing project ${replaceProjectId}` : 'new project insert'}`,
        `Archive Layout:  ${opts.archiveLayout}`,
        `ID Remapping:    ${opts.remapIds ? 'enabled' : 'disabled (zero collisions detected)'}`,
        `DB Plan:         projects=1, coordinators=1, tasks=${coordTasks.length}, task_todos=${coordTaskTodos.length}, threads=${coordThreads.length}, decisions=${coordDecisions.length}, memory_topics=${coordMemoryTopics.length}`,
        `Global Seq Plan: __global__.task=${finalSeqTask}, __global__.thread=${finalSeqThread}, __global__.decision=${finalSeqDecision}`,
        `Agents Sync:     create=${previewWriteCount}, overwrite=${previewOverwriteCount}, skipExisting=${previewSkipCount}`,
        '',
      ].join('\n'),
    );
    return;
  }

  // 6. Backup existing target DB before modifying anything
  let backupInfo = null;
  if (existingDb.exists && !opts.noBackup) {
    backupInfo = createBackupOfExistingDb(DatabaseSync, targetDbPath);
  }

  // 7. Sync `.agents/` files into target project directory
  let agentsWritten = 0;
  let agentsOverwritten = 0;
  let agentsSkipped = 0;
  for (const w of plannedAgentWrites) {
    const absPath = assertSafeTargetAgentsWritePath(targetProjectRoot, w.targetRelPosix);
    const existed = existsSync(absPath);
    if (existed && !opts.overwriteAgents) {
      agentsSkipped += 1;
      continue;
    }
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, w.buffer);
    if (existed) agentsOverwritten += 1;
    else agentsWritten += 1;
  }

  // 8. Execute single atomic SQLite transaction
  mkdirSync(dirname(targetDbPath), { recursive: true });
  const db = new DatabaseSync(targetDbPath);
  let integrityResult = 'unknown';
  try {
    initializeCoordSchema(db);
    db.exec('BEGIN IMMEDIATE;');
    try {
      if (replaceProjectId) {
        // Delete only the replaced project's rows; never touch sequences.__global__!
        db.prepare('DELETE FROM sequences WHERE project_id = ? AND project_id != ?').run(
          replaceProjectId,
          GLOBAL_SEQUENCE_SCOPE,
        );
        db.prepare(
          'DELETE FROM session_protocol_state WHERE coordinator_id IN (SELECT id FROM coordinators WHERE project_id = ?)',
        ).run(replaceProjectId);
        db.prepare('DELETE FROM projects WHERE id = ?').run(replaceProjectId);
      }

      db.prepare(
        `INSERT INTO projects (id, parent_id, kind, default_provider_id, normalized_root_path, payload, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        projectEntity.id,
        projectEntity.parentId,
        projectEntity.kind,
        projectEntity.defaultProviderId,
        normalizedTargetRootKey,
        JSON.stringify(projectEntity),
        projectEntity.updatedAt,
      );

      db.prepare(
        `INSERT INTO coordinators (id, project_id, payload, updated_at)
         VALUES (?, ?, ?, ?)`,
      ).run(
        coordinatorEntity.id,
        coordinatorEntity.projectId,
        JSON.stringify(coordinatorEntity),
        coordinatorEntity.updatedAt,
      );

      const insertTaskStmt = db.prepare(
        `INSERT INTO tasks (id, project_id, payload, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const task of coordTasks) {
        insertTaskStmt.run(task.id, task.projectId, JSON.stringify(task), task.updatedAt);
      }

      const insertTodoStmt = db.prepare(
        `INSERT INTO task_todos (id, task_id, project_id, title, done, thread_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const td of coordTaskTodos) {
        insertTodoStmt.run(
          td.id,
          td.taskId,
          td.projectId,
          td.title,
          td.done ? 1 : 0,
          td.threadId,
          td.createdAt,
          td.updatedAt,
        );
      }

      const insertThreadStmt = db.prepare(
        `INSERT INTO threads (
           id, project_id, payload, resume_state, interrupted_reason,
           last_checkpoint_json, auto_resume_attempts, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const th of coordThreads) {
        insertThreadStmt.run(
          th.id,
          th.projectId,
          JSON.stringify(th),
          th.resumeState,
          th.interruptedReason,
          null,
          th.autoResumeAttempts,
          th.updatedAt,
        );
      }

      const insertDecisionStmt = db.prepare(
        `INSERT INTO decisions (id, project_id, payload, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const dec of coordDecisions) {
        insertDecisionStmt.run(
          dec.id,
          dec.projectId,
          JSON.stringify(dec),
          dec.resolvedAt || dec.createdAt,
        );
      }

      const insertMemoryStmt = db.prepare(
        `INSERT INTO memory_topics (id, project_id, payload, updated_at)
         VALUES (?, ?, ?, ?)`,
      );
      for (const mem of coordMemoryTopics) {
        insertMemoryStmt.run(mem.id, mem.projectId, JSON.stringify(mem), mem.updatedAt);
      }

      const upsertSeqStmt = db.prepare(
        `INSERT INTO sequences (project_id, kind, value)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id, kind) DO UPDATE SET value = MAX(value, excluded.value)`,
      );
      if (finalSeqTask > 0) upsertSeqStmt.run(GLOBAL_SEQUENCE_SCOPE, 'task', finalSeqTask);
      if (finalSeqThread > 0) upsertSeqStmt.run(GLOBAL_SEQUENCE_SCOPE, 'thread', finalSeqThread);
      if (finalSeqDecision > 0) {
        upsertSeqStmt.run(GLOBAL_SEQUENCE_SCOPE, 'decision', finalSeqDecision);
      }

      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }

    const checkRow = db.prepare('PRAGMA integrity_check;').get();
    integrityResult = String(checkRow?.integrity_check || 'unknown');
  } finally {
    db.close();
  }

  process.stdout.write(
    [
      '=== Coord Migration Import Complete ===',
      `Project:         ${projectEntity.name} (${projectEntity.id})`,
      `Coordinator:     ${coordinatorEntity.id} (provider=${coordinatorEntity.primaryProvider}, status=idle)`,
      `Target Root:     ${targetProjectRoot}`,
      `Target DB:       ${targetDbPath} (integrity_check=${integrityResult})`,
      ...(backupInfo
        ? [`DB Backup:       ${backupInfo.backupPath} (${backupInfo.method})`]
        : []),
      `Imported Rows:   tasks=${coordTasks.length}, task_todos=${coordTaskTodos.length}, threads=${coordThreads.length}, decisions=${coordDecisions.length}, memory_topics=${coordMemoryTopics.length}`,
      `Global Cursor:   __global__.task=${finalSeqTask}, __global__.thread=${finalSeqThread}, __global__.decision=${finalSeqDecision}`,
      `Agents Synced:   created=${agentsWritten}, overwritten=${agentsOverwritten}, skipped=${agentsSkipped} (layout=${opts.archiveLayout})`,
      '',
    ].join('\n'),
  );
}

main().catch((err) => {
  process.stderr.write(`[import-to-coord] ERROR: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
});
