/**
 * Workspace architecture discovery + request intent classification.
 * Deterministic, bounded, read-only file inspection (no network, no execution).
 */
import fs from 'node:fs';
import path from 'node:path';
import { listFiles } from './files.js';
import { safeJoin } from '../security.js';

const TEXT_EXT = /\.(html?|tsx?|jsx?|vue|svelte|astro|json|js|ts|py|md)$/i;

function readTextBounded(workspace, rel, max = 65536) {
  try {
    const abs = safeJoin(workspace.path, rel, { mustExist: true });
    return fs.readFileSync(abs, 'utf8').slice(0, max);
  } catch { return ''; }
}

export function discoverProjectArchitecture(workspace) {
  let entries = [];
  try { entries = listFiles(workspace, { dir: '.', depth: 4 }).entries; } catch { entries = []; }
  const filePaths = entries.filter((e) => e.type === 'file').map((e) => e.path);
  const has = (p) => filePaths.includes(p);

  let pkg = null;
  if (has('package.json')) {
    try { pkg = JSON.parse(readTextBounded(workspace, 'package.json', 262144)); } catch { pkg = null; }
  }
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const framework = deps.react ? 'react' : deps.vue ? 'vue' : deps['@angular/core'] ? 'angular' : deps.svelte ? 'svelte' : deps.next ? 'next' : deps.express ? 'node-express' : null;

  const screens = filePaths.filter((p) => /(screen|page|view)s?\//i.test(p) || /\b(screen|page|view)\b/i.test(path.basename(p)));
  const entryCandidates = ['src/main.tsx', 'src/main.jsx', 'src/main.ts', 'src/main.js', 'src/index.tsx', 'src/index.jsx', 'src/index.ts', 'src/index.js', 'src/App.tsx', 'src/App.jsx', 'src/App.ts', 'src/App.js', 'app/page.tsx', 'server/index.js', 'server/app.js', 'main.py', 'app.py'];
  const entryPoint = entryCandidates.find((p) => has(p)) || (typeof pkg?.main === 'string' && has(pkg.main) ? pkg.main : null) || null;
  const uiEntry = entryPoint || (has('index.html') ? 'index.html' : null);
  const appComponent = ['src/App.tsx', 'src/App.jsx', 'src/App.ts', 'src/App.js', 'App.tsx', 'App.jsx'].find((p) => has(p))
    || filePaths.find((p) => /(^|\/)App\.(tsx|jsx|ts|js|vue|svelte)$/.test(p)) || null;
  const screenDirs = [...new Set(filePaths.map((p) => p.split('/')[0]).filter((d) => ['pages', 'screens', 'views'].includes(d)))];
  for (const rel of filePaths) {
    const parts = rel.split('/');
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (['pages', 'screens', 'views'].includes(parts[i])) screenDirs.push(parts.slice(0, i + 1).join('/'));
    }
  }
  const uniqueScreenDirs = [...new Set(screenDirs)];

  // Plain-HTML analysis: distinguish a real application page (actual markup in <body>)
  // from a framework shell (<div id="root"> + module script bootstrap).
  let htmlShell = false;
  let htmlHasAppMarkup = false;
  let mainScriptSrc = null;
  let mainScriptSrcs = [];
  if (has('index.html')) {
    const html = readTextBounded(workspace, 'index.html', 262144);
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
    const body = bodyMatch ? bodyMatch[1] : '';
    const scriptMatches = [...body.matchAll(/<script[^>]+src=["']([^"']+)["']/gi), ...html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)];
    if (scriptMatches.length) mainScriptSrc = scriptMatches[0][1].replace(/^\//, '');
    mainScriptSrcs = [...new Set(scriptMatches.map((m) => m[1].replace(/^\//, '')))];
    const hasMarkupElements = /<(h[1-6]|section|main|nav|article|header|footer|form|button|ul|li)[\s>]/i.test(body);
    const hasText = body.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().length > 0;
    const shellRoot = /<(div|main|section|span)[^>]+id=["'](root|app)["'][^>]*>\s*<\/(div|main|section|span)>/i.test(body);
    htmlHasAppMarkup = hasMarkupElements && hasText;
    htmlShell = shellRoot && !htmlHasAppMarkup;
  }

  const routes = [];
  for (const rel of filePaths.filter((p) => TEXT_EXT.test(p)).slice(0, 120)) {
    if (!/route|router|app|main|index/i.test(rel)) continue;
    const content = readTextBounded(workspace, rel, 65536);
    if (/<Route\b|createBrowserRouter|createHashRouter|useNavigate|from 'react-router'|from "react-router"|path\s*:\s*['"]\//.test(content)) routes.push(rel);
  }

  let type = 'unknown';
  if (framework === 'react' || framework === 'next') type = 'react-vite';
  else if (has('index.html')) type = 'static-web';
  else if (framework === 'node-express' || has('server/index.js')) type = 'node-service';
  else if (has('pyproject.toml') || has('requirements.txt')) type = 'python';
  else if (filePaths.length) type = 'generic';

  const scripts = (pkg && typeof pkg.scripts === 'object' && pkg.scripts) ? pkg.scripts : {};
  let testCommand = typeof scripts.test === 'string' && scripts.test.trim() ? scripts.test : null;
  let testFramework = testCommand ? 'package-script' : null;
  const testFiles = filePaths.filter((p) => /(^|\/)(tests?|__tests__)\//i.test(p) || /\.(test|spec)\.[a-z]+$/i.test(p));
  if (!testCommand && testFiles.length && filePaths.some((p) => p.endsWith('.js') || p.endsWith('.mjs') || p.endsWith('.cjs'))) {
    testCommand = 'node --test tests/';
    testFramework = 'node:test (inferred from test files)';
  }
  if (!testCommand && (has('pyproject.toml') || has('pytest.ini'))) {
    testCommand = 'pytest -q';
    testFramework = 'pytest';
  }

  return {
    type,
    framework: framework || (type === 'static-web' ? 'static-html' : null),
    entryPoint,
    uiEntry,
    routes,
    screens: screens.slice(0, 20),
    sourceDirs: [...new Set(filePaths.map((p) => (p.includes('/') ? p.split('/')[0] : '.')))].slice(0, 10),
    testCommand,
    testFramework,
    testFiles: testFiles.slice(0, 20),
    packageScripts: Object.keys(scripts),
    hasStaticIndex: has('index.html'),
    appComponent,
    htmlShell,
    htmlHasAppMarkup,
    mainScriptSrc,
    mainScriptSrcs,
    screenDirs: uniqueScreenDirs,
    inventory: entries.slice(0, 40).map((e) => ({ path: e.path, type: e.type })),
  };
}

const SCREEN_NAMES = ['about', 'home', 'login', 'sign up', 'signup', 'settings', 'dashboard', 'profile', 'contact', 'checkout', 'search', 'details'];

export function classifyRequestIntent(goal, architecture = null) {
  const text = String(goal || '');
  const lower = text.toLowerCase();
  const screenMatch = SCREEN_NAMES.find((n) => lower.includes(n));
  const hasScreenWord = /\b(screen|page|view|ui|interface|dashboard|landing page)\b/.test(lower);
  const isUi = hasScreenWord || /\b(about|home|login|settings)\s+(screen|page)\b/.test(lower) || (screenMatch && /\b(create|add|build|make|implement|design)\b/.test(lower) && /\b(button|form|screen|page|view|ui|navigation|nav)\b/.test(lower));
  const requiresBack = /\bback\b/.test(lower);
  const requiresTest = /\b(test|tests|testing|rendering test)\b/.test(lower);
  const titleText = screenMatch ? screenMatch.split(' ').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') : null;

  let kind = 'feature';
  if (/\b(database|schema|migration|migrate|sql|table)\b/.test(lower) && !isUi) kind = 'database';
  else if (/\b(fix|bug|crash|broken|repair|error)\b/.test(lower) && !hasScreenWord) kind = 'bugfix';
  else if (/\b(refactor|restructure|rename|extract|split)\b/.test(lower) && !hasScreenWord) kind = 'refactoring';
  else if (isUi) kind = 'ui_screen';
  else if (/\b(readme|documentation|docs?|document)\b/.test(lower)) kind = 'documentation';
  else if (/\b(api|endpoint|rest|backend|server route|handler)\b/.test(lower)) kind = 'backend_api';
  else if (/\b(configuration|config file|env var|environment variable)\b/.test(lower)) kind = 'configuration';
  else if (requiresTest && !/\b(create|add|build|implement)\b.*\b(screen|page|view|feature|app)\b/.test(lower)) kind = 'testing';

  const requiredElements = [];
  if (kind === 'ui_screen') {
    requiredElements.push('title');
    if (/\b(description|about|overview|summary|content|text)\b/.test(lower) || screenMatch === 'about') requiredElements.push('description');
    if (requiresBack) requiredElements.push('back-navigation');
  }
  return {
    kind,
    screenName: kind === 'ui_screen' ? (screenMatch || null) : null,
    titleText: kind === 'ui_screen' ? (titleText || 'Home') : null,
    requiresBack: kind === 'ui_screen' ? requiresBack : false,
    requiresTest,
    requiredElements,
    architectureType: architecture?.type || null,
  };
}
