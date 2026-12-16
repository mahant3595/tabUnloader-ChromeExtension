/**
 * Static validation for TabUnloader:
 *  - `node --check` (ESM parse) on every JS file
 *  - manifest.json structure sanity checks
 * Run: node tools/check.mjs
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;

function fail(msg) {
  failures += 1;
  console.error('FAIL:', msg);
}

/* --- JS syntax --- */
const jsFiles = [
  ...readdirSync(ROOT).filter((f) => f.endsWith('.js')),
  ...readdirSync(join(ROOT, 'tools')).filter((f) => f.endsWith('.mjs')).map((f) => `tools/${f}`)
];
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', join(ROOT, file)], { stdio: 'pipe' });
    console.log('ok   syntax', file);
  } catch (err) {
    fail(`syntax error in ${file}\n${err.stderr}`);
  }
}

/* --- manifest --- */
try {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
  const checks = [
    [manifest.manifest_version === 3, 'manifest_version must be 3'],
    [manifest.minimum_chrome_version === '123', 'minimum_chrome_version must be 123 for tab context menus'],
    [typeof manifest.background?.service_worker === 'string', 'background.service_worker missing'],
    [manifest.background?.type === 'module', 'background type must be module'],
    [Array.isArray(manifest.permissions), 'permissions must be an array'],
    [!manifest.host_permissions, 'host_permissions must not be requested'],
    [!manifest.content_scripts, 'no content_scripts expected'],
    [typeof manifest.action?.default_popup === 'string', 'action.default_popup missing'],
    [typeof manifest.options_page === 'string', 'options_page missing'],
    [Array.isArray(manifest.icons) === false && manifest.icons && typeof manifest.icons === 'object', 'icons missing']
  ];
  for (const [ok, msg] of checks) if (!ok) fail(msg);

  const perms = new Set(manifest.permissions);
  for (const p of perms) {
    if (!['tabs', 'storage', 'alarms', 'contextMenus', 'sessions'].includes(p)) fail(`unexpected permission: ${p}`);
  }
  for (const icon of Object.values(manifest.icons || {})) {
    try {
      const buf = readFileSync(join(ROOT, icon));
      const isPng = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      if (!isPng) fail(`icon is not a PNG: ${icon}`);
    } catch {
      fail(`icon file missing: ${icon}`);
    }
  }
  const popupHtml = readFileSync(join(ROOT, 'popup.html'), 'utf8');
  if (!/id="undo-close-tab"/.test(popupHtml) || !/id="redo-close-tab"/.test(popupHtml)) {
    fail('popup must provide Undo and Redo controls');
  }
  if (/id="undo-close-tab"[^>]*class="[^"]*\bhidden\b/.test(popupHtml)) {
    fail('Undo control must not be permanently hidden');
  }
  console.log('ok   manifest validated');
} catch (err) {
  fail(`manifest.json is not valid JSON: ${err.message}`);
}

/* --- closing is allowed only as an explicit duplicate-list user action --- */
for (const file of ['popup.js', 'options.js']) {
  const src = readFileSync(join(ROOT, file), 'utf8');
  if (/tabs\.remove/.test(src)) fail(`${file} must delegate explicit closes to the service worker`);
}
const workerSource = readFileSync(join(ROOT, 'service-worker.js'), 'utf8');
const removeCalls = workerSource.match(/chrome\.tabs\.remove\s*\(/g) || [];
if (
  removeCalls.length !== 2 ||
  !/async function closeTabAndRecord[\s\S]*?chrome\.tabs\.remove\(tabId\)/.test(workerSource) ||
  !/case 'closeTab':[\s\S]*?closeTabAndRecord\(tabId\)/.test(workerSource) ||
  !/case 'closeDuplicateTabs':[\s\S]*?closeTabAndRecord\(duplicate\.id, group\.url\)/.test(workerSource) ||
  !/case 'keepDuplicateTab':[\s\S]*?closeTabAndRecord\(tab\.id, group\.url\)/.test(workerSource) ||
  !/case 'redoCloseTab':[\s\S]*?chrome\.tabs\.remove\(tab\.id\)/.test(workerSource)
) {
  fail('tabs.remove must only be used by explicit close, duplicate cleanup, and redo actions');
}
console.log('ok   tab closing is limited to explicit close, duplicate cleanup, and redo actions');

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nAll checks passed.');
