#!/usr/bin/env node
/**
 * export-apt-project.mjs
 *
 * Zero-dependency Node.js (>= 22.5, built-in node:sqlite) exporter that reads
 * a single APT (Antigravity Project Threads) project's `.agents/` assets and
 * read-only APT state (`apt.db` or legacy `registry.json`) and writes a
 * portable cross-machine migration bundle for `import-to-coord.mjs`.
 *
 * Strict guarantees:
 * - Source APT DB is opened strictly `{ readOnly: true }`; source repo is never modified.
 * - Sensitive credential files (`.env*`, `*.pem`, `*.key`, SSH keys, etc.) are never exported.
 * - Optional `--redact` strips source home/project absolute paths and masks token-like secrets.
 */

import { createHash } from 'node:crypto';
import {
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
  extname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';
import { fileURLToPath } from 'node:url';

const BUNDLE_SCHEMA_VERSION = '1.0.0';
const BUNDLE_FORMAT = 'apt-to-coord-migration-bundle';
const MAX_SINGLE_AGENT_FILE_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.csv',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
  '.html',
  '.xml',
  '.sh',
  '.ps1',
  '.py',
]);

const SKIPPED_DIR_NAMES = new Set(['.git', 'node_modules', '__pycache__', '.cache']);

const SKIPPED_FILE_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /^(?:\.ds_store|thumbs\.db|desktop\.ini)$/i,
  /\.(?:lock|tmp|bak|swp|swo)$/i,
  /^\.apt-.*\.lock$/i,
];

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
  /\b(?:sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
  /\b(?:AKIA[0-9A-Z]{16})\b/g,
  /\b(?:AIza[0-9A-Za-z_-]{35})\b/g,
  /\b(Bearer\s+)[A-Za-z0-9._~+/-]{16,}=*/gi,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];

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
    'Usage: node export-apt-project.mjs [options]',
    '',
    'Options:',
    '  --project-path <path>    Source machine project root path (required unless --list-projects / --scope-key)',
    '  --scope-key <key>        Explicit APT scope_key (e.g. "project:<uuid>" for virtual APT projects)',
    '  --out <dir>              Destination directory for the migration bundle (required unless --list-projects)',
    '  --apt-state <dir>        Custom APT state directory (default: ~/.gemini/antigravity/apt)',
    '  --include-archived       Include archived tasks, archived threads, and dismissed decisions',
    '  --redact                 Redact source home/project paths, worktree paths, and token-like secrets',
    '  --list-projects          List all APT projects/scopes in the state store and exit',
    '  -h, --help               Show this help message',
    '',
    'Example:',
    '  node export-apt-project.mjs --project-path "C:\\Work\\MyApp" --out "C:\\Temp\\myapp-bundle" --include-archived --redact',
    '',
  ].join('\n');
  process.stdout.write(text);
}

function parseArgs(argv) {
  const opts = {
    projectPath: '',
    scopeKey: '',
    outDir: '',
    aptStateDir: '',
    includeArchived: false,
    redact: false,
    listProjects: false,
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
      case '--project-path': {
        const res = readVal(i, flag, inline);
        opts.projectPath = res.val;
        i = res.nextIdx;
        break;
      }
      case '--scope-key': {
        const res = readVal(i, flag, inline);
        opts.scopeKey = res.val;
        i = res.nextIdx;
        break;
      }
      case '--out': {
        const res = readVal(i, flag, inline);
        opts.outDir = res.val;
        i = res.nextIdx;
        break;
      }
      case '--apt-state': {
        const res = readVal(i, flag, inline);
        opts.aptStateDir = res.val;
        i = res.nextIdx;
        break;
      }
      case '--include-archived':
        opts.includeArchived = true;
        break;
      case '--redact':
        opts.redact = true;
        break;
      case '--list-projects':
        opts.listProjects = true;
        break;
      default:
        throw new Error(`Unknown argument: "${arg}". Run with --help for usage.`);
    }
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

function tryRealpathNative(p) {
  try {
    const fn = typeof realpathSync.native === 'function' ? realpathSync.native : realpathSync;
    return stripWindowsVerbatimPrefix(fn(p));
  } catch {
    return stripWindowsVerbatimPrefix(resolve(p));
  }
}

function uriToPath(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!/^file:/i.test(s)) return s;
  try {
    return fileURLToPath(s);
  } catch {
    let stripped = s
      .replace(/^file:\/\/localhost(?=\/|$)/i, '')
      .replace(/^file:\/\//i, '')
      .replace(/^file:/i, '');
    try {
      stripped = decodeURIComponent(stripped);
    } catch {
      // Keep raw percent sequences if malformed
    }
    if (/^\/[A-Za-z]:/.test(stripped)) {
      stripped = stripped.slice(1);
    }
    return normalize(stripped);
  }
}

function isFsPathLike(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^(?:project|conv):/i.test(s) || s === '__global__' || s === '*') return false;
  return /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\') || /^file:/i.test(s);
}

function normalizePathForCompare(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!isFsPathLike(s)) return s;
  const decoded = stripWindowsVerbatimPrefix(uriToPath(s));
  const resolved = isAbsolute(decoded) ? resolve(decoded) : decoded;
  let posix = resolved.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (posix.length > 1 && !/^[A-Za-z]:\/$/.test(posix)) {
    posix = posix.replace(/\/+$/, '');
  }
  if (/^[A-Za-z]:$/.test(posix)) {
    posix = `${posix}/`;
  }
  if (process.platform === 'win32' || /^[A-Za-z]:\//.test(posix)) {
    return posix.toLowerCase();
  }
  return posix;
}

function resolveDefaultAptStateDir(customStateDir) {
  if (customStateDir) {
    return resolve(customStateDir);
  }
  const appDataDir = String(process.env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  if (appDataDir) {
    return resolve(join(appDataDir, 'apt'));
  }
  const geminiDir = String(process.env.ANTIGRAVITY_GEMINI_DIR || '').trim();
  if (geminiDir) {
    return resolve(join(geminiDir, 'antigravity', 'apt'));
  }
  return resolve(join(homedir(), '.gemini', 'antigravity', 'apt'));
}

function safeJsonParse(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function parseSeqNumber(prefix, id) {
  const re = new RegExp(`^${prefix}-(\\d+)$`, 'i');
  const m = re.exec(String(id || '').trim());
  if (!m) return 0;
  const n = Number.parseInt(m[1], 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function toPosixRel(relPath) {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

function shouldSkipAgentFile(fileName) {
  return SKIPPED_FILE_PATTERNS.some((re) => re.test(fileName));
}

function isTextFilePath(filePath) {
  return TEXT_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function normalizeLf(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function buildRedactor(sourceProjectPath) {
  const replacements = [];
  const addPathVariants = (rawPath, placeholder) => {
    if (!rawPath) return;
    const clean = stripWindowsVerbatimPrefix(resolve(rawPath));
    const variants = new Set([
      clean,
      clean.replace(/\\/g, '/'),
      clean.replace(/\//g, '\\'),
    ]);
    try {
      const real = tryRealpathNative(clean);
      variants.add(real);
      variants.add(real.replace(/\\/g, '/'));
      variants.add(real.replace(/\//g, '\\'));
    } catch {
      // Ignore
    }
    for (const v of variants) {
      if (v && v.length >= 4) {
        replacements.push({ needle: v, placeholder });
      }
    }
  };

  // Replace more specific project path before home directory
  if (sourceProjectPath) {
    addPathVariants(sourceProjectPath, '<SOURCE_PROJECT_ROOT>');
  }
  addPathVariants(homedir(), '<SOURCE_HOME>');

  // Sort descending by length to avoid partial prefix masking
  replacements.sort((a, b) => b.needle.length - a.needle.length);

  const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const compiledPaths = replacements.map(({ needle, placeholder }) => ({
    re: new RegExp(escapeRegex(needle), process.platform === 'win32' ? 'gi' : 'g'),
    placeholder,
  }));

  return function redactText(input) {
    if (typeof input !== 'string' || input.length === 0) return input;
    let out = input;
    for (const { re, placeholder } of compiledPaths) {
      out = out.replace(re, placeholder);
    }
    for (const re of SECRET_PATTERNS) {
      out = out.replace(re, (match, group1) => {
        if (typeof group1 === 'string' && /^bearer\s+/i.test(group1)) {
          return `${group1}[REDACTED]`;
        }
        return '[REDACTED]';
      });
    }
    return out;
  };
}

function redactDeep(value, redactText) {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, redactText));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactDeep(v, redactText);
    }
    return out;
  }
  return value;
}

function readAptFromSqlite(DatabaseSync, dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name)),
    );
    const schemaVersionRow = db.prepare('PRAGMA user_version').get();
    const schemaVersion = Number(schemaVersionRow?.user_version || 0);

    const coordinators = tables.has('coordinators')
      ? db.prepare('SELECT * FROM coordinators').all()
      : [];
    const tasks = tables.has('tasks') ? db.prepare('SELECT * FROM tasks').all() : [];
    const threads = tables.has('threads') ? db.prepare('SELECT * FROM threads').all() : [];
    const taskThreadLinks = tables.has('task_thread_links')
      ? db.prepare('SELECT * FROM task_thread_links ORDER BY sort_order ASC, linked_at ASC').all()
      : [];
    const decisions = tables.has('decisions')
      ? db.prepare('SELECT * FROM decisions').all()
      : [];
    const sequences = tables.has('sequences')
      ? db.prepare('SELECT * FROM sequences').all()
      : [];

    return {
      sourceKind: 'sqlite',
      schemaVersion,
      coordinators,
      tasks,
      threads,
      taskThreadLinks,
      decisions,
      sequences,
    };
  } finally {
    db.close();
  }
}

function readAptFromRegistryJson(registryPath) {
  const raw = safeJsonParse(readFileSync(registryPath, 'utf8'), {});
  const coordinators = [];
  if (raw.coordinators && typeof raw.coordinators === 'object') {
    for (const [scopeKey, c] of Object.entries(raw.coordinators)) {
      if (!c || typeof c !== 'object') continue;
      coordinators.push({
        scope_key: scopeKey,
        conversation_id: c.conversationId || '',
        project_id: c.projectId || '',
        project_name: c.projectName || '',
        workspace_path: c.workspacePath || '',
        repo_root: c.repoRoot || '',
        default_branch: c.defaultBranch || '',
        title: c.title || '',
        created_at: c.createdAt || '',
        updated_at: c.updatedAt || '',
      });
    }
  }

  const tasks = [];
  const taskThreadLinks = [];
  if (raw.tasks && typeof raw.tasks === 'object') {
    for (const [taskKey, t] of Object.entries(raw.tasks)) {
      if (!t || typeof t !== 'object') continue;
      tasks.push({
        task_key: taskKey,
        local_id: t.localId || t.id || '',
        project_seq: Number(t.projectSeq) || 0,
        workspace_key: t.workspaceKey || t.scopeKey || '',
        project_id: t.projectId || '',
        coordinator_id: t.coordinatorId || '',
        title: t.title || '',
        status: t.status || 'active',
        issue_ref: t.issueRef || '',
        summary: t.summary || '',
        created_at: t.createdAt || '',
        updated_at: t.updatedAt || '',
        completed_at: t.completedAt || '',
        archived_at: t.archivedAt || '',
        brief_path: t.briefPath || '',
        docs_json: JSON.stringify(Array.isArray(t.docs) ? t.docs : []),
        extra_json: JSON.stringify({
          ...(Array.isArray(t.labels) ? { labels: t.labels } : {}),
        }),
      });
      if (Array.isArray(t.threadIds)) {
        t.threadIds.forEach((tid, idx) => {
          if (typeof tid === 'string' && tid.trim()) {
            taskThreadLinks.push({
              thread_id: tid.trim(),
              task_key: taskKey,
              scope_key: t.workspaceKey || t.scopeKey || '',
              sort_order: idx,
              linked_at: t.updatedAt || t.createdAt || '',
            });
          }
        });
      }
    }
  }

  const threads = [];
  if (raw.threads && typeof raw.threads === 'object') {
    for (const [threadId, th] of Object.entries(raw.threads)) {
      if (!th || typeof th !== 'object') continue;
      threads.push({
        thread_id: threadId,
        local_id: th.localId || th.displayId || '',
        display_id: th.displayId || th.localId || '',
        project_seq: Number(th.projectSeq) || 0,
        workspace_key: th.workspaceKey || '',
        workspace_path: th.workspacePath || '',
        repo_root: th.repoRoot || '',
        project_id: th.projectId || '',
        coordinator_id: th.coordinatorId || '',
        conversation_id: th.conversationId || '',
        engine: th.engine || 'antigravity',
        thread_type: th.threadType || '',
        title: th.title || '',
        display_title: th.displayTitle || '',
        task_snippet: th.taskSnippet || '',
        task_prompt: th.taskPrompt || '',
        last_summary: th.lastSummary || '',
        completion_summary: th.completionSummary || '',
        branch: th.branch || '',
        base_ref: th.baseRef || '',
        worktree_path: th.worktreePath || '',
        archived: th.archived ? 1 : 0,
        archived_at: th.archivedAt || '',
        run_state: th.runState || '',
        bucket: th.bucket || '',
        model: th.model || '',
        resolved_model: th.resolvedModel || '',
        model_display_name: th.modelDisplayName || '',
        created_at: th.createdAt || '',
        updated_at: th.updatedAt || '',
        last_completed_at: th.lastCompletedAt || '',
      });
      if (typeof th.taskId === 'string' && th.taskId.trim()) {
        const alreadyLinked = taskThreadLinks.some((l) => l.thread_id === threadId);
        if (!alreadyLinked) {
          taskThreadLinks.push({
            thread_id: threadId,
            task_key: th.taskId.trim(),
            scope_key: th.workspaceKey || '',
            sort_order: 0,
            linked_at: th.updatedAt || th.createdAt || '',
          });
        }
      }
    }
  }

  const decisions = [];
  if (raw.decisions && typeof raw.decisions === 'object') {
    for (const [id, d] of Object.entries(raw.decisions)) {
      if (!d || typeof d !== 'object') continue;
      decisions.push({
        id: d.id || id,
        workspace_key: d.workspaceKey || '',
        project_id: d.projectId || '',
        coordinator_id: d.coordinatorId || '',
        thread_id: d.threadId || '',
        source: d.source || 'explicit',
        title: d.title || '',
        summary: d.summary || '',
        status: d.status || 'pending',
        options_json: JSON.stringify(Array.isArray(d.options) ? d.options : []),
        resolved_at: d.resolvedAt || '',
        resolved_option_id: d.resolvedOptionId || '',
        resolved_option_label: d.resolvedOptionLabel || '',
        resolved_custom_message: d.resolvedCustomMessage || '',
        dismissed_by: d.dismissedBy || '',
        created_at: d.createdAt || '',
        updated_at: d.updatedAt || '',
      });
    }
  }

  return {
    sourceKind: 'registry-json',
    schemaVersion: Number(raw.version || 0),
    coordinators,
    tasks,
    threads,
    taskThreadLinks,
    decisions,
    sequences: [],
  };
}

async function loadAptData(aptStateDir) {
  const dbPath = join(aptStateDir, 'apt.db');
  if (existsSync(dbPath)) {
    const { DatabaseSync } = await loadNodeSqlite();
    return readAptFromSqlite(DatabaseSync, dbPath);
  }
  const registryPath = join(aptStateDir, 'registry.json');
  if (existsSync(registryPath)) {
    return readAptFromRegistryJson(registryPath);
  }
  return {
    sourceKind: 'agents-only',
    schemaVersion: 0,
    coordinators: [],
    tasks: [],
    threads: [],
    taskThreadLinks: [],
    decisions: [],
    sequences: [],
  };
}

function listAptProjects(aptData) {
  const byScope = new Map();
  const ensure = (scopeKey) => {
    const norm = normalizePathForCompare(scopeKey) || String(scopeKey || '').trim();
    if (!norm) return null;
    if (!byScope.has(norm)) {
      byScope.set(norm, {
        scopeKey: String(scopeKey || ''),
        projectName: '',
        workspacePath: '',
        repoRoot: '',
        defaultBranch: '',
        tasks: 0,
        tasksArchived: 0,
        threads: 0,
        threadsArchived: 0,
        decisions: 0,
      });
    }
    return byScope.get(norm);
  };

  for (const c of aptData.coordinators) {
    const entry = ensure(c.scope_key || c.workspace_path || c.repo_root);
    if (!entry) continue;
    entry.scopeKey = c.scope_key || entry.scopeKey;
    entry.projectName = c.project_name || entry.projectName;
    entry.workspacePath = c.workspace_path || entry.workspacePath;
    entry.repoRoot = c.repo_root || entry.repoRoot;
    entry.defaultBranch = c.default_branch || entry.defaultBranch;
  }
  for (const t of aptData.tasks) {
    const entry = ensure(t.workspace_key);
    if (!entry) continue;
    entry.tasks += 1;
    if (String(t.status || '').toLowerCase() === 'archived') {
      entry.tasksArchived += 1;
    }
  }
  for (const th of aptData.threads) {
    const entry = ensure(th.workspace_key || th.workspace_path || th.repo_root);
    if (!entry) continue;
    entry.threads += 1;
    if (Number(th.archived) === 1 || String(th.bucket || '') === 'archived') {
      entry.threadsArchived += 1;
    }
  }
  for (const d of aptData.decisions) {
    const entry = ensure(d.workspace_key);
    if (!entry) continue;
    entry.decisions += 1;
  }

  return [...byScope.values()].sort((a, b) =>
    (a.projectName || a.scopeKey).localeCompare(b.projectName || b.scopeKey, 'en'),
  );
}

function buildScopeMatcher(aptData, targetProjectPath, explicitScopeKey) {
  const matchKeys = new Set();
  const projectIds = new Set();

  if (explicitScopeKey) {
    matchKeys.add(normalizePathForCompare(explicitScopeKey));
    matchKeys.add(String(explicitScopeKey).trim());
  }
  if (targetProjectPath) {
    const resolved = resolve(targetProjectPath);
    const real = tryRealpathNative(resolved);
    matchKeys.add(normalizePathForCompare(resolved));
    matchKeys.add(normalizePathForCompare(real));
  }

  let matchedCoordinator = null;
  for (const c of aptData.coordinators) {
    const candidates = [c.scope_key, c.workspace_path, c.repo_root]
      .map((v) => normalizePathForCompare(v))
      .filter(Boolean);
    const hit =
      candidates.some((k) => matchKeys.has(k)) ||
      (explicitScopeKey && c.project_id && `project:${c.project_id}` === explicitScopeKey);
    if (hit) {
      matchedCoordinator = c;
      for (const k of candidates) matchKeys.add(k);
      if (c.scope_key) matchKeys.add(String(c.scope_key).trim());
      if (c.project_id) {
        projectIds.add(String(c.project_id).trim());
        matchKeys.add(`project:${String(c.project_id).trim()}`);
      }
      break;
    }
  }

  const matchesRecord = (row) => {
    const keys = [row.workspace_key, row.scope_key, row.workspace_path, row.repo_root]
      .map((v) => normalizePathForCompare(v))
      .filter(Boolean);
    if (keys.some((k) => matchKeys.has(k))) return true;
    const rawWsKey = String(row.workspace_key || row.scope_key || '').trim();
    if (rawWsKey && matchKeys.has(rawWsKey)) return true;
    if (row.project_id && projectIds.has(String(row.project_id).trim())) return true;
    return false;
  };

  return { matchedCoordinator, matchesRecord, matchKeys };
}

function collectAgentsDirectory(sourceProjectPath, outAgentsDir, options) {
  const { redact, redactText } = options;
  const manifestFiles = [];
  const skippedSensitive = [];

  if (!sourceProjectPath) {
    return { manifestFiles, skippedSensitive, foundAgentsDir: false };
  }
  const canonicalProjectRoot = tryRealpathNative(sourceProjectPath);
  const agentsDir = join(canonicalProjectRoot, '.agents');
  if (!existsSync(agentsDir)) {
    return { manifestFiles, skippedSensitive, foundAgentsDir: false };
  }
  const agentsLst = lstatSync(agentsDir);
  if (agentsLst.isSymbolicLink() || !agentsLst.isDirectory()) {
    throw new Error(`Refusing symlink or non-directory ".agents" at "${agentsDir}".`);
  }
  const realAgentsDir = tryRealpathNative(agentsDir);

  const walk = (currentDir) => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name, 'en'),
    );
    for (const entry of entries) {
      const fullPath = join(currentDir, entry.name);
      let lst;
      try {
        lst = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        // Fail-closed: never follow symlinks out of .agents/
        continue;
      }
      if (lst.isDirectory()) {
        if (SKIPPED_DIR_NAMES.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (!lst.isFile()) continue;

      const relFromAgents = toPosixRel(relative(realAgentsDir, fullPath));
      if (shouldSkipAgentFile(entry.name)) {
        skippedSensitive.push(relFromAgents);
        continue;
      }
      if (lst.size > MAX_SINGLE_AGENT_FILE_BYTES) {
        throw new Error(
          `Refusing to export oversized file ".agents/${relFromAgents}" (${lst.size} bytes > ${MAX_SINGLE_AGENT_FILE_BYTES}).`,
        );
      }

      const rawBuf = readFileSync(fullPath);
      let outBuf = rawBuf;
      if (isTextFilePath(fullPath)) {
        let text = normalizeLf(rawBuf.toString('utf8'));
        if (redact) {
          text = redactText(text);
        }
        outBuf = Buffer.from(text, 'utf8');
      }

      const targetPath = join(outAgentsDir, ...relFromAgents.split('/'));
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, outBuf);
      manifestFiles.push({
        relativePath: `agents/${relFromAgents}`,
        sizeBytes: outBuf.length,
        sha256: sha256Buffer(outBuf),
      });
    }
  };

  walk(realAgentsDir);
  return { manifestFiles, skippedSensitive, foundAgentsDir: true };
}

function collectFallbackStateDossiers(tasks, aptStateDir, outAgentsDir, manifestFiles, options) {
  const { redact, redactText } = options;
  const existingRelSet = new Set(manifestFiles.map((f) => f.relativePath));
  const realStateDir = existsSync(aptStateDir) ? tryRealpathNative(aptStateDir) : '';
  if (!realStateDir) return 0;

  let copied = 0;
  for (const task of tasks) {
    const bp = String(task.briefPath || '').trim().replace(/\\/g, '/');
    if (!bp || !bp.startsWith('task-dossiers/')) continue;
    const localId = task.localId || (task.projectSeq > 0 ? `tsk-${String(task.projectSeq).padStart(3, '0')}` : '');
    if (!localId) continue;

    const targetRel = `agents/tasks/${localId}.md`;
    if (existingRelSet.has(targetRel)) continue;

    const srcAbs = resolve(realStateDir, bp);
    const relCheck = relative(realStateDir, srcAbs);
    if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) continue;
    if (!existsSync(srcAbs)) continue;

    const lst = lstatSync(srcAbs);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SINGLE_AGENT_FILE_BYTES) continue;

    let text = normalizeLf(readFileSync(srcAbs, 'utf8'));
    if (redact) {
      text = redactText(text);
    }
    const outBuf = Buffer.from(text, 'utf8');
    const dstAbs = join(outAgentsDir, 'tasks', `${localId}.md`);
    mkdirSync(dirname(dstAbs), { recursive: true });
    writeFileSync(dstAbs, outBuf);
    manifestFiles.push({
      relativePath: targetRel,
      sizeBytes: outBuf.length,
      sha256: sha256Buffer(outBuf),
    });
    existingRelSet.add(targetRel);
    copied += 1;
  }
  return copied;
}

async function main() {
  assertNodeRuntime();
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const aptStateDir = resolveDefaultAptStateDir(opts.aptStateDir);
  const aptData = await loadAptData(aptStateDir);

  if (opts.listProjects) {
    const projects = listAptProjects(aptData);
    process.stdout.write(`APT state dir: ${aptStateDir} (${aptData.sourceKind})\n`);
    if (projects.length === 0) {
      process.stdout.write('No projects found in APT state.\n');
      return;
    }
    for (const p of projects) {
      process.stdout.write(
        `- ${p.projectName || '(unnamed)'}\n` +
          `    scope_key: ${p.scopeKey}\n` +
          `    workspace: ${p.workspacePath || p.repoRoot || '(virtual project)'}\n` +
          `    counts: tasks=${p.tasks} (archived=${p.tasksArchived}), threads=${p.threads} (archived=${p.threadsArchived}), decisions=${p.decisions}\n`,
      );
    }
    return;
  }

  if (!opts.projectPath && !opts.scopeKey) {
    throw new Error('Either --project-path <path> or --scope-key <key> is required. Use --help for usage.');
  }
  if (!opts.outDir) {
    throw new Error('--out <dir> is required. Use --help for usage.');
  }

  let resolvedProjectPath = '';
  if (opts.projectPath) {
    resolvedProjectPath = tryRealpathNative(resolve(opts.projectPath));
    if (!existsSync(resolvedProjectPath) || !statSync(resolvedProjectPath).isDirectory()) {
      throw new Error(`Project path does not exist or is not a directory: "${resolvedProjectPath}"`);
    }
  }

  const outDir = resolve(opts.outDir);
  const outAgentsDir = join(outDir, 'agents');
  mkdirSync(outAgentsDir, { recursive: true });

  const { matchedCoordinator, matchesRecord } = buildScopeMatcher(
    aptData,
    resolvedProjectPath,
    opts.scopeKey,
  );

  // If only --scope-key was provided and coordinator has a workspace_path on disk, use it to collect .agents/
  if (!resolvedProjectPath && matchedCoordinator) {
    const candidate = matchedCoordinator.workspace_path || matchedCoordinator.repo_root;
    if (candidate && existsSync(candidate) && statSync(candidate).isDirectory()) {
      resolvedProjectPath = tryRealpathNative(candidate);
    }
  }

  const redactText = buildRedactor(resolvedProjectPath);

  // Filter and normalize tasks
  const scopedTasksRaw = aptData.tasks.filter(matchesRecord);
  let tasksSkippedArchived = 0;
  const scopedTasks = [];
  const taskKeySet = new Set();

  for (const row of scopedTasksRaw) {
    const status = String(row.status || 'active').trim().toLowerCase();
    if (!opts.includeArchived && status === 'archived') {
      tasksSkippedArchived += 1;
      continue;
    }
    const extra = safeJsonParse(row.extra_json, {});
    const docs = safeJsonParse(row.docs_json, []);
    const labels = Array.isArray(extra?.labels)
      ? extra.labels.filter((l) => typeof l === 'string' && l.trim().length > 0).map((l) => l.trim())
      : [];
    const localId =
      String(row.local_id || '').trim() ||
      (Number(row.project_seq) > 0
        ? `tsk-${String(Number(row.project_seq)).padStart(3, '0')}`
        : '');
    taskKeySet.add(String(row.task_key));
    scopedTasks.push({
      taskKey: String(row.task_key || ''),
      localId,
      projectSeq: Number(row.project_seq) || parseSeqNumber('tsk', localId),
      title: String(row.title || localId || 'Untitled Task'),
      status,
      issueRef: String(row.issue_ref || '').trim() || null,
      summary: String(row.summary || ''),
      labels,
      briefPath: String(row.brief_path || '').trim(),
      docs: Array.isArray(docs) ? docs : [],
      createdAt: String(row.created_at || ''),
      updatedAt: String(row.updated_at || ''),
      completedAt: String(row.completed_at || '') || null,
      archivedAt: String(row.archived_at || '') || null,
    });
  }

  // Filter and normalize threads
  const scopedThreadsRaw = aptData.threads.filter(matchesRecord);
  let threadsSkippedArchived = 0;
  const scopedThreads = [];
  const includedThreadIdSet = new Set();

  for (const row of scopedThreadsRaw) {
    const isArchived =
      Number(row.archived) === 1 || String(row.bucket || '').trim().toLowerCase() === 'archived';
    if (!opts.includeArchived && isArchived) {
      threadsSkippedArchived += 1;
      continue;
    }
    const localId =
      String(row.local_id || row.display_id || '').trim() ||
      (Number(row.project_seq) > 0
        ? `thr-${String(Number(row.project_seq)).padStart(3, '0')}`
        : '');
    const threadId = String(row.thread_id || localId);
    includedThreadIdSet.add(threadId);
    scopedThreads.push({
      threadId,
      localId,
      displayId: String(row.display_id || localId),
      projectSeq: Number(row.project_seq) || parseSeqNumber('thr', localId),
      engine: String(row.engine || 'antigravity').trim().toLowerCase(),
      threadType: String(row.thread_type || '').trim().toLowerCase(),
      title: String(row.title || row.display_title || localId || 'Untitled Thread'),
      displayTitle: String(row.display_title || ''),
      taskSnippet: String(row.task_snippet || ''),
      taskPrompt: String(row.task_prompt || ''),
      lastSummary: String(row.last_summary || ''),
      completionSummary: String(row.completion_summary || ''),
      branch: String(row.branch || ''),
      baseRef: String(row.base_ref || ''),
      worktreePath: opts.redact && row.worktree_path ? '<REDACTED_WORKTREE_PATH>' : String(row.worktree_path || ''),
      archived: isArchived,
      archivedAt: String(row.archived_at || '') || null,
      runState: String(row.run_state || ''),
      bucket: String(row.bucket || ''),
      model: String(row.model || ''),
      resolvedModel: String(row.resolved_model || ''),
      modelDisplayName: String(row.model_display_name || ''),
      createdAt: String(row.created_at || ''),
      updatedAt: String(row.updated_at || ''),
      lastCompletedAt: String(row.last_completed_at || '') || null,
    });
  }

  // Filter task-thread links belonging to exported tasks & threads
  const scopedLinks = aptData.taskThreadLinks
    .filter(
      (l) =>
        taskKeySet.has(String(l.task_key)) && includedThreadIdSet.has(String(l.thread_id)),
    )
    .map((l) => ({
      threadId: String(l.thread_id),
      taskKey: String(l.task_key),
      sortOrder: Number(l.sort_order) || 0,
      linkedAt: String(l.linked_at || ''),
    }));

  // Build quick threadIds per task & taskKey per thread
  const taskKeyToThreadIds = new Map();
  const threadIdToTaskKey = new Map();
  for (const link of scopedLinks) {
    if (!taskKeyToThreadIds.has(link.taskKey)) {
      taskKeyToThreadIds.set(link.taskKey, []);
    }
    taskKeyToThreadIds.get(link.taskKey).push(link.threadId);
    threadIdToTaskKey.set(link.threadId, link.taskKey);
  }
  for (const t of scopedTasks) {
    t.threadIds = taskKeyToThreadIds.get(t.taskKey) || [];
  }
  for (const th of scopedThreads) {
    th.taskKey = threadIdToTaskKey.get(th.threadId) || null;
  }

  // Filter and normalize decisions
  const scopedDecisionsRaw = aptData.decisions.filter(matchesRecord);
  let decisionsSkippedDismissed = 0;
  const scopedDecisions = [];

  for (const row of scopedDecisionsRaw) {
    const status = String(row.status || 'pending').trim().toLowerCase();
    if (!opts.includeArchived && status === 'dismissed') {
      decisionsSkippedDismissed += 1;
      continue;
    }
    const rawOptions = safeJsonParse(row.options_json, []);
    const options = Array.isArray(rawOptions)
      ? rawOptions
          .filter((o) => o && typeof o === 'object')
          .map((o, idx) => ({
            id: String(o.id || `opt-${idx + 1}`).trim(),
            label: String(o.label || o.title || `Option ${idx + 1}`).trim(),
            description:
              typeof o.description === 'string' && o.description.trim()
                ? o.description.trim()
                : typeof o.message === 'string' && o.message.trim()
                  ? o.message.trim().slice(0, 400)
                  : undefined,
            recommended: o.recommended === true || o.style === 'primary' ? true : undefined,
          }))
      : [];

    scopedDecisions.push({
      id: String(row.id || ''),
      threadId: String(row.thread_id || '').trim() || null,
      source: String(row.source || 'explicit'),
      title: String(row.title || 'Untitled Decision'),
      summary: String(row.summary || ''),
      status,
      options,
      resolvedAt: String(row.resolved_at || '') || null,
      resolvedOptionId: String(row.resolved_option_id || '').trim() || null,
      resolvedOptionLabel: String(row.resolved_option_label || '').trim() || null,
      resolvedCustomMessage: String(row.resolved_custom_message || '').trim() || null,
      dismissedBy: String(row.dismissed_by || '').trim() || null,
      createdAt: String(row.created_at || ''),
      updatedAt: String(row.updated_at || ''),
    });
  }

  // Compute max sequence numbers across ALL records of this project (including skipped archived ones)
  let maxTaskSeq = 0;
  for (const row of scopedTasksRaw) {
    maxTaskSeq = Math.max(
      maxTaskSeq,
      Number(row.project_seq) || 0,
      parseSeqNumber('tsk', row.local_id),
    );
  }
  let maxThreadSeq = 0;
  for (const row of scopedThreadsRaw) {
    maxThreadSeq = Math.max(
      maxThreadSeq,
      Number(row.project_seq) || 0,
      parseSeqNumber('thr', row.local_id || row.display_id),
    );
  }
  let maxDecisionSeq = 0;
  for (const row of scopedDecisionsRaw) {
    maxDecisionSeq = Math.max(maxDecisionSeq, parseSeqNumber('dec', row.id));
  }

  // Collect `.agents/` files and any fallback APT state task dossiers
  const { manifestFiles, skippedSensitive, foundAgentsDir } = collectAgentsDirectory(
    resolvedProjectPath,
    outAgentsDir,
    { redact: opts.redact, redactText },
  );
  const fallbackDossiersCopied = collectFallbackStateDossiers(
    scopedTasks,
    aptStateDir,
    outAgentsDir,
    manifestFiles,
    { redact: opts.redact, redactText },
  );
  manifestFiles.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'en'));

  const projectName =
    String(matchedCoordinator?.project_name || '').trim() ||
    (resolvedProjectPath ? basename(resolvedProjectPath) : '') ||
    opts.scopeKey ||
    'migrated-project';

  const isGitRepo = Boolean(resolvedProjectPath && existsSync(join(resolvedProjectPath, '.git')));
  const defaultBranch = String(matchedCoordinator?.default_branch || '').trim() || 'main';

  let aptStatePayload = {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    coordinator: matchedCoordinator
      ? {
          projectName,
          title: String(matchedCoordinator.title || `${projectName} Coordinator`),
          defaultBranch,
          createdAt: String(matchedCoordinator.created_at || ''),
          updatedAt: String(matchedCoordinator.updated_at || ''),
        }
      : {
          projectName,
          title: `${projectName} Coordinator`,
          defaultBranch,
          createdAt: '',
          updatedAt: '',
        },
    tasks: scopedTasks,
    threads: scopedThreads,
    taskThreadLinks: scopedLinks,
    decisions: scopedDecisions,
    sequences: {
      maxTaskSeq,
      maxThreadSeq,
      maxDecisionSeq,
    },
  };

  if (opts.redact) {
    aptStatePayload = redactDeep(aptStatePayload, redactText);
  }

  const aptStateText = `${JSON.stringify(aptStatePayload, null, 2)}\n`;
  const aptStateBuf = Buffer.from(aptStateText, 'utf8');
  writeFileSync(join(outDir, 'apt-state.json'), aptStateBuf);
  const aptStateSha256 = sha256Buffer(aptStateBuf);

  const manifest = {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    format: BUNDLE_FORMAT,
    exportedAt: new Date().toISOString(),
    nodeVersion: process.versions.node,
    sourcePlatform: process.platform,
    options: {
      includeArchived: opts.includeArchived,
      redacted: opts.redact,
    },
    source: {
      projectName,
      projectPath: opts.redact
        ? resolvedProjectPath
          ? '<SOURCE_PROJECT_ROOT>'
          : ''
        : resolvedProjectPath,
      scopeKey: opts.redact
        ? matchedCoordinator?.scope_key
          ? '<REDACTED_SCOPE_KEY>'
          : ''
        : String(matchedCoordinator?.scope_key || opts.scopeKey || ''),
      defaultBranch,
      isGitRepo,
      foundAgentsDir,
      aptSourceKind: aptData.sourceKind,
      aptSchemaVersion: aptData.schemaVersion,
    },
    counts: {
      tasks: scopedTasks.length,
      tasksSkippedArchived,
      threads: scopedThreads.length,
      threadsSkippedArchived,
      decisions: scopedDecisions.length,
      decisionsSkippedDismissed,
      taskThreadLinks: scopedLinks.length,
      agentFiles: manifestFiles.length,
      fallbackDossiersCopied,
      skippedSensitiveFiles: skippedSensitive.length,
    },
    integrity: {
      algorithm: 'sha256',
      aptStateSha256,
      files: manifestFiles,
    },
  };

  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(join(outDir, 'manifest.json'), Buffer.from(manifestText, 'utf8'));

  process.stdout.write(
    [
      '=== APT Project Export Complete ===',
      `Project:         ${projectName}`,
      `APT Source:      ${aptData.sourceKind} (${aptStateDir})`,
      `Output Bundle:   ${outDir}`,
      `Redacted:        ${opts.redact ? 'yes' : 'no'}`,
      `IncludeArchived: ${opts.includeArchived ? 'yes' : 'no'}`,
      `Exported:        tasks=${scopedTasks.length}, threads=${scopedThreads.length}, decisions=${scopedDecisions.length}, links=${scopedLinks.length}, agentFiles=${manifestFiles.length}`,
      ...(tasksSkippedArchived > 0 || threadsSkippedArchived > 0 || decisionsSkippedDismissed > 0
        ? [
            `Skipped:         archivedTasks=${tasksSkippedArchived}, archivedThreads=${threadsSkippedArchived}, dismissedDecisions=${decisionsSkippedDismissed} (pass --include-archived to include)`,
          ]
        : []),
      ...(skippedSensitive.length > 0
        ? [`Filtered Secret: ${skippedSensitive.length} file(s) omitted from .agents/`]
        : []),
      `Integrity:       apt-state.json sha256=${aptStateSha256.slice(0, 16)}... (${manifestFiles.length} agent files hashed)`,
      '',
    ].join('\n'),
  );
}

main().catch((err) => {
  process.stderr.write(`[export-apt-project] ERROR: ${err?.message || String(err)}\n`);
  process.exitCode = 1;
});
