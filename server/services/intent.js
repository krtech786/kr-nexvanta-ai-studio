/**
 * Shared intent parsing for the offline demo provider and agent acceptance checks.
 *
 * Only an EXPLICIT workspace-relative filename is ever used. No filename is invented or
 * substituted (NOTES.md or otherwise), and no absolute/traversing path is accepted here.
 * The authoritative validation still happens in security.safeJoin() at write time.
 */
import path from 'node:path';

export const BLOCKED_READ_ONLY_POLICY = 'BLOCKED_READ_ONLY_POLICY';
export const WORKSPACE_UNAVAILABLE = 'WORKSPACE_UNAVAILABLE';
export const SHELL_COMMANDS_DISABLED = 'SHELL_COMMANDS_DISABLED';

const FILE_EXT = /\.(txt|md|markdown|js|jsx|ts|tsx|json|jsonc|css|scss|html|htm|yml|yaml|py|sh|c|cc|cpp|h|hpp|java|go|rs|sql|csv|xml|toml|ini|env|log|conf|properties)\b/i;
// Single source of truth for write-capable verbs. Guard detection, negation stripping and
// affirmative-write detection must all use this same lexicon so a verb (for example
// commit/push) can never be write-detected while remaining invisible to negation handling.
const WRITE_VERB_FORMS = [
  'create', 'creates', 'write', 'writes', 'writing', 'written', 'save', 'saves',
  'generate', 'generates', 'add', 'adds', 'make', 'makes', 'update', 'updates', 'updated',
  'edit', 'edits', 'overwrite', 'overwrites', 'modify', 'modifies', 'change', 'changes',
  'fix', 'fixes', 'implement', 'implements', 'refactor', 'refactors', 'rename', 'renames',
  'delete', 'deletes', 'remove', 'removes', 'append', 'appends', 'patch', 'patches',
  'build', 'builds', 'deploy', 'deploys', 'publish', 'publishes', 'commit', 'commits',
  'push', 'pushes',
  'produce', 'produces', 'producing', 'produced',
  'craft', 'crafts', 'crafting', 'crafted',
  'author', 'authors', 'authoring', 'authored',
  'compose', 'composes', 'composing', 'composed',
];
const WRITE_VERB_PATTERN = WRITE_VERB_FORMS.join('|');
const WRITE_VERBS = new RegExp(`\\b(?:${WRITE_VERB_PATTERN})\\b`, 'i');
const READ_VERBS = /\b(read|reads|inspect|inspects|inspection|search|find|locate|show|display|analyze|analyses|analyse|compare|compares|verify|verifies|check|checks|list|lists|listing|listings|enumerate|enumerates|outline|outlines|examine|examines|review|reviews|audit|audits|summarize|summarise|explain|investigate|explore)\b/i;
const WORKSPACE_LISTING_INTENT = /\b(?:workspace|project|directory|folder|repo(?:sitory)?)\s+(?:file\s+)?(?:contents?|entries|structure|tree|listing|overview|summary|files?)\b|\b(?:files?|entries|contents?)\s+(?:in|under|of)\s+(?:this\s+|the\s+|current\s+|my\s+)?(?:workspace|project|directory|folder|repo(?:sitory)?)\b|\b(?:directory|folder)\s+(?:contents?|listing|structure)\b|\bfile\s+listing\b|\bproject\s+structure\b|\bwhat\b[^.;\n]*\b(?:files?|entries|contents?|structure)\b[^.;\n]*\b(?:workspace|project|directory|folder|repo(?:sitory)?)\b|\bwhat\s+(?:is\s+)?(?:in|under)\s+(?:this|the|current)\s+(?:workspace|project|directory|folder)\b|\b(?:enumerate|outline|map)\b[^.;\n]*\b(?:workspace|project|files?|directory|folder)\b|\bgive\s+(?:me\s+)?(?:a\s+)?(?:tree|listing|overview)\b/i;
const VERIFY_VERBS = /\b(verify|verifies|check|checks|confirm|confirms|validate|validates|test|tests|read|reads|list|lists|inspect|inspects|review|reviews)\b/i;
// A conversational directive whose deliverable is the reply itself, not a workspace artifact.
const RESPONSE_ONLY = /^\s*(?:please\s+)?(?:(?:just|only)\s+)?(?:reply|respond|answer|say|state|output|return)\b[^.;\n]*\b(?:exactly|verbatim|precisely|only|just|with)\b/i;
// An explicit user rule against shell execution is stronger than the generic read-only policy:
// even safe commands such as ls/cat must never be run in that session.
const NO_SHELL = /\b(?:do\s*[-‐]?\s*not|don['’]t|never)\s+(?:execute|run|use|invoke|call)\s+(?:any\s+)?(?:shell|terminal|cli|command(?:s)?)\b|\bno\s+shell\s+commands?\b/i;
const EXPLICIT_READ_ONLY = new RegExp(`\\b(read[-\\s]?only|readonly|without\\s+(?:making\\s+)?(?:any\\s+)?(?:changes?|modifications?|edits?|writes?)|without\\s+(?:modifying|editing|creating|writing|changing|updating|deleting|removing)|do\\s*[-‐]?\\s*not\\s+(?:${WRITE_VERB_PATTERN})|don['’]t\\s*(?:${WRITE_VERB_PATTERN})|never\\s+(?:${WRITE_VERB_PATTERN})|no\\s+(?:changes?|modifications?)|analysis\\s+only|inspect(?:ion)?\\s+only)\\b`, 'i');
const EXPLICIT_READ_ONLY_GUARD = new RegExp(`(?:\\bdo\\s*[-‐]?\\s*not\\s+(?:${WRITE_VERB_PATTERN})\\b|\\bdon['’]t\\s*(?:${WRITE_VERB_PATTERN})\\b|\\bnever\\s+(?:${WRITE_VERB_PATTERN})\\b|\\bwithout\\s+(?:making\\s+)?(?:any\\s+)?(?:changes?|modifications?|edits?|writes?)\\b|\\bwithout\\s+(?:modifying|editing|creating|writing|changing|updating|deleting|removing)\\b|\\bno\\s+(?:changes?|modifications?)\\b|\\b(?:audit|analysis|inspection|review)\\s+only\\b|(?:^|[.;:\\n]\\s*)(?:please\\s+)?(?:do\\s+a\\s+)?read[-\\s]?only\\b|\\bread[-\\s]?only\\s+(?:audit|analysis|inspection|review)\\b)`, 'i');
const INTERNAL = new Set(['.git', '.nexvanta', 'node_modules']);

/** Validate a workspace-relative path without needing a workspace root. */
export function isValidRelativePath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false;
  if (value.includes('\0') || value.includes('\\') || /\s/.test(value)) return false;
  if (path.isAbsolute(value) || value.startsWith('/')) return false;
  const segments = value.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..' || s.trim() !== s)) return false;
  if (segments.some((s) => INTERNAL.has(s.toLowerCase()))) return false;
  return true;
}

/** Normalize a validated path to a stable workspace-relative form. */
export function normalizeRelativePath(value) {
  return path.posix.normalize(value).replace(/^\.\//, '');
}

/**
 * Return the exact filename requested in `text`, or null. Quoted filenames win; otherwise
 * the first token with a known source/text-file extension is used.
 */
export function extractExplicitPath(text) {
  if (typeof text !== 'string') return null;
  const quoted = text.match(/["'`]([^"'`\n]{1,300})["'`]/g) || [];
  for (const raw of quoted) {
    const candidate = raw.slice(1, -1).trim();
    if (isValidRelativePath(candidate) && FILE_EXT.test(candidate)) return normalizeRelativePath(candidate);
  }
  const bare = text.match(/[A-Za-z0-9][A-Za-z0-9._\-\/]*\.[A-Za-z0-9]+/g) || [];
  for (const candidate of bare) {
    if (isValidRelativePath(candidate) && FILE_EXT.test(candidate)) return normalizeRelativePath(candidate);
  }
  return null;
}

/**
 * Return the literal text a reply-only request must emit. This is never treated as a
 * workspace path: response-only goals have no file artifact to create or modify.
 */
export function extractExactResponse(text) {
  const raw = String(text || '');
  const quoted = raw.match(/["'`]([^"'`\n]{1,500})["'`]/);
  if (quoted) return quoted[1].trim();
  const directive = raw.match(/\b(?:reply|respond|answer|say|state|output|return)\b[^:.\n]*\b(?:exactly|verbatim|precisely|only|just|with)\b\s*:?\s*(.+)$/i);
  if (directive) return String(directive[1]).trim().replace(/[.;]+$/, '');
  const exact = raw.match(/^\s*(?:exactly|verbatim|precisely|only|just)\s+(.+)$/i);
  if (exact) return String(exact[1]).trim().replace(/[.;]+$/, '');
  return null;
}

/** True when the instructions ask for a write/save/create operation. */
export function hasWriteIntent(text) {
  return typeof text === 'string' && WRITE_VERBS.test(affirmativeText(text));
}

/** True when the instructions ask to check/verify/read something (and not to write it). */
export function hasVerifyIntent(text) {
  return typeof text === 'string' && VERIFY_VERBS.test(text) && !hasWriteIntent(text);
}

/** True for workspace/project inspection requests whose deliverable is a listing/structure. */
export function hasWorkspaceListingIntent(text) {
  return typeof text === 'string' && WORKSPACE_LISTING_INTENT.test(text);
}

/**
 * True when the goal asks whether a named file exists and explicitly allows the file to be
 * missing. Such a goal must not be treated as an assertion that the file is present.
 */
export function hasConditionalFilePresenceIntent(text) {
  if (typeof text !== 'string') return false;
  return /\b(?:check|checks|checking|determine|determines|confirm|confirms|verify|verifies|see|report)\s+(?:whether|if)\b/i.test(text)
    || /\bif\s+[^\n.;]{0,160}\b(?:exists|is present|is available)\b/i.test(text)
    || /\b(?:report|state|say|mention)\s+(?:that\s+)?(?:the\s+)?(?:file\s+)?[^\n.;]{0,120}\b(?:missing|absent|not present|does not exist|doesn't exist)\b/i.test(text);
}

function stripNegatedWriteClauses(text) {
  const negation = `(?:do\\s*[-‐]?\\s*not|don['’]t|never|without)\\s+(?:any\\s+|the\\s+)?`;
  const verbPhrase = `(?:${WRITE_VERB_PATTERN})\\b[^,.;\\n]*`;
  return String(text || '')
    // Oxford-style series of >=3 verb phrases ending in or/and:
    // "do not create files, edit files, or delete files" — one negation scopes the series.
    .replace(new RegExp(`\\b${negation}${verbPhrase}(?:,\\s*${verbPhrase}){1,},?\\s*(?:or|and)\\s+${verbPhrase}`, 'gi'), ' ')
    // Bare-verb series sharing one trailing object:
    // "do not create, edit, delete, or modify any files" — the first verb is bare (comma
    // immediately follows it), unlike a separate objective after its own object phrase.
    .replace(new RegExp(`\\b${negation}(?:${WRITE_VERB_PATTERN})\\b(?:\\s*,\\s*(?:(?:or|and)\\s+)?(?:${WRITE_VERB_PATTERN})\\b)+[^.;,\\n]*`, 'gi'), ' ')
    // Single negated verb phrase. Stops at commas so a genuinely separate affirmative
    // clause after a comma ("do not edit README.md, create summary.md") stays detected.
    .replace(new RegExp(`\\b${negation}(?:\\w+\\s+){0,2}?(?:${WRITE_VERB_PATTERN})\\b[^.;,\\n]*`, 'gi'), ' ')
    .replace(/\bwithout\s+(?:making\s+)?(?:any\s+)?(?:changes?|modifications?|edits?|writes?)\b/gi, ' ');
}

function normalizeListingIdioms(text) {
  // "Make/generate a list/overview" describes an in-chat listing deliverable, not a file
  // write, unless the request also names an output action/target below.
  return String(text || '')
    .replace(/\b(?:make|create|generate|produce)\s+(?:a|an|the)\s+(?:workspace\s+|project\s+)?(?:list|listing|tree|overview)\b/gi, 'list workspace')
    .replace(/\b(?:make|create|generate|produce)\s+(?:a|an|the)\s+summary\s+of\s+(?:the\s+)?(?:workspace|project|files?)\b/gi, 'summarize workspace');
}

function normalizeNounUsages(text) {
  // "build" is also a noun in inspection goals ("identify the build system"). Keep it from
  // being mistaken for the implementation verb while leaving "Build app.js" untouched.
  return String(text || '').replace(
    /\bbuild\s+(?:system|systems|tool(?:s|chain)?|pipeline|configuration|config|script(?:s)?|process|setup|environment|workflow|artifact(?:s)?|output(?:s)?|target(?:s)?|step(?:s)?|order)\b/gi,
    'build_descriptor',
  );
}

function affirmativeText(text) {
  return normalizeNounUsages(normalizeListingIdioms(stripNegatedWriteClauses(text)));
}

function splitIntentClauses(text) {
  return String(text || '')
    .split(/[\n;]+|(?<=\.)\s+|\bthen\b|\band\s+then\b|\band\b/i)
    .map((clause) => clause.trim())
    .filter(Boolean);
}

/**
 * Deterministically classify a request by its primary objective.
 *
 * - An explicit read-only guard ("READ-ONLY AUDIT ONLY", "DO NOT EDIT", "without modifying")
 *   makes the request readonly, unless a separate implementation objective appears in a later
 *   clause, in which case it is mixed and remains restricted.
 * - Without such a guard, an affirmative implementation verb makes the request WRITE even when
 *   supporting words such as inspect/verify/test/preserve/report also appear. Those words are
 *   treated as prerequisites or verification steps for the implementation, not as a separate
 *   read-only objective.
 * - Pure inspection/listing language with no affirmative write verb is readonly.
 * - Ambiguous requests retain the existing autonomous/write behavior.
 */
export function classifyIntent(text) {
  const raw = String(text || '');
  const clauses = splitIntentClauses(raw);
  const guardIndex = clauses.findIndex((clause) => EXPLICIT_READ_ONLY_GUARD.test(clause));

  if (guardIndex >= 0) {
    const writeClauseIndexes = clauses
      .map((clause, index) => (WRITE_VERBS.test(affirmativeText(clause)) ? index : -1))
      .filter((index) => index >= 0);
    if (writeClauseIndexes.length === 0) return 'readonly';
    const firstWriteIndex = writeClauseIndexes[0];
    if (firstWriteIndex > guardIndex) return 'mixed';
    if (firstWriteIndex < guardIndex) return 'write';
    const clause = clauses[firstWriteIndex];
    const guardPosition = clause.search(EXPLICIT_READ_ONLY_GUARD);
    const writePosition = affirmativeText(clause).search(WRITE_VERBS);
    return writePosition >= 0 && writePosition < guardPosition ? 'write' : 'mixed';
  }

  const affirmative = affirmativeText(raw);
  // "Reply exactly: X" is a conversational deliverable. It must not be treated as an
  // implementation request merely because the fallback for ambiguous goals was write.
  if (RESPONSE_ONLY.test(raw) && !WRITE_VERBS.test(affirmative)) return 'response';
  if (WRITE_VERBS.test(affirmative)) return 'write';
  const read = EXPLICIT_READ_ONLY.test(raw) || hasWorkspaceListingIntent(affirmative) || READ_VERBS.test(affirmative);
  return read ? 'readonly' : 'write';
}

export function isReadOnlyRequest(text) {
  return classifyIntent(text) === 'readonly';
}

export function normalizeRequestedMode(mode) {
  return String(mode || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
}

/**
 * Resolve the authoritative execution mode from a requested/session mode plus the goal.
 * Read-only and mixed requests are restricted; an explicit read-only mode restricts even a
 * write-shaped goal.
 */
export function resolveExecutionMode({ mode = '', goal = '' } = {}) {
  const requestedMode = normalizeRequestedMode(mode);
  const intentKind = classifyIntent(goal);
  const noShell = NO_SHELL.test(goal);
  if (['readonly', 'read_only', 'mixed', 'response'].includes(requestedMode)) {
    const kind = requestedMode === 'response' || intentKind === 'response' ? 'response'
      : requestedMode === 'mixed' || intentKind === 'mixed' ? 'mixed'
        : 'readonly';
    return { kind, restricted: true, requestedMode, noShell };
  }
  if (intentKind === 'readonly' || intentKind === 'mixed' || intentKind === 'response') {
    return { kind: intentKind, restricted: true, requestedMode: requestedMode || 'autonomous', noShell };
  }
  return { kind: intentKind, restricted: false, requestedMode: requestedMode || 'autonomous', noShell };
}

const SAFE_READ_ONLY_COMMANDS = new Set([
  'basename', 'cat', 'cmp', 'cut', 'date', 'df', 'diff', 'dirname', 'du', 'echo', 'false', 'file',
  'find', 'grep', 'head', 'hostname', 'id', 'jq', 'ls', 'md5sum', 'printf', 'pwd', 'readlink',
  'realpath', 'rg', 'sha256sum', 'shasum', 'sort', 'stat', 'tail', 'test', 'tree', 'true', 'uniq',
  'wc', 'which', 'whoami',
]);
const SAFE_GIT_SUBCOMMANDS = new Set(['blame', 'branch', 'diff', 'grep', 'log', 'ls-files', 'rev-parse', 'show', 'status']);

function tokenizeShell(command) {
  const segments = [];
  let tokens = [];
  let token = '';
  let hasToken = false;
  let quote = null;

  const pushToken = () => {
    if (hasToken || token.length > 0) tokens.push(token);
    token = '';
    hasToken = false;
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    const next = command[i + 1] || '';
    if (quote) {
      if (
        (quote === '\"' && ch === '$' && next === '(')
        || (quote === '\"' && ch === '`')
      ) return null;
      if (ch === quote) quote = null;
      else {
        if (quote === '\"' && ch === '\\' && next) { token += next; i += 1; }
        else token += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '\\') {
      if (next) { token += next; i += 1; }
      hasToken = true;
      continue;
    }
    if (ch === '\'' || ch === '\"') { quote = ch; hasToken = true; continue; }
    if (ch === '$' && next === '(') return null;
    if (ch === '`') return null;
    if ((ch === '<' || ch === '>') && (next === '(')) return null;
    if (/\s/.test(ch)) { pushToken(); continue; }
    if (ch === ';' || ch === '\n') { pushSegment(); continue; }
    if (ch === '|' && next === '|') { pushSegment(); i += 1; continue; }
    if (ch === '|' ) { pushSegment(); continue; }
    if (ch === '&' && next === '&') { pushSegment(); i += 1; continue; }
    if (ch === '&') return null;
    if (ch === '>' || ch === '<') {
      pushToken();
      let operator = ch;
      if (command[i + 1] === ch && ch === '>') { operator = '>>'; i += 1; }
      else if (command[i + 1] === '&') { operator += '&'; i += 1; }
      tokens.push(`\0${operator}`);
      hasToken = false;
      continue;
    }
    token += ch;
    hasToken = true;
  }
  if (quote) return null;
  pushSegment();
  return segments;
}

function readOnlySegmentIsSafe(segment) {
  const args = [];
  for (let i = 0; i < segment.length; i += 1) {
    const token = segment[i];
    if (/^\d+$/.test(token) && segment[i + 1]?.startsWith('\0')) continue;
    if (token.startsWith('\0>') || token.startsWith('\0>>')) {
      const target = segment[i + 1];
      if (!target || !['/dev/null', '1', '2'].includes(target)) return false;
      i += 1;
      continue;
    }
    if (token.startsWith('\0>&')) {
      const target = segment[i + 1];
      if (!target || !['/dev/null', '0', '1', '2'].includes(target)) return false;
      i += 1;
      continue;
    }
    if (token.startsWith('\0<')) {
      if (!segment[i + 1]) return false;
      i += 1;
      continue;
    }
    if (token === '&') return false;
    args.push(token);
  }
  if (args.length === 0) return false;
  // Drop purely numeric file descriptor tokens left by forms such as 2>/dev/null.
  while (args.length > 1 && /^\d+$/.test(args[0])) args.shift();
  if (args[0] === '!') args.shift();
  if (args.length === 0) return false;
  if (args[0].includes('=')) return false;

  if (args[0] === 'command') {
    if (args[1] === '-v') return args.length >= 3;
    args.shift();
    if (args.length === 0) return false;
  }
  if (args[0] === 'env') return false;

  const command = args[0].split('/').pop();
  const commandArgs = args.slice(1);
  if (command === 'git') {
    const subcommand = commandArgs[0];
    if (!SAFE_GIT_SUBCOMMANDS.has(subcommand)) return false;
    if (commandArgs.some((arg) => arg === '--output' || arg.startsWith('--output='))) return false;
    if (subcommand === 'branch') {
      return commandArgs.length === 1 || commandArgs.slice(1).every((arg) => ['-a', '--all', '-l', '--list', '--show-current'].includes(arg));
    }
    return true;
  }
  if (command === 'find') {
    return !commandArgs.some((arg) => ['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprint0', '-fprintf', '-fls'].includes(arg) || arg.startsWith('-exec') || arg.startsWith('-fprint') || arg.startsWith('-fprintf'));
  }
  if (command === 'rg') {
    return !commandArgs.some((arg) => arg === '--pre' || arg.startsWith('--pre='));
  }
  if (command === 'diff') return !commandArgs.some((arg) => arg === '--to-file' || arg.startsWith('--to-file='));
  if (command === 'sort' || command === 'tree') {
    return !commandArgs.some((arg) => arg === '-o' || arg.startsWith('--output') || arg.startsWith('-o'));
  }
  if (command === 'date') return !commandArgs.some((arg) => arg === '-s' || arg.startsWith('--set'));
  if (command === 'hostname') return !commandArgs.some((arg) => arg === '-F' || arg === '--file' || !arg.startsWith('-'));
  if (command === '[') return SAFE_READ_ONLY_COMMANDS.has(command) || command === '[';
  return SAFE_READ_ONLY_COMMANDS.has(command);
}

/**
 * Conservative shell-command check for READ_ONLY sessions. Only a small allow-list of
 * observational commands is permitted; unknown commands, substitutions, backgrounding, output
 * redirection (except /dev/null), interpreters, package/build tools and state-changing Git
 * commands are all rejected.
 */
export function isSafeReadOnlyCommand(command) {
  if (typeof command !== 'string' || command.trim().length === 0 || command.length > 4000) return false;
  const segments = tokenizeShell(command);
  return Boolean(segments?.length) && segments.every(readOnlySegmentIsSafe);
}

export function commandMayModifyState(command) {
  return !isSafeReadOnlyCommand(command);
}

/**
 * Derive acceptance criteria from the current task instructions and the overall goal.
 * Returns [] when the task has no explicit file requirement.
 */
export function acceptanceCriteria({ title = '', prompt = '', goal = '', executionMode = '', discoveredTarget = null, discoveredAmbiguous = false, discoveredCandidates = [], targetExisted = null, targetHashBefore = null, semantic = null } = {}) {
  const instructions = `${title} ${prompt}`;
  const phase = (String(title).match(/\[(Research|Architecture|Development|QA)\]/i) || [])[1]?.toLowerCase() || '';
  const execution = resolveExecutionMode({ mode: executionMode, goal });
  if (execution.kind === 'response') {
    const expected = extractExactResponse(goal);
    return expected ? [{ type: 'exact_response', expected }] : [];
  }
  const allInstructions = `${instructions} ${goal}`;
  const explicitTarget = extractExplicitPath(allInstructions);
  const discovered = discoveredTarget && isValidRelativePath(discoveredTarget) ? discoveredTarget : null;
  const target = explicitTarget || discovered;
  const conditionalTarget = target && hasConditionalFilePresenceIntent(allInstructions) ? target : null;
  if (execution.restricted && phase === 'development') return [{ type: 'blocked_read_only' }];
  // Research/architecture tasks are inspection-only; they have no file artifact to prove.
  if (phase === 'research' || phase === 'architecture') return [];
  const wantsWrite = phase === 'development' || (!phase && hasWriteIntent(instructions));
  const wantsVerify = phase === 'qa' || (!phase && VERIFY_VERBS.test(instructions) && !wantsWrite);
  const listingIntent = hasWorkspaceListingIntent(`${instructions} ${goal}`);
  const semanticUi = semantic && semantic.kind === 'ui_screen' && target && isValidRelativePath(target);
  if (wantsWrite) {
    if (semanticUi) {
      return [{ type: 'ui_feature_implemented', path: target, existedBefore: targetExisted, hashBefore: targetHashBefore, titleText: semantic.titleText || null, requiredElements: semantic.requiredElements || [], requiresBack: Boolean(semantic.requiresBack), requiresTest: Boolean(semantic.requiresTest), testCommand: semantic.testCommand || null, discovered: true }];
    }
    if (target) {
      // Discovered targets must prove an actual change (write ledger + content hash for
      // pre-existing files), not merely that the file exists. This also covers the case
      // where the same path was injected into the task prompt by discovery (extraction
      // from the prompt would otherwise mask the discovered metadata).
      if (discovered && target === discovered) {
        return [{ type: 'file_written_or_modified', path: target, existedBefore: targetExisted, hashBefore: targetHashBefore, discovered: true }];
      }
      return [{ type: 'file_written', path: target }];
    }
    if (discoveredAmbiguous) return [{ type: 'clarification_required', candidates: (discoveredCandidates || []).filter(isValidRelativePath) }];
    return [{ type: 'explicit_filename_required' }];
  }
  if (execution.restricted && wantsVerify) {
    if (conditionalTarget) return [{ type: 'file_presence_verified', path: conditionalTarget }];
    if (target) return [{ type: 'file_verified', path: target }];
    return [listingIntent ? { type: 'workspace_listing' } : { type: 'read_evidence' }];
  }
  if (execution.restricted && listingIntent) return [{ type: 'workspace_listing' }];
  if (wantsVerify) {
    if (semanticUi) {
      return [{ type: 'ui_feature_verified', path: target, existedBefore: targetExisted, hashBefore: targetHashBefore, titleText: semantic.titleText || null, requiredElements: semantic.requiredElements || [], requiresBack: Boolean(semantic.requiresBack), requiresTest: Boolean(semantic.requiresTest), testCommand: semantic.testCommand || null, discovered: true }];
    }
    if (target) return [{ type: 'file_verified', path: target }];
    if (discoveredAmbiguous) return [{ type: 'clarification_required', candidates: (discoveredCandidates || []).filter(isValidRelativePath) }];
    return [{ type: 'explicit_filename_required' }];
  }
  return [];
}
