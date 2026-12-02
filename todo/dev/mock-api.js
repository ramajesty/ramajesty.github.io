// 開発用: Supabase の代わりにブラウザ内で動く模擬 API(localhost で ?mock を付けたときだけ使う)
import { indexFields } from '../js/syntax.js';
const KEY = 'todo.mock';
const USER = { id: '00000000-0000-4000-8000-000000000001', email: 'dev@example.com' };

export function createMockApi() {
  let db;
  try { db = JSON.parse(localStorage.getItem(KEY)); } catch {}
  db ||= { folders: {}, documents: {}, nodes: {}, attachments: {} };
  const files = new Map();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch {} };
  const now = () => new Date().toISOString();
  const delay = (v) => new Promise((r) => setTimeout(() => r(v), 30));
  const listeners = [];
  const emit = (table, row) => setTimeout(() => listeners.forEach((l) => l(table, structuredClone(row), 'UPDATE')), 50);
  const upsert = (table, row) => {
    const prev = db[table][row.id];
    db[table][row.id] = { user_id: USER.id, created_at: prev?.created_at ?? now(), ...prev, ...row, updated_at: now() };
    emit(table, db[table][row.id]);
  };
  window.__mockDb = db;
  // 削除されていない文書の、削除されていない項目(documents の名前つき)
  const liveNodes = () => Object.values(db.nodes)
    .filter((n) => !n.deleted_at && db.documents[n.document_id] && !db.documents[n.document_id].deleted_at)
    .map((n) => ({ ...n, documents: { title: db.documents[n.document_id].title, deleted_at: null } }));
  window.__mockRemote = (table, row) => { upsert(table, row); save(); };

  // オフライン(navigator.onLine が false)のときは、本物と同じく通信失敗にする
  const offlineAware = (apiObj) => new Proxy(apiObj, {
    get(target, prop) {
      const v = target[prop];
      if (typeof v !== 'function' || ['getUser', 'onAuthChange', 'subscribe'].includes(prop)) return v;
      return (...args) => (navigator.onLine ? v.apply(target, args) : Promise.reject(new TypeError('Failed to fetch')));
    },
  });

  return offlineAware({
    getUser: async () => (sessionStorage.getItem('mock.signedOut') ? null : USER),
    onAuthChange() {},
    async signIn() { sessionStorage.removeItem('mock.signedOut'); location.reload(); },
    async sendReset() {},
    async updatePassword() {},
    async signOut() { sessionStorage.setItem('mock.signedOut', '1'); location.reload(); },

    listFolders: () => delay(Object.values(db.folders).filter((r) => !r.deleted_at).map((r) => ({ ...r }))),
    listDocuments: () => delay(Object.values(db.documents).filter((r) => !r.deleted_at).map((r) => ({ ...r }))),
    async saveFolder(row) { upsert('folders', row); save(); await delay(); },
    async saveDocument(row) { upsert('documents', row); save(); await delay(); },
    loadNodes: (docId) => delay(Object.values(db.nodes).filter((r) => r.document_id === docId && !r.deleted_at).map((r) => ({ ...r }))),
    async upsertNodes(rows) {
      if (window.__mockFail) { await delay(); throw new Error('mock failure'); }
      for (const r of rows) upsert('nodes', { ...r, ...indexFields(r) });
      save();
      await delay();
    },
    async searchNodes({ words = [], tag = null, includeChecked = false, limit = 300 }) {
      await delay();
      return liveNodes().filter((n) => (includeChecked || !n.checked)
        && words.every((w) => `${n.content}\n${n.note}`.toLowerCase().includes(w.toLowerCase()))
        && (!tag || (n.tags || []).includes(tag))).slice(0, limit);
    },
    async dueNodes({ includeChecked = false }) {
      await delay();
      return liveNodes().filter((n) => n.due_at && (includeChecked || !n.checked)).sort((a, b) => a.due_at.localeCompare(b.due_at));
    },
    async listTags() {
      await delay();
      const counts = new Map();
      for (const n of liveNodes()) if (!n.checked) for (const t of n.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
      return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count);
    },
    loadNodesByIds: (ids) => delay(ids.map((id) => db.nodes[id]).filter(Boolean).map((r) => ({ ...r }))),
    async updateNode(id, fields) {
      const n = db.nodes[id];
      upsert('nodes', { ...n, ...fields, ...('content' in fields ? indexFields({ ...n, ...fields }) : {}) });
      save();
      await delay();
    },
    nodesNeedingIndex: () => delay([]),
    async listTrash(since) {
      await delay();
      const byTime = (a, b) => b.deleted_at.localeCompare(a.deleted_at);
      const docs = Object.values(db.documents).filter((d) => d.deleted_at && d.deleted_at >= since).sort(byTime);
      const folders = Object.values(db.folders).filter((f) => f.deleted_at && f.deleted_at >= since).sort(byTime);
      const nodes = Object.values(db.nodes).filter((n) => n.deleted_at && n.deleted_at >= since
        && db.documents[n.document_id] && !db.documents[n.document_id].deleted_at)
        .map((n) => ({ ...n, documents: { title: db.documents[n.document_id].title, deleted_at: null } })).sort(byTime);
      return { docs, folders, nodes };
    },
    loadNodesDeletedAt: (docId, at) => delay(Object.values(db.nodes).filter((n) => n.document_id === docId && n.deleted_at === at).map((n) => ({ id: n.id, parent_id: n.parent_id }))),
    async restoreRows(table, ids) { for (const id of ids) if (db[table][id]) upsert(table, { ...db[table][id], deleted_at: null }); save(); await delay(); },
    async hardDelete(table, ids) {
      for (const id of ids) {
        delete db[table][id];
        if (table === 'documents') for (const n of Object.values(db.nodes)) if (n.document_id === id) delete db.nodes[n.id];
      }
      save(); await delay();
    },
    async purgeTrash(before = null) {
      for (const table of ['nodes', 'documents', 'folders']) {
        for (const r of Object.values(db[table])) if (r.deleted_at && (!before || r.deleted_at < before)) delete db[table][r.id];
      }
      save(); await delay();
    },
    loadAttachments: (ids) => delay(ids.map((id) => db.attachments[id]).filter(Boolean).map((r) => ({ ...r }))),
    async insertAttachment(row) { db.attachments[row.id] = { user_id: USER.id, ...row }; save(); await delay(); },
    async uploadFile(path, blob) { files.set(path, blob); await delay(); },
    async signedUrls(paths) {
      await delay();
      return Object.fromEntries(paths.filter((p) => files.has(p)).map((p) => [p, URL.createObjectURL(files.get(p))]));
    },
    async downloadUrl(path) { return URL.createObjectURL(files.get(path) ?? new Blob(['missing'])); },
    // 通知: 設定と端末登録は localStorage に、テスト通知はこのブラウザに直接出す
    async getNotifySettings() { await delay(); return db.notify?.settings ? { ...db.notify.settings } : null; },
    async saveNotifySettings(row) { db.notify ||= { subs: {} }; db.notify.settings = { ...db.notify.settings, ...row }; save(); await delay(); },
    async listPushSubscriptions() { await delay(); return Object.values(db.notify?.subs ?? {}); },
    async savePushSubscription(row) {
      db.notify ||= { subs: {} };
      db.notify.subs[row.endpoint] = { id: row.endpoint, created_at: now(), ...row }; save(); await delay();
    },
    async deletePushSubscription(endpoint) { delete db.notify?.subs[endpoint]; save(); await delay(); },
    async callNotify(action) {
      await delay();
      if (action === 'key') return { publicKey: 'BF08Z5u0idQKcWlO6HMpr4mHYGXqXSVzlKNNwuYWFrm8fWJKRr4fJQEHy3iqlWXHCG34-uBqna6ezegcIoQf-T4' };
      const devices = Object.keys(db.notify?.subs ?? {}).length;
      if (devices) {
        const reg = await navigator.serviceWorker.ready;
        await reg.showNotification('🔔 テスト通知', { body: 'この端末で通知を受け取れます', tag: 'test', data: { url: `${location.origin}${location.pathname}${location.search}#/due` } });
      }
      return { ok: true, sent: devices, devices };
    },
    subscribe(onChange, onStatus) {
      listeners.push(onChange);
      setTimeout(() => onStatus?.('SUBSCRIBED'), 10);
      return () => {};
    },
  });
}
