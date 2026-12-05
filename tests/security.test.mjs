import { gasHmac, gasBlob } from './gas-hmac-mock.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createHash, createHmac } from 'node:crypto';
import { getRegistry, getTrustedTroop, listPublicTroops, isTrustedExecUrl } from '../api/_registry.js';
import { accountId, checkSuperPassword, sealSuper, openSuper } from '../api/_super.js';
import proxy from '../api/proxy.js';
import verify from '../api/super.js';
const backend = 'https://script.google.com/macros/s/TEST_DEPLOYMENT_0082/exec';
process.env.TROOP_0082_NAME = '第 82 旅 <測試>';
process.env.TROOP_0082_BACKEND = backend;
process.env.TROOP_0082_APIKEY = 'secret-api-key';
process.env.SUPER_KEY = 'test-only-random-secret-123456789';
function response() {
  return { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
}
async function call(handler, body, method = 'POST') {
  const res = response(); await handler({ method, body }, res); return res;
}
const request = (action, data, troopId = '0082') => ({ troopId, action, data });

test('Registry only lists complete trusted env entries; preserves IDs and never exposes secrets', () => {
  process.env.TROOP_82_NAME = 'Incomplete';
  process.env.TROOP_BAD_NAME = 'Invalid'; process.env.TROOP_BAD_BACKEND = 'https://evil.example/'; process.env.TROOP_BAD_APIKEY = 'bad';
  assert.equal(getRegistry()['0082'].name, '第 82 旅 <測試>');
  assert.equal(getTrustedTroop('82'), null);
  assert.equal(getTrustedTroop('BAD'), null);
  assert.equal(getTrustedTroop('toString'), null);
  const list = listPublicTroops();
  assert.equal(list['0082'].name, '第 82 旅 <測試>');
  assert(!list.BAD && !list['82']);
  assert(!JSON.stringify(list).includes('secret-api-key'));
  assert(!JSON.stringify(list).includes('script.google'));
  const saved = process.env.TROOP_0082_NAME; delete process.env.TROOP_0082_NAME;
  assert.equal(getTrustedTroop('0082'), null); // no file/default fallback
  process.env.TROOP_0082_NAME = saved;
});

test('Local URL test override is disabled on Vercel', () => {
  process.env.VSBADGE_PROXY_TEST = '1'; process.env.VERCEL = '1';
  assert.equal(isTrustedExecUrl('http://localhost:1234/exec'), false);
  delete process.env.VERCEL; delete process.env.VSBADGE_PROXY_TEST;
});

test('Missing configuration fails closed; tickets are encrypted, purpose-bound, expire and rotate', () => {
  const key = process.env.SUPER_KEY;
  assert(checkSuperPassword(key)); assert(!checkSuperPassword('wrong'));
  const ticket = sealSuper('login', { troopId: '0082' }, 60);
  assert.equal(openSuper('login', ticket).troopId, '0082');
  assert.equal(openSuper('session', ticket), null);
  assert.equal(openSuper('login', ticket.slice(0, -8) + 'abcdefgh'), null);
  assert.equal(openSuper('login', sealSuper('login', {}, -1)), null);
  process.env.SUPER_KEY = 'another-long-random-secret'; assert.equal(openSuper('login', ticket), null);
  delete process.env.SUPER_KEY; assert(!checkSuperPassword('')); assert.equal(openSuper('login', ticket), null);
  process.env.SUPER_KEY = key;
});

test('Proxy rejects missing or sub-four-character key before fetch; four-character and ordinary login work', async () => {
  const savedKey = process.env.SUPER_KEY;
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs = []; let calls = 0;
  console.log = line => logs.push(JSON.parse(line));
  globalThis.fetch = async () => {
    calls++;
    return { status: 200, text: async () => JSON.stringify({ success: true, token: 'vs-super-v1-short-key-test', user: { role: 'super_admin' } }) };
  };
  try {
    for (const key of [undefined, '', 'x'.repeat(3)]) {
      if (key === undefined) delete process.env.SUPER_KEY;
      else process.env.SUPER_KEY = key;
      const result = await call(proxy, request('login', { login_id: accountId, password: 'private-input-password' }));
      assert.equal(result.code, 503);
      assert.deepEqual(result.body, { success: false, error: '登入服務暫時無法使用，請聯絡管理員' });
      assert.equal(result.headers['Cache-Control'], 'no-store');
    }
    assert.equal(calls, 0);
    assert.equal(logs.length, 3);
    for (const log of logs) {
      assert.equal(log.result, 'super_auth_misconfig');
      assert.deepEqual(Object.keys(log).sort(), ['ms', 'result', 'svc', 'troopId']);
    }
    assert(!JSON.stringify(logs).includes('private-input-password'));
    assert.equal((await call(proxy, request('login', { login_id: 'member', password: 'ordinary-password' }))).code, 200);
    assert.equal(calls, 1);
    process.env.SUPER_KEY = 'x'.repeat(4);
    assert(checkSuperPassword(process.env.SUPER_KEY));
    assert.equal((await call(proxy, request('login', { login_id: accountId, password: 'wrong' }))).code, 401);
    assert.equal(calls, 1);
    const login = await call(proxy, request('login', { login_id: accountId, password: process.env.SUPER_KEY }));
    assert.equal(login.code, 200);
    assert.equal(login.body.success, true);
    assert.equal(calls, 2);
    const session = openSuper('session', login.body.token);
    assert.equal(session.token, 'vs-super-v1-short-key-test');
    assert(session.exp - Date.now() <= 30 * 24 * 60 * 60 * 1000, 'proxy session envelope matches RoverBadge lifetime');
  } finally {
    if (savedKey === undefined) delete process.env.SUPER_KEY;
    else process.env.SUPER_KEY = savedKey;
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});

test('Verification endpoint binds ticket to registered backend and API key; returns no secrets', async () => {
  const ticket = sealSuper('login', { troopId: '0082', backend, apikey: 'secret-api-key' }, 60);
  const good = await call(verify, { ticket, backend, apikey: 'secret-api-key' });
  assert.deepEqual(good.body, { ok: true }); assert.equal(good.headers['Cache-Control'], 'no-store');
  for (const body of [{ ticket, backend, apikey: 'wrong' }, { ticket, backend: backend + 'x', apikey: 'secret-api-key' }, { ticket: 'forged' }, {}]) assert.equal((await call(verify, body)).body.ok, false);
  assert.equal((await call(verify, {}, 'GET')).code, 405);
});

test('Proxy blocks incorrect password before fetch; never forwards password; wraps session and isolates troops', async () => {
  const originalFetch = globalThis.fetch; let calls = 0; let sent;
  globalThis.fetch = async (url, init) => {
    calls++; sent = JSON.parse(init.body);
    assert(!init.body.includes(process.env.SUPER_KEY));
    return { status: 200, text: async () => JSON.stringify({ success: true, token: 'vs-super-v1-test-token', user: { role: 'super_admin' } }) };
  };
  try {
    for (const login_id of [accountId, ` ${accountId.toUpperCase()} `, `${accountId.toUpperCase()}@vsbadge.local`]) {
      assert.equal((await call(proxy, request('login', { login_id, password: 'wrong', super_ticket: 'forged' }))).code, 401);
    }
    assert.equal(calls, 0);
    const login = await call(proxy, request('login', { login_id: accountId, password: process.env.SUPER_KEY, action: 'deleteUser' }));
    assert.equal(login.body.success, true); assert.equal(sent.action, 'login'); assert(!('password' in sent));
    assert.equal(login.body.user.ymis, '', 'super identity is not exposed to browser storage');
    assert.equal(login.body.user.email, '');
    const ticket = openSuper('login', sent.super_ticket); assert.equal(ticket.troopId, '0082');
    const token = login.body.token;
    assert.equal(openSuper('session', token).token, 'vs-super-v1-test-token');
    await call(proxy, request('getAllUsers', { token })); assert.equal(sent.token, 'vs-super-v1-test-token');
    const count = calls;
    assert.equal((await call(proxy, request('changePassword', { token, old_password: process.env.SUPER_KEY }))).code, 403);
    process.env.TROOP_1001_NAME = 'B'; process.env.TROOP_1001_APIKEY = 'B-key'; process.env.TROOP_1001_BACKEND = backend.replace('0082', '1001');
    assert.equal((await call(proxy, request('getAllUsers', { token }, '1001'))).code, 401);
    assert.equal(calls, count);
    await call(proxy, request('login', { login_id: 'member', password: 'normal', action: 'deleteUser', super_ticket: 'forged' }));
    assert.equal(sent.action, 'login'); assert.equal(sent.password, 'normal'); assert(!sent.super_ticket);
  } finally { globalThis.fetch = originalFetch; }
});

test('Feedback relay uses the Scout Admin v1 contract and keeps reports private', async () => {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs = []; let sent; let inboxAccepts = true;
  console.log = line => logs.push(JSON.parse(line));
  globalThis.fetch = async (url, init) => {
    assert.match(url, /^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/);
    sent = JSON.parse(init.body);
    return { status: 200, text: async () => JSON.stringify({ status: inboxAccepts ? 'success' : 'error' }) };
  };
  try {
    const responseOk = await call(proxy, {
      action: 'submitFeedback', data: {
        type: 'issue', title: '=help with login', desc: '=cannot sign in', severity: '高',
        contact: 'member@example.org', troopId: '0082', name: '團員', ymis: accountId
      }
    });
    assert.equal(responseOk.code, 200);
    assert.equal(responseOk.body.success, true);
    assert.equal(responseOk.body.deliveryStatus, 'confirmed');
    assert.deepEqual(Object.keys(sent).sort(), ['contact', 'desc', 'name', 'severity', 'sourceApp', 'title', 'troopId', 'type'].sort());
    assert.equal(sent.type, 'issue');
    assert.equal(sent.sourceApp, 'vsbadge');
    assert.equal(sent.title, "'=help with login", 'sheet-targeted text is protected from formula injection');
    assert.equal(sent.desc, "'=cannot sign in");
    assert.equal(sent.contact, 'member@example.org');
    assert.equal(sent.troopId, '0082');
    assert(!JSON.stringify(sent).includes(accountId), 'identity keys are excluded from the Admin contract');
    assert(!JSON.stringify(logs).includes('member@example.org'));
    assert(!JSON.stringify(logs).includes('cannot sign in'));

    const feedback = await call(proxy, { action: 'submitFeedback', data: {
      type: 'feedback', fbType: '建議', content: 'Please improve the calendar.', contact: 'member@example.org', troopId: '0082'
    } });
    assert.equal(feedback.code, 200);
    assert.deepEqual(Object.keys(sent).sort(), ['contact', 'content', 'fbType', 'name', 'sourceApp', 'troopId', 'type'].sort());
    assert.equal(sent.type, 'feedback');
    assert.equal(sent.fbType, '建議');
    assert.equal(sent.content, 'Please improve the calendar.');
    assert.equal(sent.sourceApp, 'vsbadge');

    inboxAccepts = false;
    const rejected = await call(proxy, { action: 'submitFeedback', data: {
      type: 'issue', title: 'Login help', desc: 'Unable to sign in', contact: 'member@example.org'
    } });
    assert.equal(rejected.code, 502, 'user is not told a report was received unless the inbox confirms it');
    assert.equal(rejected.body.success, false);
    assert.equal(rejected.body.deliveryStatus, 'rejected', 'an explicit inbox rejection is distinguishable from a network ambiguity');

    const invalid = await call(proxy, { action: 'submitFeedback', data: { type: 'unknown', content: 'Something', contact: 'member@example.org' } });
    assert.equal(invalid.code, 400);
    assert.equal(invalid.body.success, false);
    assert.equal(invalid.body.deliveryStatus, 'not_sent');

    globalThis.fetch = async () => { throw new Error('connection reset after request'); };
    const unknown = await call(proxy, { action: 'submitFeedback', data: {
      type: 'issue', title: 'Login help', desc: 'Unable to sign in', contact: 'member@example.org'
    } });
    assert.equal(unknown.code, 502);
    assert.equal(unknown.body.success, false);
    assert.equal(unknown.body.deliveryStatus, 'unknown', 'transport failures must not falsely claim the report was not received');
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});

test('Troop registration relay maps scriptUrl to Scout Admin apply contract and verifies delivery', async () => {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs = []; let calls = 0; let sent;
  let upstreamStatus = 200;
  let upstreamBody = { status: 'success', message: '登記已提交，管理員會盡快接入。' };
  console.log = line => logs.push(JSON.parse(line));
  globalThis.fetch = async (url, init) => {
    calls++;
    assert.match(url, /^https:\/\/script\.google\.com\/macros\/s\/.+\/exec$/);
    sent = JSON.parse(init.body);
    return {
      status: upstreamStatus,
      text: async () => typeof upstreamBody === 'string' ? upstreamBody : JSON.stringify(upstreamBody)
    };
  };
  try {
    const okRes = await call(proxy, {
      troopId: '',
      action: 'submitRegistration',
      data: {
        troopId: ' 0777 ',
        troopName: ' 第 777 旅 ',
        scriptUrl: ' https://script.google.com/macros/s/DEPLOY_0777/exec ',
        apiKey: ' vs-secret-0777 ',
        note: ' contact@0777.example.org '
      }
    });
    assert.equal(okRes.code, 200);
    assert.deepEqual(okRes.body, { success: true, message: '申請已提交' });
    assert.equal(calls, 1);
    assert.deepEqual(
      Object.keys(sent).sort(),
      ['apiKey', 'appType', 'backendUrl', 'note', 'troopId', 'troopName', 'type']
    );
    assert.equal(sent.type, 'apply');
    assert.equal(sent.troopId, '0777');
    assert.equal(sent.troopName, '第 777 旅');
    assert.equal(sent.backendUrl, 'https://script.google.com/macros/s/DEPLOY_0777/exec');
    assert.equal(sent.scriptUrl, undefined, 'scriptUrl must be mapped to backendUrl rather than forwarded unmapped');
    assert.equal(sent.apiKey, 'vs-secret-0777');
    assert.equal(sent.appType, 'vsbadge');
    assert.equal(sent.note, '[vsbadge] contact@0777.example.org');
    assert(!JSON.stringify(logs).includes('vs-secret-0777'));
    assert(!JSON.stringify(logs).includes('DEPLOY_0777'));

    // Also fills fallback troopName + [vsbadge] tag when optional fields are omitted so Scout Admin UI displays card & source app
    const blankOptRes = await call(proxy, {
      action: 'submitRegistration',
      data: {
        troopId: '0888',
        troopName: '',
        scriptUrl: 'https://script.google.com/macros/s/DEPLOY_0888/exec',
        apiKey: 'vs-secret-0888',
        note: ''
      }
    });
    assert.equal(blankOptRes.code, 200);
    assert.equal(sent.troopName, '第 0888 旅');
    assert.equal(sent.note, '[vsbadge]');

    // Also supports direct backendUrl input, env var aliases (SCOUT_ADMIN_API / VSBADGE_ADMIN_API / SCOUTBADGE_ADMIN_API), and legacy { success: true } reply
    let lastTargetUrl = '';
    const prevFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => { lastTargetUrl = url; return prevFetch(url, init); };
    upstreamBody = { success: true };
    for (const envName of ['SCOUT_ADMIN_API', 'VSBADGE_ADMIN_API', 'SCOUTBADGE_ADMIN_API']) {
      const customTarget = `https://script.google.com/macros/s/CUSTOM_${envName}/exec`;
      process.env[envName] = ` ${customTarget} `;
      try {
        const legacyOk = await call(proxy, {
          action: 'submitRegistration',
          data: {
            troopId: '0778',
            troopName: '第 778 旅',
            backendUrl: 'https://script.google.com/macros/s/DEPLOY_0778/exec',
            apiKey: 'vs-secret-0778',
            note: ''
          }
        });
        assert.equal(legacyOk.code, 200);
        assert.equal(legacyOk.body.success, true);
        assert.equal(lastTargetUrl, customTarget);
        assert.equal(sent.backendUrl, 'https://script.google.com/macros/s/DEPLOY_0778/exec');
      } finally {
        delete process.env[envName];
      }
    }

    // Incomplete data is rejected with 400 before contacting upstream
    const beforeBadCalls = calls;
    for (const partial of [
      { troopName: 'X', scriptUrl: 'https://script.google.com/macros/s/X/exec', apiKey: 'k' },
      { troopId: '0779', troopName: 'X', apiKey: 'k' },
      { troopId: '0779', troopName: 'X', scriptUrl: 'https://script.google.com/macros/s/X/exec' }
    ]) {
      const bad = await call(proxy, { action: 'submitRegistration', data: partial });
      assert.equal(bad.code, 400);
      assert.equal(bad.body.success, false);
    }
    assert.equal(calls, beforeBadCalls, 'incomplete applications do not call Admin GS');

    // Upstream rejection ({ status: "error" }), non-JSON, or 5xx is never misreported as success
    upstreamBody = { status: 'error', message: '沒有收到任何資料' };
    const gsErr = await call(proxy, {
      action: 'submitRegistration',
      data: { troopId: '0777', scriptUrl: 'https://script.google.com/macros/s/DEPLOY_0777/exec', apiKey: 'vs-secret-0777' }
    });
    assert.equal(gsErr.code, 502);
    assert.equal(gsErr.body.success, false);

    upstreamStatus = 500;
    upstreamBody = { status: 'success' };
    const httpErr = await call(proxy, {
      action: 'submitRegistration',
      data: { troopId: '0777', scriptUrl: 'https://script.google.com/macros/s/DEPLOY_0777/exec', apiKey: 'vs-secret-0777' }
    });
    assert.equal(httpErr.code, 502);
    assert.equal(httpErr.body.success, false);
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});

test('submitRegistration 初始化閘：已登記但未初始化的旅團回 422 且不轉交管理員；已初始化則正常轉交', async () => {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const logs = [];
  console.log = line => logs.push(JSON.parse(line));
  try {
    // 已登記但後端未初始化：probe 回 initRequired=true 且 initializedGsVersion 空 → 422，不呼叫 Admin GS
    let fetchCalls = 0;
    globalThis.fetch = async (url) => {
      fetchCalls++;
      if (url.startsWith('https://script.google.com/macros/s/TEST_DEPLOYMENT_0082/exec')) {
        return { status: 200, text: async () => JSON.stringify({ success: true, gsVersion: 'v9.4', initializedGsVersion: '', initRequired: true, gsInitializationCurrent: false }) };
      }
      return { status: 200, text: async () => JSON.stringify({ status: 'success' }) };
    };
    const res = await call(proxy, {
      troopId: '0082', action: 'submitRegistration',
      data: { troopId: '0082', troopName: 'X', scriptUrl: 'https://script.google.com/macros/s/TEST_DEPLOYMENT_0082/exec', apiKey: 'k', note: '' }
    });
    assert.equal(res.code, 422);
    assert.equal(res.body.success, false);
    assert.equal(fetchCalls, 1, '未初始化時只探查 ecStatus，不轉交管理員收件匣');
    assert.ok(!JSON.stringify(logs).includes('TEST_DEPLOYMENT_0082'), '錯誤訊息不洩漏後端網址');

    // 已初始化：probe 回 initializedGsVersion === gsVersion → 正常轉交管理員
    fetchCalls = 0;
    globalThis.fetch = async (url) => {
      fetchCalls++;
      if (url.startsWith('https://script.google.com/macros/s/TEST_DEPLOYMENT_0082/exec')) {
        return { status: 200, text: async () => JSON.stringify({ success: true, gsVersion: 'v9.4', initializedGsVersion: 'v9.4', initRequired: true, gsInitializationCurrent: true }) };
      }
      return { status: 200, text: async () => JSON.stringify({ status: 'success' }) };
    };
    const okRes = await call(proxy, {
      troopId: '0082', action: 'submitRegistration',
      data: { troopId: '0082', troopName: 'X', scriptUrl: 'https://script.google.com/macros/s/TEST_DEPLOYMENT_0082/exec', apiKey: 'k', note: '' }
    });
    assert.equal(okRes.code, 200);
    assert.equal(okRes.body.success, true);
    assert.equal(fetchCalls, 2, '已初始化時先探查 ecStatus 再轉交管理員');
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }
});

function gasContext() {
  const used = new Map(); let verified = false; let fetches = 0;
  const context = vm.createContext({
    Utilities: { computeHmacSha256Signature: gasHmac, newBlob: gasBlob },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    CacheService: { getScriptCache: () => ({ get: k => used.get(k), put: (k, v) => used.set(k, v) }) },
    ScriptApp: { getService: () => ({ getUrl: () => backend }) },
    UrlFetchApp: { fetch(url, opts) {
      fetches++; assert.equal(url, 'https://vsbadge.vercel.app/api/super');
      const body = JSON.parse(opts.payload); assert.equal(body.backend, backend); assert.equal(body.apikey, 'secret-api-key');
      return { getResponseCode: () => verified ? 200 : 401, getContentText: () => JSON.stringify({ ok: verified }) };
    } }
  });
  vm.runInContext(fs.readFileSync('apps-script/Code.gs', 'utf8'), context);
  context.jsonResponse = obj => obj;
  context.getApiKey = () => 'secret-api-key';
  context.getSheet = () => ({ getSheetByName: () => null });
  context.hashPassword = value => createHash('sha256').update(String(value)).digest('hex');
  return { context, accept: () => { verified = true; }, fetches: () => fetches };
}

test('Actual Code.gs credential validation rejects direct password, verifies ticket and blocks replay', () => {
  const gas = gasContext(); const g = gas.context;
  assert.equal(g.handleLogin(accountId, 'old-password').success, false); assert.equal(gas.fetches(), 0);
  assert.equal(g.handleLogin(accountId, null, 'bad-ticket').success, false);
  gas.accept();
  const login = g.handleLogin(`${accountId.toUpperCase()}@vsbadge.local`, null, 'valid-ticket');
  assert.equal(login.success, true); assert.equal(login.user.role, 'super_admin');
  assert.equal(login.token, g.superAdminSessionToken(), 'super session is a deterministic stateless HMAC token');
  assert.equal(g.validateToken(login.token), accountId, 'super session has no Cache/SHEET expiry');
  assert.equal(g.handleLogin(accountId, null, 'valid-ticket').success, false);
  assert.equal(g.handleChangePassword(accountId, 'old', 'new-password').success, false);
});

test('Actual Code.gs invalidates legacy sessions without deleting or migrating Sheet rows', () => {
  const { context: g } = gasContext();
  g.getSheet = () => ({ getSheetByName: () => ({ getDataRange: () => ({ getValues: () => [
    ['token', 'ymis', 'created', 'expiry'], ['old-token', accountId, '', '2099-01-01'], ['member-token', '1234567890', '', '2099-01-01'], ['vs-super-v1-new', accountId, '', '2099-01-01']
  ] }) }) });
  g.getUser = id => id === '1234567890' ? {ymis:id,status:'active',role:'member'} : null;
  assert.equal(g.validateToken('old-token'), null);
  assert.equal(g.validateToken('member-token'), '1234567890');
  assert.equal(g.validateToken('vs-super-v1-new'), null, 'legacy random/cache-backed super sessions are invalidated');
  assert.equal(g.validateToken(g.superAdminSessionToken()), accountId, 'valid super HMAC session is independent of Sheet rows');
});

test('Token action 白名單拒絕短 token 和空白，公開入口與有效 token 保持可用', async () => {
  const { TOKEN_ACTIONS, PUBLIC_ACTIONS } = await import('../api/proxy.js');
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return {status:200,text:async()=>'{"success":true}'}; };
  try {
    assert(PUBLIC_ACTIONS.has('login')); assert(TOKEN_ACTIONS.has('load'));
    for (const token of [undefined, 'x', 'xxxx', '        ', 'abc defghijklmnop']) {
      for (const action of TOKEN_ACTIONS) assert.equal((await call(proxy, request(action, { token }))).code,401, action);
    }
    assert.equal(calls,0);
    assert.equal((await call(proxy,request('load',{token:'0123456789abcdef0123456789abcdefabc12345'}))).code,200);
    assert.equal((await call(proxy,request('login',{login_id:'member',password:'test'}))).code,200);
    assert.equal(calls,2);
  } finally { globalThis.fetch=originalFetch; }
});
