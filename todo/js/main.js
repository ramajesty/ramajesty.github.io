import { h, isTouch, toast } from './util.js';
import { initAttachments } from './attachments.js';
import * as outline from './outline.js';
import * as library from './library.js';
import { showShortcuts } from './help.js';
import { showNotifySettings, listenNotificationClicks } from './notify.js';
import * as views from './views.js';
import { initImporter, showImporter } from './importer.js';
import { cacheClear } from './cache.js';

const $ = (id) => document.getElementById(id);
const LAST_DOC_KEY = 'todo.lastDoc';
// 再設定メールのリンクから開いたか(URL は Supabase が読み取った後に消されるので最初に控える)
const recovering = /type=recovery/.test(location.hash + location.search);
let api;

async function loadApi() {
  const dev = new URLSearchParams(location.search).has('mock')
    && ['localhost', '127.0.0.1'].includes(location.hostname);
  if (dev) return (await import('../dev/mock-api.js')).createMockApi();
  return (await import('./api.js')).createApi();
}

async function start() {
  api = await loadApi();
  let started = false;
  api.onAuthChange((event, user) => {
    if (event === 'PASSWORD_RECOVERY' || (recovering && user)) return showNewPassword();
    if (event === 'SIGNED_OUT') location.reload();
    if (user && !started) { started = true; startApp(user); }
  });
  const user = await api.getUser();
  if (recovering && user) showNewPassword();
  else if (user && !started) { started = true; startApp(user); }
  else if (!user) showLogin();
}

// ============================================================ ログイン

function showLogin() {
  const err = h('div', { class: 'login-error' });
  const email = h('input', { type: 'email', placeholder: 'メールアドレス', autocomplete: 'username', required: true });
  const pass = h('input', { type: 'password', placeholder: 'パスワード', autocomplete: 'current-password', required: true });
  const form = h('form', {
    class: 'login-box',
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      try { await api.signIn(email.value.trim(), pass.value); }
      catch { err.textContent = 'ログインできませんでした。メールアドレスとパスワードを確認してください'; }
    },
  },
  h('h1', { text: 'Outline Todo' }), email, pass,
  h('button', { class: 'btn primary', type: 'submit', text: 'ログイン' }), err,
  h('button', {
    class: 'link-btn', type: 'button', text: 'パスワードを設定・再設定する',
    onclick: async () => {
      if (!email.value) { err.textContent = '先にメールアドレスを入力してください'; return; }
      try { await api.sendReset(email.value.trim()); err.textContent = '再設定用のメールを送りました。メール内のリンクを開いてください'; }
      catch { err.textContent = 'メールを送れませんでした。しばらくしてから再度お試しください'; }
    },
  }));
  $('login').replaceChildren(form);
  $('login').hidden = false;
  $('app').hidden = true;
}

function showNewPassword() {
  const err = h('div', { class: 'login-error' });
  const pass = h('input', { type: 'password', placeholder: '新しいパスワード(8文字以上)', autocomplete: 'new-password', minlength: '8', required: true });
  const form = h('form', {
    class: 'login-box',
    onsubmit: async (e) => {
      e.preventDefault();
      try { await api.updatePassword(pass.value); location.replace(location.pathname); }
      catch (ex) { err.textContent = `設定できませんでした: ${ex.message ?? ''}`; }
    },
  }, h('h1', { text: '新しいパスワード' }), pass, h('button', { class: 'btn primary', type: 'submit', text: '設定する' }), err);
  $('login').replaceChildren(form);
  $('login').hidden = false;
  $('app').hidden = true;
}

// ============================================================ アプリ本体

async function startApp(user) {
  $('login').hidden = true;
  $('app').hidden = false;
  initAttachments(api, user.id);

  library.initLibrary(api, {
    tree: $('tree'),
    currentDocId: () => outline.currentDoc()?.id,
    onRenamed: () => outline.refreshTitle(),
    onDeleted: (d) => {
      if (outline.currentDoc()?.id === d.id) {
        const next = library.allDocs().find((x) => x.id !== d.id);
        location.hash = next ? `#/d/${next.id}` : '';
        if (!next) route();
      }
    },
  });

  outline.initOutline({
    api,
    library,
    page: $('page'),
    title: $('title'),
    titleNote: $('title-note'),
    outline: $('outline'),
    crumbs: $('crumbs'),
    onStatus: setStatus,
    onTitleChange: () => library.render(),
    onSelection: (count) => onSelectionChange(count),
    onOffline: enterOffline,
  });

  views.initViews(api, {
    view: $('view'), crumbs: $('crumbs'),
    onChanged: () => { viewChanged = true; library.loadLibrary().catch(() => {}); },
  });
  initImporter(api, library, async () => { await library.loadLibrary(); refreshTags(); });

  setupChrome(user);
  setupToolbar();

  try {
    if (await library.loadLibrary()) enterOffline();
  } catch (err) {
    console.error(err);
    toast(navigator.onLine ? 'データを読み込めませんでした。Supabase の設定を確認してください' : 'オフラインで、端末に保存された内容もありません', 8000);
    return;
  }
  if (offline) {
    addEventListener('hashchange', route);
    await route();
    return;
  }
  api.subscribe((table, row) => {
    if (table === 'nodes') outline.applyRemoteNode(row);
    else library.applyRemote(table, row);
  }, (status) => {
    if (status === 'SUBSCRIBED') outline.reloadIfIdle();
  });
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) return;
    try { await library.loadLibrary(); } catch {}
    outline.reloadIfIdle();
  });

  addEventListener('hashchange', route);
  await route();
  refreshTags();
  backfillIndex();
  purgeOldTrash();
}

// ゴミ箱で30日を過ぎたものを完全に削除する(1日1回)
async function purgeOldTrash() {
  const KEY = 'todo.purgedOn';
  const today = new Date().toDateString();
  try { if (localStorage.getItem(KEY) === today) return; } catch {}
  try {
    await api.purgeTrash(new Date(Date.now() - views.TRASH_DAYS * 86400000).toISOString());
    try { localStorage.setItem(KEY, today); } catch {}
  } catch (err) { console.error(err); }
}

// サイドバーのタグ一覧と、入力補完用のタグを読み直す
async function refreshTags() {
  const tags = await views.renderTagList($('tags'));
  outline.setKnownTags(tags);
}

// 期日・タグの索引が入る前に書かれた項目に、索引を付ける(初回だけ)
async function backfillIndex() {
  const KEY = 'todo.indexed.v1';
  try { if (localStorage.getItem(KEY)) return; } catch {}
  try {
    const rows = await api.nodesNeedingIndex();
    if (rows.length) { await api.upsertNodes(rows); refreshTags(); }
    try { localStorage.setItem(KEY, '1'); } catch {}
  } catch (err) { console.error(err); }
}

let viewChanged = false;
let offline = false;

// 通信できないときは、端末に保存した内容を閲覧のみで表示する
function enterOffline() {
  if (offline) return;
  offline = true;
  outline.setReadOnly(true);
  $('offline-banner').hidden = false;
  document.body.classList.add('offline');
}

addEventListener('online', () => { if (offline) location.reload(); });

if ('serviceWorker' in navigator && (location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname))) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('service worker', err));
}

let routing = Promise.resolve();
function route() {
  routing = routing.then(doRoute).catch((err) => { console.error(err); toast('読み込みに失敗しました'); });
  return routing;
}

async function doRoute() {
  const hash = location.hash;
  // 検索・期日一覧
  const sm = /^#\/search\/(.*)$/.exec(hash);
  if (sm || hash === '#/due' || hash === '#/trash') {
    await outline.flush();
    closeSidebar();
    showView(true);
    const name = sm ? 'search' : hash.slice(2);
    if (sm) await views.renderSearch(decodeURIComponent(sm[1]));
    else if (name === 'due') await views.renderDue();
    else await views.renderTrash();
    document.title = `${{ search: '検索', due: '期日一覧', trash: 'ゴミ箱' }[name]} - Outline Todo`;
    markNav(`nav-${name}`);
    refreshTags();
    return;
  }
  const m = /^#\/d\/([0-9a-f-]{36})(?:\/([0-9a-f-]{36}))?(?:\?focus=([0-9a-f-]{36}))?/.exec(hash);
  let docId = m?.[1];
  const zoom = m?.[2] ?? null;
  const focus = m?.[3] ?? null;
  if (!docId || !library.getDoc(docId)) {
    let last = null;
    try { last = localStorage.getItem(LAST_DOC_KEY); } catch {}
    const d = library.getDoc(last) ?? library.allDocs()[0] ?? await library.createDoc('はじめてのドキュメント');
    location.replace(`#/d/${d.id}`);
    return;
  }
  try { localStorage.setItem(LAST_DOC_KEY, docId); } catch {}
  closeSidebar();
  const fromView = showView(false);
  // 一覧で完了や期日を変えたあとは読み直す
  if (outline.currentDoc()?.id !== docId || (fromView && viewChanged)) {
    viewChanged = false;
    await outline.openDoc(library.getDoc(docId), focus ? null : zoom);
  } else if (outline.currentZoom() !== zoom && !focus) outline.setZoom(zoom);
  if (focus) outline.revealNode(focus);
  $('toggle-checked').textContent = outline.currentDoc().show_checked ? '完了を隠す' : '完了を表示';
  markNav(null);
  library.render();
  refreshTags();
  document.title = `${outline.currentDoc().title || '無題'} - Outline Todo`;
}

// 文書の画面と、検索・期日一覧の画面を切り替える。切り替え前が一覧なら true
function showView(on) {
  const wasView = !$('view').hidden;
  $('view').hidden = !on;
  $('page').hidden = on;
  $('toggle-checked').hidden = on;
  document.body.classList.toggle('in-view', on);
  if (on) document.activeElement?.blur?.();
  return wasView;
}

function markNav(id) {
  for (const el of document.querySelectorAll('.nav-item')) el.classList.toggle('active', el.id === id);
}

function setStatus(s) {
  const el = $('status');
  el.dataset.state = s;
  el.textContent = { saving: '保存中…', saved: '保存済み', error: '保存できていません(再試行中)' }[s];
}

function openSidebar() { document.body.classList.add('sidebar-open'); }

// PC では左のファイル一覧を隠す / 出す。スマホでは引き出しを開け閉めする
function toggleSidebar() {
  if (matchMedia('(max-width: 760px)').matches) document.body.classList.toggle('sidebar-open');
  else document.body.classList.toggle('sidebar-hidden');
}

// Ctrl+O: ドキュメントを名前で探して開く
function openFinder() {
  if (document.querySelector('.finder')) return;
  const prev = document.activeElement;
  const docs = library.docOptions();
  let matches = docs;
  let active = 0;
  const input = h('input', { class: 'finder-input', type: 'text', placeholder: 'ドキュメント名で探す', autocomplete: 'off' });
  const list = h('div', { class: 'modal-list finder-list' });
  const close = (restore = true) => { overlay.remove(); if (restore && prev?.isConnected) prev.focus({ preventScroll: true }); };
  const open = (d) => { close(false); location.hash = `#/d/${d.value}`; };
  const render = () => {
    list.textContent = '';
    matches.forEach((d, i) => list.append(h('button', {
      class: 'modal-item' + (i === active ? ' active' : ''), type: 'button', onclick: () => open(d),
    }, d.label)));
    if (!matches.length) list.append(h('div', { class: 'finder-empty', text: '見つかりません' }));
    list.children[active]?.scrollIntoView({ block: 'nearest' });
  };
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    matches = q ? docs.filter((d) => d.label.toLowerCase().includes(q)) : docs;
    active = 0;
    render();
  });
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, matches.length - 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); render(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (matches[active]) open(matches[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  });
  const overlay = h('div', { class: 'modal-overlay finder', onclick: (e) => { if (e.target === overlay) close(); } },
    h('div', { class: 'modal' }, h('div', { class: 'modal-title', text: 'ドキュメントを開く' }), h('div', { class: 'finder-field' }, input), list));
  document.body.append(overlay);
  render();
  input.focus();
}
function closeSidebar() { document.body.classList.remove('sidebar-open'); }

function setupChrome(user) {
  $('menu-btn').onclick = toggleSidebar;
  $('scrim').onclick = closeSidebar;
  $('new-doc').onclick = async () => {
    const d = await library.createDoc('');
    location.hash = `#/d/${d.id}`;
    setTimeout(() => $('title').focus(), 300);
  };
  $('new-folder').onclick = () => library.newFolder();
  $('help-btn').onclick = showShortcuts;
  $('import-btn').onclick = showImporter;
  $('notify-btn').onclick = () => showNotifySettings(api);
  listenNotificationClicks();
  addEventListener('keydown', (e) => {
    if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
    const run = (fn) => { e.preventDefault(); fn(); };
    if (e.key === '/' || e.code === 'Slash') return run(showShortcuts);
    // ブラウザの「ページを保存」の代わりに、すぐ保存する
    if (!e.shiftKey && e.code === 'KeyS') return run(async () => { await outline.flush(); toast('保存しました', 1200); });
    if (e.shiftKey && e.code === 'KeyF') return run(toggleSidebar);
    if (!e.shiftKey && e.code === 'KeyO') return run(openFinder);
    if (e.shiftKey && e.code === 'KeyM') return run(() => outline.moveFocusedToDocument());
    if (!e.shiftKey && e.code === 'KeyF') return run(() => { location.hash = '#/search/'; });
  });
  $('toggle-checked').onclick = () => {
    const d = outline.currentDoc();
    if (!d) return;
    outline.setShowChecked(!d.show_checked);
    $('toggle-checked').textContent = d.show_checked ? '完了を隠す' : '完了を表示';
  };
  $('user-email').textContent = user.email ?? '';
  $('logout').onclick = async () => { await outline.flush(); await cacheClear(); await api.signOut(); };

  // 画面左端からのスワイプでサイドバーを開く
  let sx = null;
  addEventListener('touchstart', (e) => {
    const t = e.touches[0];
    sx = t.clientX < 24 ? { x: t.clientX, y: t.clientY } : null;
  }, { passive: true });
  addEventListener('touchmove', (e) => {
    if (!sx) return;
    const t = e.touches[0];
    if (t.clientX - sx.x > 60 && Math.abs(t.clientY - sx.y) < 40) { openSidebar(); sx = null; }
  }, { passive: true });
}

// ============================================================ スマホ用ツールバー

let onSelectionChange = () => {};

function setupToolbar() {
  const bar = $('toolbar');
  const act = (fn) => () => {
    const f = outline.focusForAttach();
    if (!f?.id) return;
    fn(f);
  };
  const editButtons = [
    ['⇤', 'アウトデント', act((f) => outline.outdent(f.id))],
    ['⇥', 'インデント', act((f) => outline.indent(f.id))],
    ['↑', '上へ移動', act((f) => outline.moveUp(f.id))],
    ['↓', '下へ移動', act((f) => outline.moveDown(f.id))],
    ['☐', 'チェックボックス', act((f) => outline.toggleCheckbox(f.id))],
    ['✓', '完了', act((f) => outline.toggleChecked(f.id))],
    ['📅', '期日', act((f) => outline.pickDate(f.id, document.activeElement))],
    ['📎', '添付', act((f) => outline.pickFiles({ ...f, field: f.field === 'note' ? 'note' : 'content' }))],
    ['✎', 'メモ', act((f) => outline.toggleNote(f.id, f.field))],
    ['↶', '元に戻す', () => outline.undo()],
    ['↷', 'やり直す', () => outline.redo()],
    ['⌄', '入力を閉じる', () => document.activeElement?.blur()],
  ];
  const sel = (a) => () => outline.selectionAction(a);
  const selButtons = [
    ['✕', '選択をやめる', () => outline.clearSelection(null)],
    ['⇤', 'アウトデント', sel('outdent')],
    ['⇥', 'インデント', sel('indent')],
    ['↑', '上へ移動', sel('up')],
    ['↓', '下へ移動', sel('down')],
    ['✓', '完了', sel('check')],
    ['⧉', 'コピー', sel('copy')],
    ['✂', '切り取り', sel('cut')],
    ['📄', '別のドキュメントへ移動', sel('move-doc')],
    ['🗑', '削除', sel('delete')],
  ];
  const makeButtons = (list, cls) => list.map(([label, title, fn]) => {
    const b = h('button', { type: 'button', class: `tb-btn ${cls}`, title, 'aria-label': title, text: label });
    // ボタンを押してもキーボードが閉じないようにフォーカスを奪わせない
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', fn);
    return b;
  });
  const count = h('span', { class: 'tb-count tb-sel' });
  bar.append(...makeButtons(editButtons, 'tb-edit'), count, ...makeButtons(selButtons, 'tb-sel'));

  const editing = () => {
    const a = document.activeElement;
    return !!a && (a.closest?.('#outline') || a.id === 'title-note' || (a.id === 'title' && outline.currentZoom()));
  };
  const update = () => {
    const selecting = outline.isSelecting();
    const show = selecting || (isTouch() && editing());
    bar.hidden = !show;
    bar.classList.toggle('selecting', selecting);
    document.body.classList.toggle('toolbar-shown', show);
    if (!show || !window.visualViewport) return;
    const vv = window.visualViewport;
    const bottom = window.innerHeight - vv.height - vv.offsetTop;
    bar.style.transform = `translateY(${-Math.max(0, bottom)}px)`;
  };
  onSelectionChange = (n) => {
    count.textContent = n ? `${n}項目` : '';
    update();
  };
  document.addEventListener('focusin', update);
  document.addEventListener('focusout', () => setTimeout(update, 50));
  window.visualViewport?.addEventListener('resize', update);
  window.visualViewport?.addEventListener('scroll', update);
}

start();
