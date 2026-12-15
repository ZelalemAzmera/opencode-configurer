import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConfigStore } from '../src/core/configStore.mjs';
import {
  DESKTOP_PATCH_MARKER,
  applyDesktopPatch,
  inspectDesktopPatch,
  readAsarFile,
  readAsarMetadata,
  resolveDefaultDesktopAsarPaths,
  restoreDesktopPatch,
} from '../src/core/desktopPatcher.mjs';
import { createWebServer, listenOnAvailablePort } from '../src/web/server.mjs';

function buildMinimalMockAsarFiles() {
  const mainJs = `import m,{ipcMain as ee}from"electron";import{existsSync as oe,readFileSync as b}from"node:fs";import{homedir as T}from"node:os";import E from"node:path";var Ze="desktop-window-snapshot";function z(){return true}function pt(){ee.handle(Ze,(e,t)=>!z(e.senderFrame?.url)?{storage:{}}:lt(t))}`;
  const preloadCjs = `let e=require("electron");e.contextBridge.exposeInMainWorld(\`electron\`,{windowID:1,getPathForFile:t=>e.webUtils.getPathForFile(t)});`;
  const mainRendererJs = `function I(e,t){if(gt&&C.context){return P(()=>e(t||{}))}return P(()=>e(t||{}))}function Dt(e){let t=\`fallback\`in e&&{fallback:()=>e.fallback};return mt(()=>e.each,e.children,t||void 0)}function A(e,t){t=t?Object.assign({},ne,t):ne;let n={value:e,observers:null,observerSlots:null,comparator:t.equals||void 0};return[()=>n.value,v=>(n.value=v)]}function Q(e){return e.ast}export{I as Kv,Dt as Rv,A as ty,Q as ru};`;
  const badgeCss = `[data-component=tag]{display:inline-flex}`;
  const badgeJs = `import{Fv as e,Nv as t,Ov as n,dy as r,oy as i}from"./main-BRR-kxQm.js";var a=e("<span>");function o(e){return a()}export{o as t};`;
  const selectDialogJs = `import{Rv as u,Vv as f,Xv as p}from"./main-BRR-kxQm.js";function Oe(e){return s(ke,{get onSetVisibility(){return e.onSetVisibility?n=>e.onSetVisibility?.(t.group.items[0].provider.id,n,!!t.free):void 0}})}function j(e){return s(S,{get children(){return s(S.Content,{get children(){return[s(S.Item,{onSelect:()=>e.onSelect(!0),get children(){return t.t(\`settings.models.enableAll\`)}}),s(S.Item,{onSelect:()=>e.onSelect(!1),get children(){return t.t(\`settings.models.disableAll\`)}})]}})}})}function ke(e){return l(n,s(f,{get when(){return e.onSetVisibility},keyed:!0,children:e=>(()=>{var t=Ee();return l(t,s(j,{onSelect:e})),t})()}),null)}let ne=e=>{let t=w(e),n=d().get(t);return n===\`hide\`?!1:n===\`show\`||l().has(t)||u().has(t)?!0:!Number.isFinite(s().get(t)??NaN)};`;
  const manageJs = `import{c as C}from"./select-dialog-B9lxSEcQ.js";var I=()=>{let r=T(),V=(e,t,n)=>{r.model.list().filter(t=>t.provider.id===e&&w(t)===n).forEach(e=>{r.model.setVisibility({modelID:e.id,providerID:e.provider.id},t)})};function q(e){return(()=>{r.$$mousedown=e=>e.preventDefault(),u(a,()=>e.name)})()}return c(C,{onSetVisibility:V,cards:!0,rows:e=>c(q,{items:e})})};export{I as DialogManageModels};`;
  const inlineBarJs = `import{b,k,L,R,T}from"./main-BRR-kxQm.js";import{t as Et}from"./badge-Dqof1ltM.js";function m(e){return b(La,{children:()=>{var e=Qa();return T(e,()=>o.name),e,T(l,b(k,{get when(){return bt(o)},get children(){return b(Et,{class:\`shrink-0\`,get children(){return t.t(\`model.tag.free\`)}})}}),null),T(l,b(k,{get when(){return o.latest},get children(){return b(Et,{class:\`shrink-0\`,get children(){return t.t(\`model.tag.latest\`)}})}}),null)}})}function dlg(){T(s,()=>e.model.name);const rt=()=>{T(l,b(ke,{get text(){return t().name}})),T(c,b(k,{get when(){return t().latest},get children(){return b(Et,{class:\`shrink-0\`,get children(){return r.t(\`model.tag.latest\`)}})}}),null)};return b(O,{class:\`command-palette model-dialog\`,children:rt})}`;
  const dropzoneJs = `import{Jn}from"./unused.js";import{t as Jn}from"./badge-Dqof1ltM.js";function iu(e){return L(n,()=>e.label.model),t})(),O(z,{get when(){return o()},children:e=>O(Jn,{class:\`shrink-0\`,get variant(){return e().danger?\`danger\`:\`neutral\`},get children(){return e().label}})})}`;

  return new Map([
    ['out/main/index.js', Buffer.from(mainJs, 'utf8')],
    ['out/preload/index.cjs', Buffer.from(preloadCjs, 'utf8')],
    ['out/renderer/assets/main-BRR-kxQm.js', Buffer.from(mainRendererJs, 'utf8')],
    ['out/renderer/assets/badge-DqubLIC8.css', Buffer.from(badgeCss, 'utf8')],
    ['out/renderer/assets/badge-Dqof1ltM.js', Buffer.from(badgeJs, 'utf8')],
    ['out/renderer/assets/select-dialog-B9lxSEcQ.js', Buffer.from(selectDialogJs, 'utf8')],
    ['out/renderer/assets/manage-CwzuAxWS.js', Buffer.from(manageJs, 'utf8')],
    ['out/renderer/assets/inline-secret-bar-BGLMjV4Z.js', Buffer.from(inlineBarJs, 'utf8')],
    ['out/renderer/assets/dropzone-CUzMLcrl.js', Buffer.from(dropzoneJs, 'utf8')],
  ]);
}

async function createMockAsar(asarPath, fileMap) {
  const header = { files: {} };
  const chunks = [];
  let offset = 0;

  for (const [relPath, buf] of fileMap.entries()) {
    const parts = relPath.split('/');
    let cur = header.files;
    for (let i = 0; i < parts.length - 1; i++) {
      cur[parts[i]] = cur[parts[i]] ?? { files: {} };
      cur = cur[parts[i]].files;
    }
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    cur[parts.at(-1)] = {
      size: buf.length,
      offset: String(offset),
      integrity: { algorithm: 'SHA256', hash: sha, blockSize: 4194304, blocks: [sha] },
    };
    offset += buf.length;
    chunks.push(buf);
  }

  // Add an unpacked native artifact that must survive repacking
  header.files.native = { files: { 'addon.node': { size: 42, unpacked: true } } };

  const jsonBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const alignedLen = (jsonBuf.length + 3) & ~3;
  const prefix = Buffer.alloc(16);
  prefix.writeUInt32LE(4, 0);
  prefix.writeUInt32LE(alignedLen + 8, 4);
  prefix.writeUInt32LE(alignedLen + 4, 8);
  prefix.writeUInt32LE(jsonBuf.length, 12);

  await fs.writeFile(
    asarPath,
    Buffer.concat([prefix, jsonBuf, Buffer.alloc(alignedLen - jsonBuf.length), ...chunks])
  );
}

test('desktopPatcher patches ASAR cleanly, preserves unpacked entries, verifies hashes, and restores backup', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-asar-test-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const asarPath = path.join(tmpDir, 'app.asar');
  await createMockAsar(asarPath, buildMinimalMockAsarFiles());

  const before = await inspectDesktopPatch(asarPath);
  assert.equal(before.installed, true);
  assert.equal(before.canPatch, true);
  assert.equal(before.patched, false);

  const after = await applyDesktopPatch(asarPath);
  assert.equal(after.patched, true);
  assert.equal(after.hasBackup, true);
  assert.equal(after.alreadyPatched, false);

  // Idempotent second call
  const second = await applyDesktopPatch(asarPath);
  assert.equal(second.alreadyPatched, true);

  // Verify unpacked file metadata preserved and SHA256 matches actual file bytes
  const meta = await readAsarMetadata(asarPath);
  assert.equal(meta.files.get('native/addon.node')?.unpacked, true);
  const patchedManage = (await readAsarFile(asarPath, 'out/renderer/assets/manage-CwzuAxWS.js')).toString('utf8');
  assert.match(patchedManage, /Enable all free models|tierActions:!0/);
  const patchedSelect = (await readAsarFile(asarPath, 'out/renderer/assets/select-dialog-B9lxSEcQ.js')).toString('utf8');
  assert.match(patchedSelect, /Enable all free models/);
  assert.match(patchedSelect, /Disable all paid models/);
  const patchedBadge = (await readAsarFile(asarPath, 'out/renderer/assets/badge-Dqof1ltM.js')).toString('utf8');
  assert.ok(patchedBadge.includes(DESKTOP_PATCH_MARKER));

  // Verify Node parses patched modules without syntax errors
  for (const rel of [
    'out/main/index.js',
    'out/renderer/assets/badge-Dqof1ltM.js',
    'out/renderer/assets/select-dialog-B9lxSEcQ.js',
    'out/renderer/assets/manage-CwzuAxWS.js',
  ]) {
    const tmpJs = path.join(tmpDir, path.basename(rel).replace(/\.js$/, '.mjs'));
    await fs.writeFile(tmpJs, await readAsarFile(asarPath, rel));
    execFileSync(process.execPath, ['--check', tmpJs]);
  }
  const tmpPreload = path.join(tmpDir, 'preload.cjs');
  await fs.writeFile(tmpPreload, await readAsarFile(asarPath, 'out/preload/index.cjs'));
  execFileSync(process.execPath, ['--check', tmpPreload]);

  // Verify patched badge-Dqof1ltM.js resolves real Solid createSignal ('ty', never 'ru') and executes cleanly
  assert.match(patchedBadge, /\bty as __ocSig\b/);
  assert.doesNotMatch(patchedBadge, /\bru as __ocSig\b/);
  assert.match(patchedBadge, /__ocComp\(__ocFor,\{get each\(\)\{return list\(\)\}/);
  const patchedInline = (await readAsarFile(asarPath, 'out/renderer/assets/inline-secret-bar-BGLMjV4Z.js')).toString('utf8');
  assert.doesNotMatch(patchedInline, /e\.model\.list\(\)/);
  const patchedDropzone = (await readAsarFile(asarPath, 'out/renderer/assets/dropzone-CUzMLcrl.js')).toString('utf8');
  assert.match(patchedDropzone, /e\.badge\?\.kind===`free`/);
  assert.match(patchedDropzone, /e\.model\?\.standard\?\.\(\)/);

  // Verify ASAR contains embedded pure-Node sync runner modules
  const embeddedRunner = await readAsarFile(asarPath, 'out/main/oc-configurer/autoSyncRunner.mjs');
  assert.ok(embeddedRunner && embeddedRunner.toString('utf8').includes('runDesktopProviderSync'));
  const tmpSyncDir = path.join(tmpDir, 'oc-configurer');
  await fs.mkdir(tmpSyncDir, { recursive: true });
  for (const [rel] of meta.files) {
    if (rel.startsWith('out/main/oc-configurer/')) {
      const dest = path.join(tmpSyncDir, path.basename(rel));
      await fs.writeFile(dest, await readAsarFile(asarPath, rel));
    }
  }
  const syncMod = await import(new URL(`file:///${path.join(tmpSyncDir, 'autoSyncRunner.mjs').replace(/\\/g, '/')}`).href);
  assert.equal(typeof syncMod.runDesktopProviderSync, 'function');
  assert.equal(typeof syncMod.saveProviderRule, 'function');

  // Simulate Solid runtime import of patched badge module in isolation (including __ocDefaultVisible & __ocRecordRule)
  let currentMetaSnapshot = {
    providers: {
      or: {
        'free-new': { pricingTier: 'free', natures: ['text'] },
        'paid-new': { pricingTier: 'paid', natures: ['thinking'] },
      },
    },
    settings: {
      providerRules: {
        or: { default: 'hide', free: 'show', paid: 'hide' },
      },
    },
  };
  let recordedRuleCalls = [];
  globalThis.electron = {
    getConfigurerMeta: async () => currentMetaSnapshot,
    setConfigurerProviderRule: async (pid, upd) => {
      recordedRuleCalls.push([pid, upd]);
      currentMetaSnapshot = {
        ...currentMetaSnapshot,
        settings: {
          ...currentMetaSnapshot.settings,
          providerRules: {
            ...currentMetaSnapshot.settings.providerRules,
            [pid]: { ...(currentMetaSnapshot.settings.providerRules[pid] ?? {}), ...upd },
          },
        },
      };
      return currentMetaSnapshot;
    },
  };
  const mockMainPath = path.join(tmpDir, 'main-BRR-kxQm.js');
  const mockBadgePath = path.join(tmpDir, 'badge-Dqof1ltM.mjs');
  await fs.writeFile(
    mockMainPath,
    [
      'export const Kv = (fn, props) => fn(props || {});',
      'export const Rv = (props) => props.each.map((item) => props.children(item));',
      'export const ty = (init) => { let val = init; return [() => val, (next) => { val = typeof next === "function" ? next(val) : next; }]; };',
      'export const ru = (schema) => schema.ast;',
      'export const Fv = () => () => ({});',
      'export const Nv = () => {};',
      'export const Ov = () => {};',
      'export const dy = (p) => [p, {}];',
      'export const oy = (p) => p;',
    ].join('\n')
  );
  await fs.writeFile(mockBadgePath, patchedBadge.replace('./badge-Dqof1ltM.js.map', ''));
  const badgeMod = await import(new URL(`file:///${mockBadgePath.replace(/\\/g, '/')}`).href);
  assert.equal(badgeMod.s('Nemotron [FREE · thinking]'), 'Nemotron');
  const renderedPills = badgeMod.c({
    model: {
      id: 'nv/r1',
      provider: { id: 'nvidia' },
      capabilities: { reasoning: true, input: { image: true } },
    },
  });
  assert.equal(Array.isArray(renderedPills), true);
  assert.equal(renderedPills.length, 3);

  // Trigger meta fetch & wait microtask flush
  badgeMod.v({ id: 'free-new', provider: { id: 'or' } }, [], new Map());
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(badgeMod.v({ id: 'free-new', provider: { id: 'or' } }, [], new Map()), true);
  assert.equal(badgeMod.v({ id: 'paid-new', provider: { id: 'or' } }, [], new Map()), false);

  // Test rule recording ("Disable free, Enable paid")
  badgeMod.r('or', false, 'free');
  badgeMod.r('or', true, 'paid');
  assert.equal(badgeMod.v({ id: 'free-new', provider: { id: 'or' } }, [], new Map()), false);
  assert.equal(badgeMod.v({ id: 'paid-new', provider: { id: 'or' } }, [], new Map()), true);
  assert.equal(recordedRuleCalls.length, 2);

  // Test peer-inference fallback when no explicit provider rule exists yet:
  // Single manually hidden paid model must NOT suppress all paid models
  const peerModels = [
    { id: 'f1', provider: { id: 'p2' }, cost: { input: 0, output: 0 } },
    { id: 'p1', provider: { id: 'p2' }, name: 'P1', cost: { input: 2, output: 6 } },
    { id: 'p2', provider: { id: 'p2' }, name: 'P2', cost: { input: 2, output: 6 } },
  ];
  assert.equal(
    badgeMod.v(
      { id: 'p3', provider: { id: 'p2' }, cost: { input: 2, output: 6 } },
      peerModels,
      new Map([['p2:p1', 'hide']])
    ),
    null
  );
  // All paid peers explicitly hidden -> new paid model automatically hidden
  assert.equal(
    badgeMod.v(
      { id: 'p3', provider: { id: 'p2' }, cost: { input: 2, output: 6 } },
      peerModels,
      new Map([
        ['p2:p1', 'hide'],
        ['p2:p2', 'hide'],
        ['p2:f1', 'show'],
      ])
    ),
    false
  );
  delete globalThis.electron;

  // Verify select-dialog wires __ocDefVis in ne(e)
  assert.match(patchedSelect, /__ocDefVis\(g\(e\)\?\?e,f\(\),d\(\)\)/);

  // Restore original ASAR
  const restored = await restoreDesktopPatch(asarPath);
  assert.equal(restored.patched, false);
  const origSelect = (await readAsarFile(asarPath, 'out/renderer/assets/select-dialog-B9lxSEcQ.js')).toString('utf8');
  assert.doesNotMatch(origSelect, /Enable all free models/);
});

test('web API /api/desktop-patch installs native UI patch, strips bracket labels, and restores cleanly', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-patch-web-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const asarPath = path.join(root, 'app.asar');
  await createMockAsar(asarPath, buildMinimalMockAsarFiles());

  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'nv',
    name: 'NV',
    baseURL: 'https://integrate.api.nvidia.com/v1',
    authMode: 'none',
    models: [
      {
        alias: 'r1',
        name: 'DeepSeek R1',
        modelID: 'deepseek-ai/deepseek-r1',
        reasoning: true,
        meta: { pricingTier: 'free', natures: ['thinking'] },
      },
    ],
    desktopLabels: true,
  });

  const server = createWebServer({
    store,
    validateConfig: async () => ({ ok: true, documentCount: 1 }),
    desktopAsarPath: asarPath,
  });
  const port = await listenOnAvailablePort(server, 4560, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  let st = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st.desktopPatch.patched, false);
  assert.equal(st.providers.nv.models.r1.name, 'DeepSeek R1 [FREE · thinking]');

  const patchRes = await (await fetch(`${baseUrl}/api/desktop-patch`, { method: 'POST' })).json();
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.desktopPatch.patched, true);
  assert.equal(patchRes.sync.enabled, false);

  st = await (await fetch(`${baseUrl}/api/state`)).json();
  assert.equal(st.desktopPatch.patched, true);
  assert.equal(st.settings.desktopLabels, false);
  assert.equal(st.providers.nv.models.r1.name, 'DeepSeek R1');

  const restoreRes = await (await fetch(`${baseUrl}/api/desktop-patch/restore`, { method: 'POST' })).json();
  assert.equal(restoreRes.ok, true);
  assert.equal(restoreRes.desktopPatch.patched, false);
});

test('web API supports /api/auto-sync, /api/sync-providers, and /api/provider-rules/:id', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-sync-web-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const store = createConfigStore({
    homeDir: root,
    configDir: path.join(root, '.config', 'opencode'),
    dataDir: path.join(root, '.local', 'share', 'opencode'),
  });

  await store.upsertProvider({
    id: 'demo',
    name: 'Demo',
    baseURL: 'https://api.example.com/v1',
    authMode: 'none',
    models: [{ alias: 'old', name: 'Old', modelID: 'demo/old' }],
    desktopLabels: false,
  });

  const server = createWebServer({
    store,
    autoValidate: false,
    desktopAsarPath: path.join(root, 'missing.asar'),
    fetchImpl: async () =>
      new Response(JSON.stringify({ data: [{ id: 'demo/new:free', name: 'Demo New Free' }] }), {
        status: 200,
      }),
  });
  const port = await listenOnAvailablePort(server, 4570, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const ruleRes = await (
    await fetch(`${baseUrl}/api/provider-rules/demo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ default: 'hide', free: 'show', paid: 'hide' }),
    })
  ).json();
  assert.equal(ruleRes.ok, true);
  assert.equal(ruleRes.rule.free, 'show');
  assert.equal(ruleRes.rule.paid, 'hide');

  const syncRes = await (await fetch(`${baseUrl}/api/sync-providers`, { method: 'POST', body: '{}' })).json();
  assert.equal(syncRes.ok, true);
  assert.equal(syncRes.addedCount, 1);
  assert.equal(syncRes.removedCount, 1);

  const autoRes = await (
    await fetch(`${baseUrl}/api/auto-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    })
  ).json();
  assert.equal(autoRes.autoSyncProviders, false);
});

test('resolveDefaultDesktopAsarPaths discovers Linux, macOS, Windows, and OPENCODE_DESKTOP_ASAR paths', () => {
  const linuxPaths = resolveDefaultDesktopAsarPaths('linux', { XDG_DATA_HOME: '/home/u/.data' }, '/home/u');
  assert.ok(linuxPaths.includes('/opt/OpenCode/resources/app.asar'));
  assert.ok(linuxPaths.includes(path.join('/home/u/.data', 'opencode-desktop', 'resources', 'app.asar')));

  const macPaths = resolveDefaultDesktopAsarPaths('darwin', {}, '/Users/u');
  assert.ok(macPaths.includes('/Applications/OpenCode.app/Contents/Resources/app.asar'));

  const customFirst = resolveDefaultDesktopAsarPaths(
    'linux',
    { OPENCODE_DESKTOP_ASAR: '/custom/opencode/app.asar' },
    '/home/u'
  );
  assert.equal(customFirst[0], '/custom/opencode/app.asar');
});

test('desktopPatcher upgrades legacy oc-cfg-patch-v1 ASAR cleanly from backup', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode-asar-upgrade-'));
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }));

  const asarPath = path.join(tmpDir, 'app.asar');
  const backupPath = `${asarPath}.configurer-orig`;
  const cleanFiles = buildMinimalMockAsarFiles();
  await createMockAsar(backupPath, cleanFiles);

  const legacyFiles = new Map(cleanFiles);
  legacyFiles.set(
    'out/renderer/assets/badge-Dqof1ltM.js',
    Buffer.from(`${cleanFiles.get('out/renderer/assets/badge-Dqof1ltM.js').toString('utf8')}\n/*oc-cfg-patch-v1*/`, 'utf8')
  );
  await createMockAsar(asarPath, legacyFiles);

  const statusBefore = await inspectDesktopPatch(asarPath);
  assert.equal(statusBefore.patched, false);
  assert.equal(statusBefore.legacyPatched, true);

  const upgraded = await applyDesktopPatch(asarPath);
  assert.equal(upgraded.patched, true);
  assert.equal(upgraded.legacyPatched, false);
  const patchedBadge = (await readAsarFile(asarPath, 'out/renderer/assets/badge-Dqof1ltM.js')).toString('utf8');
  assert.ok(patchedBadge.includes(DESKTOP_PATCH_MARKER));
  assert.ok(!patchedBadge.includes('/*oc-cfg-patch-v1*/'));
});
