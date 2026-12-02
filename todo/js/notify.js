// 通知の設定画面。端末の登録(プッシュ通知の購読)と、朝のまとめ・時刻前の通知の設定。
// 実際の送信は Supabase の Edge Function「notify」が5分ごとに行う。
import { h, toast } from './util.js';

const DEFAULTS = {
  morning_enabled: true, morning_time: '08:00', weekdays_only: false, remind_enabled: true, remind_before: 15,
};
const BEFORE = [0, 5, 10, 15, 30, 60];

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || isIos() ? 'iPad' : /Android/.test(ua) ? 'Android'
    : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : 'PC';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : '';
  return [os, isStandalone() ? 'アプリ' : br].filter(Boolean).join(' ');
}

// この端末で通知を受け取れない理由(受け取れるなら null)
function unsupportedReason() {
  if (isIos() && !isStandalone()) {
    return 'iPhone / iPad では、Safari の共有ボタン →「ホーム画面に追加」で追加したアプリを開いて、そこから設定してください(iOS 16.4 以降)。';
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'このブラウザは通知に対応していません。';
  }
  return null;
}

const b64uToBytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));
const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sameKey = (buf, key) => !!buf && b64u(buf) === key;

const withTimeout = (promise, ms, message) => Promise.race([
  promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
]);

function subRow(sub) {
  const j = sub.toJSON();
  return { endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth, app_url: location.origin + location.pathname, label: deviceLabel() };
}

async function currentSubscription() {
  if (unsupportedReason()) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

export async function showNotifySettings(api) {
  if (document.querySelector('.notify-modal')) return;
  const close = () => { overlay.remove(); removeEventListener('keydown', onKey, true); };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };

  const deviceStatus = h('div', { class: 'notify-status', text: '確認しています…' });
  const deviceBtn = h('button', { class: 'btn small primary', type: 'button', hidden: true });
  const testBtn = h('button', { class: 'btn small', type: 'button', text: 'テスト通知を送る', hidden: true });
  const devices = h('div', { class: 'notify-sub notify-devices' });
  const form = h('div', { class: 'notify-form' });
  const error = h('div', { class: 'notify-error', hidden: true });

  const overlay = h('div', { class: 'modal-overlay', onclick: (e) => { if (e.target === overlay) close(); } },
    h('div', { class: 'modal notify-modal', role: 'dialog', 'aria-label': '通知の設定' },
      h('div', { class: 'modal-title', text: '🔔 通知の設定' }),
      h('div', { class: 'notify-body' },
        h('section', { class: 'notify-section' },
          h('h3', { text: 'この端末' }),
          deviceStatus,
          h('div', { class: 'notify-row' }, deviceBtn, testBtn),
          devices),
        h('section', { class: 'notify-section' },
          h('h3', { text: '通知する内容' }),
          form),
        error),
      h('div', { class: 'modal-actions' }, h('button', { class: 'btn', type: 'button', text: '閉じる', onclick: close }))));
  addEventListener('keydown', onKey, true);
  document.body.append(overlay);

  const showError = (err) => {
    console.warn('notify', err);
    const msg = String(err?.message || err);
    error.hidden = false;
    error.textContent = /notify_settings|push_subscriptions|relation|schema cache|404|Failed to send|FunctionsFetchError|not found/i.test(msg)
      ? `通知の準備(Supabase 側の設定)がまだ済んでいないようです。(${msg})`
      : `うまくいきませんでした: ${msg}`;
  };

  // ---- 設定フォーム
  let settings = { ...DEFAULTS };
  try { settings = { ...DEFAULTS, ...(await api.getNotifySettings()) }; } catch (err) { showError(err); }
  const save = async (patch) => {
    Object.assign(settings, patch);
    try {
      await api.saveNotifySettings({
        morning_enabled: settings.morning_enabled, morning_time: settings.morning_time, weekdays_only: settings.weekdays_only,
        remind_enabled: settings.remind_enabled, remind_before: settings.remind_before,
        tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Tokyo',
      });
      error.hidden = true;
      toast('通知の設定を保存しました', 1200);
    } catch (err) { showError(err); }
  };
  const check = (key, label) => h('label', { class: 'notify-check' },
    h('input', { type: 'checkbox', checked: settings[key], onchange: (e) => { save({ [key]: e.target.checked }); sync(); } }), label);
  const time = h('input', { type: 'time', class: 'notify-time', value: settings.morning_time, step: 300,
    onchange: (e) => { if (e.target.value) save({ morning_time: e.target.value }); } });
  const before = h('select', { class: 'notify-select', onchange: (e) => save({ remind_before: +e.target.value }) },
    BEFORE.map((m) => h('option', { value: m, selected: m === +settings.remind_before, text: m ? `${m}分前` : 'ちょうど' })));
  const morningOpts = h('div', { class: 'notify-opts' }, h('span', { text: '時刻' }), time, check('weekdays_only', '平日だけ'));
  const remindOpts = h('div', { class: 'notify-opts' }, before);
  const sync = () => {
    morningOpts.classList.toggle('off', !settings.morning_enabled);
    remindOpts.classList.toggle('off', !settings.remind_enabled);
  };
  form.append(
    check('morning_enabled', '朝のまとめ'),
    h('div', { class: 'notify-sub', text: '今日が期日の項目と、期限切れの項目をまとめて知らせます(該当がない日は送りません)' }),
    morningOpts,
    check('remind_enabled', '時刻つきの期日の前に知らせる'),
    h('div', { class: 'notify-sub', text: '!(2026-12-05 14:00) のように時刻を書いた項目が対象です' }),
    remindOpts,
    h('div', { class: 'notify-sub notify-foot', text: '5分ごとに確認して送るため、数分遅れることがあります。完了した項目には通知しません。' }));
  sync();

  // ---- この端末の登録
  const refreshDevices = async () => {
    try {
      const list = await api.listPushSubscriptions();
      devices.textContent = list.length ? `登録済みの端末: ${list.map((s) => s.label || '端末').join('、')}` : '登録済みの端末はありません';
    } catch (err) { showError(err); }
  };
  const render = async () => {
    const reason = unsupportedReason();
    if (reason) {
      deviceStatus.textContent = reason;
      deviceBtn.hidden = testBtn.hidden = true;
      return;
    }
    const sub = await currentSubscription();
    if (Notification.permission === 'denied') {
      deviceStatus.textContent = '通知がブロックされています。ブラウザ(または端末)の設定で、このサイトの通知を許可してください。';
      deviceBtn.hidden = testBtn.hidden = true;
    } else if (sub) {
      deviceStatus.textContent = '✅ この端末で通知を受け取ります';
      deviceBtn.textContent = 'この端末の通知を止める';
      deviceBtn.className = 'btn small';
      deviceBtn.hidden = testBtn.hidden = false;
    } else {
      deviceStatus.textContent = 'この端末ではまだ通知を受け取りません';
      deviceBtn.textContent = 'この端末で通知を受け取る';
      deviceBtn.className = 'btn small primary';
      deviceBtn.hidden = false;
      testBtn.hidden = true;
    }
  };

  const subscribe = async () => {
    // iPhone では、許可を求める処理をボタンを押した直後に呼ぶ必要がある
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { await render(); return; }
    const { publicKey } = await api.callNotify('key');
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (sub && !sameKey(sub.options?.applicationServerKey, publicKey)) { await sub.unsubscribe(); sub = null; }
    sub ||= await withTimeout(reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) }), 30000,
      '通知サービスにつながりませんでした。通信状態を確かめて、もう一度お試しください。');
    await api.savePushSubscription(subRow(sub));
    // 設定がまだなければ既定値で作る(送信対象になる)
    await save({});
    toast('この端末で通知を受け取れるようにしました');
  };
  const unsubscribe = async () => {
    const sub = await currentSubscription();
    if (!sub) return;
    await api.deletePushSubscription(sub.endpoint);
    await sub.unsubscribe();
    toast('この端末の通知を止めました');
  };

  deviceBtn.onclick = async () => {
    deviceBtn.disabled = true;
    try {
      if (await currentSubscription()) await unsubscribe();
      else await subscribe();
    } catch (err) { showError(err); }
    deviceBtn.disabled = false;
    await render();
    await refreshDevices();
  };
  testBtn.onclick = async () => {
    testBtn.disabled = true;
    try {
      const r = await api.callNotify('test');
      toast(r.sent ? `テスト通知を送りました(${r.sent}台)` : '送れる端末がありませんでした');
    } catch (err) { showError(err); }
    testBtn.disabled = false;
  };

  await render();
  // 登録済みなのにサーバー側の記録が消えていた(期限切れで削除された等)ときは登録し直す
  try {
    const sub = await currentSubscription();
    if (sub && Notification.permission === 'granted') await api.savePushSubscription(subRow(sub));
  } catch (err) { showError(err); }
  await refreshDevices();
}

// 通知をタップして開いたとき、Service Worker から開く場所を受け取る
export function listenNotificationClicks() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type !== 'open-url') return;
    const url = new URL(e.data.url, location.href);
    if (url.hash && url.hash !== location.hash) location.hash = url.hash;
  });
}
