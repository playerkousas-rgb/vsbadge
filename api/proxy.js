// Vercel 同源 Proxy — 多旅團 GAS 安全轉發層
//
// 架構：
//   瀏覽器 ──同源 POST──▶ /api/proxy ──伺服器端──▶ 已登記旅團的 GAS /exec ──▶ Google Sheet
//
// 安全原則：
//   1. 前端只提交 troopId，永不提交後端 URL（杜絕 SSRF / Open Proxy）
//   2. GAS URL 全部由伺服器端可信 Registry（TROOP_* env）解析
//   3. 只接受白名單 HTTPS GAS /exec URL（見 api/_registry.js isTrustedExecUrl）
//   4. 只接受 action 白名單；寫入／讀取類 action 必須附帶 token 字串（真偽由 GAS 驗證）
//   5. 永不在 log 記錄 token／密碼／apikey／payload 內容
//

import { getTrustedTroop, isTrustedExecUrl, normalizeGasUrl } from './_registry.js';
import { accountId, isSuperId, checkSuperPassword, superConfigured, sealSuper, openSuper } from './_super.js';

export const config = { maxDuration: 60 };

// ---- 可調參數（皆可由 Vercel env 覆寫）----
const UPSTREAM_TIMEOUT_MS = (() => {
  const v = parseInt(process.env.VSBADGE_PROXY_TIMEOUT_MS || '45000', 10);
  if (Number.isNaN(v)) return 45000;
  return Math.max(1000, Math.min(55000, v));
})();
// 密碼 KDF 緩慢偵測：login／changePassword／resetPassword／completePasswordReset 超過呢個毫秒
// 就記 slow_password_kdf（只記 metadata：旅團、action、毫秒、GS 版本，永不記密碼／token）。
// 舊版 GS 用 120,000 迭代 PBKDF2，每次登入 12–20 秒；新版 10,000 迭代約 1–2 秒。
// 事後喺 Vercel Runtime Logs 搜 "slow_password_kdf" 就知邊個旅團仲未更新 GS。
// 設 VSBADGE_SLOW_KDF_MS=0 可記錄每一次密碼操作（除錯用）。
const SLOW_KDF_MS = (() => {
  const v = parseInt(process.env.VSBADGE_SLOW_KDF_MS || '8000', 10);
  if (Number.isNaN(v)) return 8000;
  return Math.max(0, Math.min(55000, v));
})();
const KDF_ACTIONS = new Set(['login', 'changePassword', 'resetPassword', 'completePasswordReset']);
const MAX_DATA_BYTES = 2 * 1024 * 1024; // 單次請求 data 上限（bulkAddUsers 一批 100 人 << 1MB）

// 中央管理員收件匣（新旅團接入申請及統一回報）。目的地是伺服器端固定常數，不由用戶輸入決定。
// 標準環境變數名為 SCOUT_ADMIN_API；同時相容 VSBADGE_ADMIN_API 與 SCOUTBADGE_ADMIN_API，未設時使用內建預設值。
const SCOUT_ADMIN_API_DEFAULT =
  'https://script.google.com/macros/s/AKfycbxj5BDDGgjs559smkK4Z5aYImWYeXbN5af8U1ObON0z9WnsN6QJW4I1XWolhs5kQ_H-UQ/exec';

function getScoutAdminApi() {
  return String(
    process.env.SCOUT_ADMIN_API ||
    process.env.VSBADGE_ADMIN_API ||
    process.env.SCOUTBADGE_ADMIN_API ||
    SCOUT_ADMIN_API_DEFAULT
  ).trim();
}

// ---- action 白名單（對照 Code.gs doGet/doPost）----
// 公開（無需 token）
// ecStatus 只回報 GS 程式／初始化版本（無敏感資料），API Key 由伺服器端注入，供未登入前嘅版本公告核對
export const PUBLIC_ACTIONS = new Set(['login', 'apply', 'getLoginMode', 'ecStatus', 'requestPasswordReset', 'completePasswordReset']);
// 需要登入 token 的旅團內操作
export const TOKEN_ACTIONS = new Set([
  'logout', 'load', 'getConfig', 'getMembers', 'getOtherBadges',
  'save', 'saveOtherBadge', 'requestComplete',
  'getPendingRequests', 'reviewRequest',
  'getLogRecords', 'saveLogRecord', 'deleteLogRecord',
  'requestLogRecord', 'getLogRequests', 'reviewLogRequest', 'cancelLogRequest',
  'getAllUsers', 'addMember', 'addUser', 'bulkAddUsers',
  'resetPassword', 'updateUserProfile', 'setUserStatus', 'deleteUser',
  'getApplications', 'reviewApplication',
  'updateUserRole', 'updatePermissions', 'updateConfig',
  'changePassword', 'getAuditLog'
]);
// Proxy 內部特殊 action（不轉發去旅團 GAS）
const LOCAL_ACTIONS = new Set(['submitRegistration', 'submitFeedback']);
// GAS 端以 doGet 處理的 action（其餘一律 POST 去 doPost）
const GET_ACTIONS = new Set(['load', 'getLoginMode']);

function sendJson(res, status, obj) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(status).json(obj);
}

function safeLog(fields) {
  // 只記錄 metadata，絕不記錄 token／密碼／apikey／payload
  try { console.log(JSON.stringify({ svc: 'vsbadge-proxy', ...fields })); } catch (e) { /* ignore */ }
}

async function readRawBody(req) {
  if (req.body && typeof req.body === 'object') return req.body; // Vercel 已解析 JSON
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return null; } }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_DATA_BYTES + 1024) return null;
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { return null; }
}

// 轉發到指定 GAS URL；redirect: 'follow' 讓 Node fetch 在伺服器端跟隨 GAS 的 302
async function callUpstream(url, { method, params, payload }) {
  const init = { method, redirect: 'follow', signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) };
  let target = url;
  if (method === 'GET') {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'object') continue; // query 只放簡單值
      qs.set(k, String(v));
    }
    target = url + (url.includes('?') ? '&' : '?') + qs.toString();
  } else {
    init.headers = { 'Content-Type': 'text/plain;charset=utf-8' }; // 與前端舊寫法一致，GAS postData.contents 原樣收到
    init.body = JSON.stringify(payload || {});
  }
  const up = await fetch(target, init);
  const text = await up.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* 非 JSON */ }
  return { status: up.status, json, raw: text };
}

export default async function handler(req, res) {
  const t0 = Date.now();

  // 跨系統相容（VSBOOK 個人電子紀錄冊）：呢個 Proxy 刻意唔檢查 Origin／Sec-Fetch-Site 等
  // 瀏覽器 header。VSBOOK 嘅 /api/vsbadge 由後端 Node fetch 轉發 login／logout／load／
  // requestComplete，伺服器對伺服器請求冇嗰啲 header，必須照常受理。
  // 保安靠：action 白名單＋伺服器端 Registry 解析 GAS URL＋apikey 注入＋GAS token 驗證，
  // 唔係靠瀏覽器 header（嗰啲可以任意偽造，唔係授權依據）。

  // 只接受所需 HTTP method
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    safeLog({ result: 'method_not_allowed', method: req.method, ms: Date.now() - t0 });
    return sendJson(res, 405, { success: false, error: '此 API 只接受 POST 請求' });
  }

  const body = await readRawBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { success: false, error: '請求格式錯誤' });
  }

  const action = String(body.action || '');
  const data = (body.data && typeof body.data === 'object' && !Array.isArray(body.data)) ? { ...body.data } : {};
  const troopId = String(body.troopId || '').trim();

  // 輸入驗證：action 白名單
  if (!PUBLIC_ACTIONS.has(action) && !TOKEN_ACTIONS.has(action) && !LOCAL_ACTIONS.has(action)) {
    safeLog({ result: 'bad_action', action: action.slice(0, 40), ms: Date.now() - t0 });
    return sendJson(res, 400, { success: false, error: '不支援的操作' });
  }
  // 輸入驗證：payload 大小
  let dataBytes = 0;
  try { dataBytes = Buffer.byteLength(JSON.stringify(data), 'utf8'); } catch (e) { dataBytes = MAX_DATA_BYTES + 1; }
  if (dataBytes > MAX_DATA_BYTES) {
    return sendJson(res, 413, { success: false, error: '提交內容過大，請分批處理' });
  }

  // ===== 特殊：新旅團接入申請（轉發去中央管理員收件匣，目的地固定於伺服器端）=====
  if (action === 'submitRegistration') {
    const adminApi = getScoutAdminApi();
    if (!isTrustedExecUrl(adminApi)) {
      safeLog({ result: 'admin_api_misconfig', ms: Date.now() - t0 });
      return sendJson(res, 500, { success: false, error: '伺服器設定錯誤，請聯絡管理員' });
    }
    // Scout Admin GS 的申請契約使用 type: 'apply' 及 backendUrl，成功時回覆
    // { status: 'success', ... }。在此將前端的 scriptUrl 映射為 backendUrl，
    // 並補上預設旅團名稱與 [vsbadge] 備注標記（Scout Admin 旅團登記卡片目前只顯示備注欄且略過空旅團名稱）。
    const clamp = (value, max) => String(value === undefined || value === null ? '' : value).trim().substring(0, max);
    const regTroopId = clamp(data.troopId, 32);
    const rawNote = clamp(data.note, 480);
    // 初始化閘：已在 Vercel Registry 登記的旅團，其後端若尚未完成 initializeSheets()，
    // 不轉交管理員信箱，避免批准後才發現沒有任何帳號。未登記旅團無法經 Proxy 探查
    // 其後端狀態（杜絕 SSRF／用戶不可夾帶後端 URL），視為「未知」而照常轉交，不阻止合法申請。
    // 錯誤訊息不回顯後端網址。
    const troop = getTrustedTroop(regTroopId);
    if (troop) {
      try {
        const probe = await callUpstream(troop.backend, {
          method: 'GET',
          params: { action: 'ecStatus', apikey: troop.apikey }
        });
        const pj = probe && probe.json;
        if (pj && pj.success === true && pj.initRequired === true && !pj.initializedGsVersion) {
          safeLog({ result: 'registration_blocked_uninitialized', troopId: regTroopId, ms: Date.now() - t0 });
          return sendJson(res, 422, { success: false, error: '該旅團後端尚未完成 initializeSheets()，請先在 Google Sheet 執行選單「🔧 初始化／更新」（只會補建缺失結構，不刪改現有資料，不換 API Key），完成後以同一後端網址重新提交接入申請' });
        }
      } catch (e) {
        // Probe 不可達，或舊版後端不回傳 init 欄位＝「未知」，不阻止合法申請；不洩漏後端網址。
      }
    }
    const taggedNote = /^\[vsbadge\]/i.test(rawNote)
      ? rawNote
      : (rawNote ? `[vsbadge] ${rawNote}` : '[vsbadge]');
    const regPayload = {
      type: 'apply',
      troopId: regTroopId,
      troopName: clamp(data.troopName, 100) || (regTroopId ? `第 ${regTroopId} 旅` : ''),
      // 用戶從 Google 部署視窗抄回來的 Workspace 格式（/a/<網域>/…）只轉成相同部署 ID
      // 的公開格式再轉交；不代表已驗證部署或存取權限，其他格式原樣保留交管理員核對。
      backendUrl: normalizeGasUrl(clamp(data.backendUrl || data.scriptUrl, 300)),
      apiKey: clamp(data.apiKey, 120),
      appType: 'vsbadge',
      note: taggedNote.substring(0, 500)
    };
    if (!regPayload.troopId || !regPayload.backendUrl || !regPayload.apiKey) {
      return sendJson(res, 400, { success: false, error: '申請資料不完整' });
    }
    try {
      const up = await callUpstream(adminApi, { method: 'POST', payload: regPayload });
      const accepted = Boolean(up.json) && (up.json.status === 'success' || up.json.success === true);
      if (up.status < 200 || up.status >= 300 || !accepted) {
        safeLog({ result: 'admin_upstream_bad', status: up.status, ms: Date.now() - t0 });
        return sendJson(res, 502, { success: false, error: '申請未能送達管理員，請稍後重試' });
      }
      safeLog({ result: 'registration_ok', status: up.status, ms: Date.now() - t0 });
      return sendJson(res, 200, { success: true, message: '申請已提交' });
    } catch (e) {
      const timeout = e && e.name === 'TimeoutError';
      safeLog({ result: timeout ? 'admin_timeout' : 'admin_fetch_error', ms: Date.now() - t0 });
      return sendJson(res, timeout ? 504 : 502, { success: false, error: timeout ? '提交逾時，請稍後重試' : '申請未能送達管理員，請稍後重試' });
    }
  }

  // ===== Scout Admin 統一回報格式 v1：固定來源與收件端，不經旅團 GAS =====
  if (action === 'submitFeedback') {
    const adminApi = getScoutAdminApi();
    if (!isTrustedExecUrl(adminApi)) {
      safeLog({ result: 'feedback_inbox_misconfig', ms: Date.now() - t0 });
      return sendJson(res, 500, { success: false, deliveryStatus: 'not_sent', error: '回報服務暫時無法使用，請稍後重試' });
    }
    const type = String(data.type || '').trim().toLowerCase();
    const contact = String(data.contact || '').trim().substring(0, 120);
    const troopIdRaw = String(data.troopId || '').trim();
    if (!['issue', 'feedback'].includes(type)) {
      return sendJson(res, 400, { success: false, deliveryStatus: 'not_sent', error: '回報類型不正確' });
    }
    if (contact.length < 3) {
      return sendJson(res, 400, { success: false, deliveryStatus: 'not_sent', error: '請留下聯絡方式，方便通知處理結果' });
    }
    const safeText = (value, limit) => {
      const text = String(value || '').trim().substring(0, limit);
      return /^[=+\-@]/.test(text) ? "'" + text : text;
    };
    const troopId = /^[0-9A-Za-z_-]{1,32}$/.test(troopIdRaw) ? troopIdRaw : '';
    const name = safeText(data.name, 80);
    const common = { type, sourceApp: 'vsbadge', troopId, name, contact: safeText(contact, 120) };
    let payload;
    if (type === 'issue') {
      const title = String(data.title || '').trim().substring(0, 120);
      const desc = String(data.desc || '').trim().substring(0, 2000);
      if (!title || !desc) return sendJson(res, 400, { success: false, deliveryStatus: 'not_sent', error: '請簡單寫下問題及需要的協助' });
      const severity = ['低', '中', '高', '緊急'].includes(String(data.severity || '')) ? String(data.severity) : '中';
      payload = { ...common, title: safeText(title, 120), desc: safeText(desc, 2000), severity };
    } else {
      const content = String(data.content || '').trim().substring(0, 2000);
      if (content.length < 5) return sendJson(res, 400, { success: false, deliveryStatus: 'not_sent', error: '請簡單描述你的意見' });
      const fbType = ['建議', '讚', '批評', '其他'].includes(String(data.fbType || '')) ? String(data.fbType) : '建議';
      payload = { ...common, fbType, content: safeText(content, 2000) };
    }
    try {
      const up = await callUpstream(adminApi, { method: 'POST', payload });
      if (!up.json) {
        safeLog({ result: 'feedback_inbox_bad_response', status: up.status, ms: Date.now() - t0 });
        return sendJson(res, 502, { success: false, deliveryStatus: 'unknown', error: '暫時未能確認回報是否送達' });
      }
      if (up.status < 200 || up.status >= 300 || up.json.status !== 'success') {
        safeLog({ result: 'feedback_inbox_rejected', status: up.status, ms: Date.now() - t0 });
        return sendJson(res, 502, { success: false, deliveryStatus: 'rejected', error: '回報未能送出，請稍後重試' });
      }
      safeLog({ result: 'feedback_received', status: up.status, ms: Date.now() - t0 });
      return sendJson(res, 200, { success: true, deliveryStatus: 'confirmed', message: '已傳送給開發者，請等待通知。' });
    } catch (e) {
      const timeout = e && e.name === 'TimeoutError';
      safeLog({ result: timeout ? 'feedback_timeout' : 'feedback_send_error', ms: Date.now() - t0 });
      return sendJson(res, timeout ? 504 : 502, { success: false, deliveryStatus: 'unknown', error: '暫時未能確認回報是否送達' });
    }
  }

  // ===== 一般旅團 action：必須給 troopId，由伺服器端 Registry 解析 GAS URL =====
  if (!/^[0-9A-Za-z_-]{1,32}$/.test(troopId)) {
    return sendJson(res, 400, { success: false, error: '旅團編號格式不正確' });
  }
  const troop = getTrustedTroop(troopId);
  if (!troop) {
    safeLog({ result: 'unknown_troop', troopId, ms: Date.now() - t0 });
    return sendJson(res, 404, { success: false, error: '找不到此旅團，或旅團後端設定無效，請聯絡管理員' });
  }

  // 不接受用戶自行夾帶驗證票據或覆寫頂層 action。
  delete data.super_ticket;
  delete data.action;
  const superLogin = action === 'login' && isSuperId(data.login_id);
  if (superLogin) {
    if (!superConfigured()) {
      safeLog({ result: 'super_auth_misconfig', troopId, ms: Date.now() - t0 });
      return sendJson(res, 503, { success: false, error: '登入服務暫時無法使用，請聯絡管理員' });
    }
    if (!checkSuperPassword(data.password)) return sendJson(res, 401, { success: false, error: '帳號或密碼錯誤' });
    data.login_id = accountId;
    delete data.password;
    data.super_ticket = sealSuper('login', { troopId, backend: troop.backend, apikey: troop.apikey }, 60);
  }
  if (TOKEN_ACTIONS.has(action)) {
    if (typeof data.token !== 'string' || data.token.length < 8 || data.token.length > 4096 || /\s/.test(data.token)) {
      return sendJson(res, 401, { success: false, error: '未登入或登入已過期，請重新登入' });
    }
    if (data.token.startsWith('vs1.')) {
      const session = openSuper('session', data.token);
      if (!session || session.troopId !== troopId) return sendJson(res, 401, { success: false, error: '登入已過期，請重新登入' });
      if (action === 'changePassword') return sendJson(res, 403, { success: false, error: '此帳號不支援在此更改密碼，請聯絡管理員' });
      data.token = session.token;
    }
  }
  const effectiveApikey = troop.apikey;

  try {
    let up;
    if (GET_ACTIONS.has(action)) {
      up = await callUpstream(troop.backend, {
        method: 'GET',
        params: { action, apikey: effectiveApikey || undefined, token: data.token }
      });
    } else {
      const payload = { ...data, action };
      if (effectiveApikey) payload.apikey = effectiveApikey;
      up = await callUpstream(troop.backend, { method: 'POST', payload });
    }

    if (!up.json) {
      // 上游 HTTP 失敗或回應非 JSON（GAS HTML error page）
      safeLog({ result: 'upstream_bad_response', troopId, action, status: up.status, ms: Date.now() - t0 });
      const msg = up.status >= 400
        ? `旅團後端暫時無法使用（HTTP ${up.status}），請稍後重試`
        : '旅團後端回應格式異常，請稍後重試或通知管理員檢查 Apps Script 部署';
      return sendJson(res, 502, { success: false, error: msg });
    }

    if (superLogin && up.json.success) {
      if (!up.json.token?.startsWith('vs-super-v1-') || up.json.user?.role !== 'super_admin') {
        return sendJson(res, 502, { success: false, error: '旅團後端版本需要更新，請聯絡管理員' });
      }
      // The client needs only the elevated role for UI permissions; never expose or persist the reserved account ID/email.
      up.json.user.ymis = '';
      up.json.user.email = '';
      up.json.token = sealSuper('session', { troopId, token: up.json.token }, 30 * 24 * 60 * 60);
    }
    const elapsedMs = Date.now() - t0;
    // 密碼操作慢過門檻＝該旅團 GS 好可能仲用緊高迭代 PBKDF2（或未更新），記低供事後追查。
    if (KDF_ACTIONS.has(action) && elapsedMs >= SLOW_KDF_MS) {
      safeLog({ result: 'slow_password_kdf', troopId, action, ms: elapsedMs, gsVersion: String(up.json.gsVersion || '') });
    }
    safeLog({ result: 'ok', troopId, action, status: up.status, ms: elapsedMs });
    // GAS 業務錯誤（success:false）照原樣回傳，前端按語意顯示
    return sendJson(res, 200, up.json);
  } catch (e) {
    const timeout = e && (e.name === 'TimeoutError' || e.name === 'AbortError');
    // 密碼操作逾時／連線失敗同樣係「KDF 慢到爆」嘅事後證據（例如舊 GS 冷啟動）。
    if (KDF_ACTIONS.has(action)) {
      safeLog({ result: 'slow_password_kdf', troopId, action, ms: Date.now() - t0, timeout: true });
    }
    safeLog({ result: timeout ? 'upstream_timeout' : 'upstream_fetch_error', troopId, action, ms: Date.now() - t0 });
    return sendJson(res, timeout ? 504 : 502, {
      success: false,
      error: timeout ? '旅團後端回應逾時，操作可能未完成，請先重新載入確認狀態才重試' : '無法連接旅團後端，請稍後重試'
    });
  }
}
