'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const env = {};
// Minimal stand-in for the module that only exists on a Homey.
const originalLoad = Module._load;
Module._load = (name, ...rest) => (name === 'homey'
  ? { App: class {}, Driver: class {}, Device: class {}, env }
  : originalLoad(name, ...rest));

const api = require('../api');
const widget = require('../widgets/keypad/api');
const { PinGuard, BLOCK_TIME } = require('../lib/PinGuard');
const { describe: describeRecord, processRecords, LOOKBACK } = require('../lib/records');
const TTLockApp = require('../app');
const LockDriver = require('../drivers/lock/driver');
const locale = require('../locales/en.json');

const LOGIN = { username: 'me@example.com', password: 'hunter2' };

async function cloud(t) {
  const state = {
    calls: [], token: 'a1', refresh: 'r1', records: [], fail: null, refreshes: 0, opened: [], commands: [], openState: 0,
    gateways: [{ gatewayId: 3, gatewayName: 'Hall', isOnline: 1, lockNum: 1 }, { gatewayId: 4, isOnline: 1 }],
    near: [{ gatewayId: 3, rssi: -83 }],
    locks: [{ lockId: 7, lockAlias: 'Drawer', electricQuantity: 50, lockData: 'KEY', noKeyPwd: '999111' }],
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      if (state.slow && /\/lock\/(lock|unlock|queryOpenState|configPassageMode|setAutoLockTime)$/.test(req.url)) {
        state.active = (state.active || 0) + 1;
        state.maxActive = Math.max(state.maxActive || 0, state.active);
        await new Promise(resolve => { setTimeout(resolve, 20); });
        state.active--;
      }
      const p = Object.fromEntries(new URLSearchParams(raw));
      state.calls.push({ url: req.url, method: req.method, p });
      const reply = body => res.end(JSON.stringify(body));
      const page = list => {
        const size = Number(p.pageSize);
        const from = (p.pageNo - 1) * size;
        return reply({ list: list.slice(from, from + size), pages: Math.ceil(list.length / size) || 1 });
      };
      if (state.fail) return reply({ errcode: state.fail, errmsg: 'failed' });
      if (req.url === '/oauth2/token') {
        if (p.clientSecret !== 'sec') return reply({ errcode: 10001, errmsg: 'invalid client' });
        if (p.grant_type === 'refresh_token') {
          if (p.refresh_token !== state.refresh) return reply({ errcode: 10011, errmsg: 'bad refresh' });
          state.refreshes++;
          state.token = `a${state.refreshes + 1}`;
          state.refresh = `r${state.refreshes + 1}`;
        } else if (p.password !== '2ab96390c7dbe3439de74d0c9b0b1767') {
          return reply({ errcode: 10007, errmsg: 'bad password' });
        }
        return reply({
          access_token: state.token, refresh_token: state.refresh, expires_in: 7776000, uid: state.uid || 5,
        });
      }
      if (p.accessToken !== state.token) return reply({ errcode: 10004, errmsg: 'invalid token' });
      if (req.url === '/v3/key/list') return page(state.locks);
      if (req.url === '/v3/lock/unlock') {
        state.opened.push(p.lockId);
        return reply(state.unlockError ? { errcode: state.unlockError, errmsg: 'no' } : { errcode: 0 });
      }
      if (['/v3/lock/lock', '/v3/lock/configPassageMode', '/v3/lock/setAutoLockTime'].includes(req.url)) {
        const name = req.url.split('/').pop();
        state.commands.push({ name, ...p });
        return reply({ errcode: (state.commandErrors || {})[name] || 0, errmsg: 'no' });
      }
      if (req.url === '/v3/lock/queryOpenState') {
        return reply(state.stateError ? { errcode: state.stateError, errmsg: 'no' } : { state: state.openState });
      }
      if (req.url === '/v3/lock/detail' && state.detailDown) {
        res.statusCode = 502;
        return res.end('bad gateway');
      }
      if (req.url === '/v3/lock/detail' && state.detailError) return reply({ errcode: state.detailError, errmsg: 'no' });
      if (req.url === '/v3/lock/detail') return reply({ autoLockTime: state.autoLock, noKeyPwd: '999111' });
      if (req.url === '/v3/gateway/list') return page(state.gateways);
      if (req.url === '/v3/gateway/listByLock') return reply({ list: state.near });
      if (req.url === '/v3/lockRecord/list') {
        return page(state.records.filter(r => r.lockDate >= Number(p.startDate)));
      }
      res.statusCode = 404;
      return res.end('nope');
    });
  });
  await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  state.host = `http://127.0.0.1:${server.address().port}`;
  return state;
}

function translate(key, vars = {}) {
  const text = key.split('.').reduce((node, part) => node && node[part], locale);
  assert.equal(typeof text, 'string', `missing translation ${key}`);
  const out = text.replace(/__(\w+?)__/g, (_, name) => {
    assert.ok(name in vars, `${key} needs ${name}`);
    return vars[name];
  });
  return out;
}

async function setup(server) {
  const settings = { key: { clientId: 'cid', clientSecret: 'sec' } };
  const triggers = [];
  const notifications = [];
  const listeners = {};
  const webhook = {};
  const homey = {
    manifest: { version: 'test' },
    __: translate,
    settings: {
      get: k => settings[k] && structuredClone(settings[k]),
      set: (k, v) => { settings[k] = structuredClone(v); },
      unset: k => { delete settings[k]; },
    },
    // Runs only the short wait before a state check, not the polling timers.
    setTimeout: (fn, delay) => { if (delay === 3000) setImmediate(fn); return 1; },
    dashboards: { getWidget: () => ({ registerSettingAutocompleteListener: () => {} }) },
    clearTimeout: () => {},
    cloud: {
      createWebhook: async (...args) => {
        webhook.created = args;
        return { on: (event, fn) => { webhook[event] = fn; } };
      },
      getHomeyId: async () => 'homey1',
    },
    clock: { getTimezone: () => 'America/Sao_Paulo' },
    notifications: { createNotification: async n => notifications.push(n.excerpt) },
    flow: {
      getActionCard: id => ({ registerRunListener: fn => { listeners[id] = fn; } }),
      getConditionCard: id => ({ registerRunListener: fn => { listeners[id] = fn; } }),
      getDeviceTriggerCard: id => ({
        registerRunListener: fn => { listeners[id] = fn; },
        trigger: async (device, tokens, state) => triggers.push({ id, tokens, state }),
      }),
    },
  };
  const app = Object.assign(new TTLockApp(), { homey, log: () => {} });
  homey.app = app;
  await app.onInit();
  app.host = server.host;

  const devices = [];
  const driver = Object.assign(new LockDriver(), { homey, log: () => {}, getDevices: () => devices, error: () => {} });
  await driver.onInit();
  homey.drivers = { getDriver: () => driver };

  const makeDevice = ({ data, store, name, capabilities }) => {
    const values = {};
    const deviceSettings = { poll_interval: 60, notify_opened: true, notify_problems: true };
    const device = Object.assign(new (driver.onMapDeviceClass({ getData: () => data }))(), {
      deviceSettings,
      homey,
      driver,
      values,
      available: true,
      error: () => {},
      getName: () => name,
      getData: () => data,
      getStoreValue: k => store[k],
      setStoreValue: async (k, v) => { store[k] = structuredClone(v); },
      getSetting: k => deviceSettings[k],
      // Starts like a lock added before 0.4.0.
      capabilities: capabilities || ['ttlock_last_event', 'ttlock_last_user', 'ttlock_last_time', 'measure_battery'],
      getClass: () => device.class || 'lock',
      setClass: async value => { device.class = value; },
      hasCapability: k => device.capabilities.includes(k),
      options: {},
      getCapabilityOptions: k => device.options[k] || {},
      setCapabilityOptions: async (k, v) => { device.options[k] = v; },
      registerCapabilityListener: (k, fn) => { device.set = { ...device.set, [k]: fn }; },
      addCapability: async k => { device.capabilities.push(k); },
      removeCapability: async k => { device.capabilities = device.capabilities.filter(c => c !== k); },
      setCapabilityValue: async (k, v) => {
        assert.ok(device.hasCapability(k), `missing capability ${k}`);
        values[k] = v;
      },
      getAvailable: () => device.available,
      setAvailable: async () => { device.available = true; },
      setUnavailable: async reason => { device.available = false; device.reason = reason; },
    });
    devices.push(device);
    return device;
  };

  const session = () => {
    const handlers = {};
    return { handlers, setHandler: (id, fn) => { handlers[id] = fn; } };
  };
  return { app, driver, settings, triggers, notifications, listeners, makeDevice, session, webhook };
}

async function paired(t) {
  const server = await cloud(t);
  const env = await setup(server);
  const session = env.session();
  await env.driver.onPair(session);
  await session.handlers.login(LOGIN);
  const [found] = await session.handlers.list_devices();
  const device = env.makeDevice(found);
  await device.onInit();
  return { server, env, found, device };
}

const record = (recordId, over = {}) => ({
  recordId, recordType: 7, success: 1, username: 'My card', keyboardPwd: '12345678', lockDate: Date.now(), ...over,
});

test('pairing finds the lock and stores no password or lock keys', async t => {
  const { server, env, found } = await paired(t);
  assert.equal(found.name, 'Drawer');
  assert.deepEqual(found.data, { id: '7' });
  assert.ok(!JSON.stringify(found).includes('sec'), 'the pairing screen must not get the key');
  const stored = JSON.stringify([env.settings, found]);
  for (const secret of ['hunter2', '2ab96390c7dbe3439de74d0c9b0b1767', 'KEY', '999111']) {
    assert.ok(!stored.includes(secret), secret);
  }
  assert.ok(server.calls.every(c => c.method === 'POST' && !c.url.includes('?')), 'nothing secret in URLs');
});

test('pairing explains a wrong password, a wrong key and a missing key', async t => {
  const env = await setup(await cloud(t));
  const session = env.session();
  await env.driver.onPair(session);
  await assert.rejects(session.handlers.login({ ...LOGIN, password: 'x' }), { message: locale.error.credentials });
  env.settings.key.clientSecret = 'x';
  await assert.rejects(session.handlers.login(LOGIN), { message: locale.error.client });
  assert.equal(await session.handlers.has_key(), true);
  delete env.settings.key;
  assert.equal(await session.handlers.has_key(), false);
  await assert.rejects(session.handlers.login(LOGIN), { message: locale.error.no_key });
  assert.deepEqual(env.settings, {});
});

test('old events only set the baseline; new ones notify once', async t => {
  const { server, env, device } = await paired(t);
  server.records = [record(1)];
  await device.poll();
  assert.equal(device.values.measure_battery, 50);
  assert.equal(device.values.ttlock_last_event, 'Opened: card');
  assert.equal(device.values.ttlock_last_user, 'My card');
  assert.equal(env.notifications.length, 0);
  assert.equal(env.triggers.length, 0);

  server.records.unshift(record(2, { recordType: 12, username: 'me@example.com' }), record(3, { recordType: 45 }));
  await device.poll();
  await device.poll();
  assert.equal(env.triggers.length, 1);
  assert.equal(env.triggers[0].id, 'lock_opened');
  assert.equal(env.triggers[0].state.method, 'gateway');
  assert.equal(env.notifications.length, 1);
  assert.match(env.notifications[0], /Drawer.*opened by \*\*me@example\.com/);
  assert.equal(env.listeners.lock_opened({ method: 'any' }, { method: 'card' }), true);
  assert.equal(env.listeners.lock_opened({ method: 'app' }, { method: 'card' }), false);
});

test('a failed unlock is denied access, and a lockout is an alert', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  server.records = [record(1, { success: 0 }), record(2, { recordType: 48, username: undefined })];
  await device.poll();
  assert.deepEqual(env.triggers.map(e => e.id), ['access_denied', 'lock_alert']);
  assert.equal(env.triggers[1].tokens.user, 'Unknown');
});

test('a record uploaded late is still reported, but too old to start a Flow', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  server.records = [record(1, { lockDate: Date.now() - 3 * 60 * 60 * 1000 })];
  await device.poll();
  assert.equal(env.notifications.length, 1);
  assert.equal(env.triggers.length, 0);
});

test('passcodes and card numbers never leave the client', async t => {
  const { server, env } = await paired(t);
  server.records = [record(1, { recordType: 4, username: '445566', keyboardPwd: '445566' })];
  const client = [...env.app.clients.values()][0];
  const records = await client.getRecords(7, 0);
  assert.ok(!JSON.stringify(records).includes('445566'));

  const user = async over => {
    server.records = [record(1, { recordType: 4, keyboardPwd: undefined, ...over })];
    return (await client.getRecords(7, 0))[0].user;
  };
  assert.equal(await user({ username: '445566' }), '', 'a passcode sent only as the name');
  assert.equal(await user({ username: 'Alex' }), 'Alex');
  for (const recordType of [34, 53, 78, 92]) {
    assert.equal(await user({ recordType, username: '445566' }), '', `a passcode as the name of type ${recordType}`);
  }
  for (const recordType of [4, 7, 48]) {
    assert.equal(await user({ recordType, success: 0, username: '123***' }), '', `a partly hidden passcode of type ${recordType}`);
  }
  assert.equal(await user({ username: 'Alex*' }), 'Alex*', 'a name with an asterisk');
  assert.equal(await user({ username: '5511999998888' }), '5511999998888', 'a phone number is a name');
});

test('several pages of records are all read', async t => {
  const { server, env } = await paired(t);
  server.records = Array.from({ length: 450 }, (_, i) => record(i));
  const client = [...env.app.clients.values()][0];
  assert.equal((await client.getRecords(7, 0)).length, 450);
});

test('concurrent calls with a rejected token refresh once and save the new tokens', async t => {
  const { server, env } = await paired(t);
  const client = [...env.app.clients.values()][0];
  server.token = 'revoked';
  await Promise.all([client.getLocks(), client.getLocks(), client.getLocks()]);
  assert.equal(server.refreshes, 1);
  assert.equal(env.settings.accounts['5'].refreshToken, 'r2');
});

test('errors make the device unavailable, and it recovers', async t => {
  const { server, device } = await paired(t);
  const delays = [];
  device._schedule = delay => delays.push(delay);
  server.fail = 30006;
  await device._run();
  assert.equal(device.available, false);
  assert.equal(device.reason, locale.error.limit);
  assert.equal(delays[0], 60 * 60 * 1000);
  server.fail = null;
  await device._run();
  assert.equal(device.available, true);
  assert.equal(delays[1], 60 * 1000);
});

test('a lock removed from the account is reported', async t => {
  const { server, device } = await paired(t);
  server.locks = [];
  device._schedule = () => {};
  await device._run();
  assert.equal(device.reason, locale.error.gone);
});

test('repair refuses an account without this lock', async t => {
  const { server, env, device } = await paired(t);
  const session = env.session();
  await env.driver.onRepair(session, device);
  await session.handlers.login(LOGIN);
  server.locks = [{ lockId: 8, lockAlias: 'Other' }];
  await assert.rejects(session.handlers.login(LOGIN), { message: locale.error.wrong_account });
});

test('the account stays connected until the user disconnects it', async t => {
  const { server, env, device } = await paired(t);
  const logins = () => server.calls.filter(c => c.url === '/oauth2/token').length;
  const before = logins();
  const open = async () => {
    const session = env.session();
    await env.driver.onPair(session);
    return session.handlers;
  };
  await device.onDeleted();
  env.driver.getDevices().pop();
  const again = await open();
  assert.equal(await again.find_connected(), 'new', 'no password after deleting every device');
  for (const found of await again.list_devices()) env.makeDevice(found);
  assert.equal(await (await open()).find_connected(), 'added');
  assert.equal(logins(), before);

  const homey = env.app.homey;
  const [account, ...others] = await api.getAccounts({ homey });
  assert.deepEqual([account.id, others.length], ['5', 0]);
  assert.match(account.name, /^.{2}\*\*\*/);
  assert.ok(!JSON.stringify([account, env.settings]).includes(LOGIN.username));
  await api.disconnectAccount({ homey, params: { id: '5' } });
  assert.deepEqual(env.settings.accounts, {});
  assert.equal(await (await open()).find_connected(), 'none');
  const lock = env.driver.getLockDevices()[0];
  lock._schedule = () => {};
  await lock._run();
  assert.equal(lock.reason, locale.error.session);
});

test('the lock button is hidden by default, and unlocks only with permission', async t => {
  const { server, env, device } = await paired(t);
  const show = value => device.onSettings({ newSettings: { show_lock_button: value }, changedKeys: ['show_lock_button'] });
  await device.poll();
  device.deviceSettings.allow_flow_open = true;
  await device.onInit();
  assert.ok(!device.hasCapability('locked'), 'the permission alone does not show it');
  device.deviceSettings.allow_flow_open = false;
  assert.equal(device.values.ttlock_state, 'Locked', 'the state is still shown');

  device.options.locked = { setable: false };
  await show(true);
  assert.deepEqual(device.options.locked, { setable: true });
  assert.equal(device.values.locked, true, 'shows the state at once');
  await assert.rejects(device.set.locked(false), { message: locale.flow.not_allowed });
  assert.deepEqual(server.opened, []);
  device.deviceSettings.allow_flow_open = true;
  assert.ok(device.hasCapability('locked'));
  await device.set.locked(false);
  assert.deepEqual(server.opened, ['7']);
  assert.equal(device.values.locked, false);
  device.deviceSettings.allow_flow_open = false;
  await assert.rejects(device.set.locked(false), { message: locale.flow.not_allowed });
  assert.equal(server.opened.length, 1, 'taking the permission back works at once');
  await device.set.locked(true);
  assert.equal(server.commands.at(-1).name, 'lock');
  assert.equal(device.locked, false, 'the button does not wait for the check');
  await device.commands;
  assert.equal(device.locked, true);
  server.openState = 1;
  await device.set.locked(true);
  await device.commands;
  await new Promise(resolve => { setImmediate(resolve); });
  assert.equal(device.values.locked, false, 'shows the real state when it did not lock');
  assert.match(env.notifications.at(-1), /may not be locked/);
  server.openState = 2;
  device.stateDue = 0;
  await device.poll();
  assert.equal(device.values.locked, null, 'unknown is not shown as locked');

  await show(false);
  assert.ok(!device.hasCapability('locked'));
  await show(true);
  assert.ok(device.hasCapability('locked'));
});

test('the lock button works when Homey is slow to accept it', async t => {
  const { server, device } = await paired(t);
  const show = value => device.onSettings({ newSettings: { show_lock_button: value }, changedKeys: ['show_lock_button'] });
  await device.poll();
  const invalid = () => { throw new Error('Invalid Capability: locked'); };
  const { registerCapabilityListener: register, setCapabilityOptions: setOptions } = device;
  let rejections = 2;
  device.getCapabilityOptions = invalid;
  device.setCapabilityOptions = invalid;
  device.registerCapabilityListener = (...args) => (rejections-- > 0 ? invalid() : register(...args));
  const { setTimeout: later } = device.homey;
  t.after(() => { device.homey.setTimeout = later; });
  device.homey.setTimeout = (callback, delay) => (delay === 1000 ? setImmediate(callback) : null);
  await show(true);
  assert.equal(device.values.locked, true);
  device.deviceSettings.allow_flow_open = true;
  await device.set.locked(false);
  assert.deepEqual(server.opened, ['7']);

  device.setCapabilityOptions = setOptions;
  device.lockButtonReady = false;
  device.registerCapabilityListener = invalid;
  await assert.rejects(show(true), /Invalid Capability/, 'a lasting problem is reported');
});

test('an update removes the button that 0.5.0 always showed', async t => {
  const { device } = await paired(t);
  device.capabilities.push('locked');
  await device.onInit();
  assert.ok(!device.hasCapability('locked'));
  await device.poll();
  assert.equal(device.values.ttlock_state, 'Locked');
});

test('the debug log shows what happened, without secrets or user names', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  server.records = [record(1, { username: 'someone@example.com' })];
  await device.poll();
  const log = env.app.logLines.map(line => line.text).join('\n');
  for (const part of ['Battery: 50%', 'type 7, opened, card', 'Flow trigger sent', 'Notification sent']) {
    assert.ok(log.includes(part), part);
  }
  for (const secret of ['someone@', 'me@example', 'hunter2', 'sec"', server.token, server.refresh, '12345678']) {
    assert.ok(!log.includes(secret), secret);
  }
});

test('the settings page saves only a key that TTLock accepts, and never reads the secret back', async t => {
  const { app, settings } = await setup(await cloud(t));
  const { homey } = app;
  delete settings.key;
  assert.deepEqual(await api.getKey({ homey }), { clientId: '', saved: false });
  await assert.rejects(api.setKey({ homey, body: { clientId: 'cid' } }), { message: locale.settings.missing });
  await assert.rejects(api.setKey({ homey, body: { clientId: 'cid', clientSecret: 'x' } }), { message: locale.error.client });
  assert.equal(settings.key, undefined);
  await api.setKey({ homey, body: { clientId: ' cid ', clientSecret: 'sec\n' } });
  assert.deepEqual(settings.key, { clientId: 'cid', clientSecret: 'sec' });
  assert.deepEqual(await api.getKey({ homey }), { clientId: 'cid', saved: true });
});

test('a paired lock keeps working when the same key moves to the settings page', async t => {
  const { env, device } = await paired(t);
  const { homey } = env.app;
  device._schedule = () => {};
  const { key } = env.settings;
  delete env.settings.key;
  env.app.clients.clear();
  await device._run();
  assert.equal(device.reason, locale.error.no_key);
  await api.setKey({ homey, body: key });
  await device._run();
  assert.equal(device.available, true);
});

test('a passing failure is not reported; a lasting one is, once, and so is the recovery', async t => {
  const { server, env, device } = await paired(t);
  device._schedule = () => {};
  await device._run();
  server.fail = 90000;
  await device._run();
  await device._run();
  assert.equal(env.notifications.length, 0);
  await device._run();
  await device._run();
  assert.equal(env.notifications.length, 1);
  assert.match(env.notifications[0], /Drawer\*\* is unavailable/);

  await device.onInit(); // an app restart during the outage
  await device._run();
  assert.equal(env.notifications.length, 1);
  server.fail = null;
  await device._run();
  await device._run();
  assert.deepEqual(env.notifications.slice(1), ['**Drawer** is available again']);
});

test('an offline gateway makes the lock unavailable, while records are still read', async t => {
  const { server, env, device } = await paired(t);
  device._schedule = () => {};
  await device._run();
  server.gateways[0].isOnline = 0;
  server.near = [];
  device.gatewayAt = 0;
  await device._run();
  assert.equal(device.available, true, 'one missed check is not enough');
  device.gatewayAt = 0;
  await device._run();
  assert.equal(device.reason, locale.error.gateway);
  assert.equal(env.notifications.length, 1);
  server.records = [record(1)];
  await device._run();
  assert.equal(env.triggers.length, 1);
  server.gateways[0].isOnline = 1;
  device.gatewayAt = 0;
  await device._run();
  assert.equal(device.available, true);
  assert.match(env.notifications.at(-1), /available again/);
});

test('a lock whose gateway is not in this account stays available', async t => {
  const { server, device } = await paired(t);
  server.gateways = [];
  device._schedule = () => {};
  for (let i = 0; i < 3; i++) {
    device.gatewayAt = 0;
    await device._run();
  }
  assert.equal(device.available, true);
});

test('unknown record types do not break', () => {
  assert.equal(describeRecord({ type: 999, success: true }).kind, 'other');
  const now = Date.now();
  assert.equal(processRecords(null, [], now).state.since, now - LOOKBACK);
});

const PIN = '482915';
const open = (env, pin, lockId = '7') => widget.unlock({ homey: env.app.homey, body: { lockId, pin } });
const savePin = (env, over, target = 'keypad') => api.setPin({ homey: env.app.homey, params: { target }, body: { ...LOGIN, pin: PIN, ...over } });

test('without a PIN nothing can open the lock', async t => {
  const { server, env } = await paired(t);
  for (const pin of [undefined, '', PIN]) assert.equal((await open(env, pin)).ok, false);
  assert.deepEqual(server.opened, []);
});

test('the right PIN opens the lock, and the opening reaches the timeline', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  await savePin(env);
  const delays = [];
  device._schedule = delay => delays.push(delay);
  assert.deepEqual(await open(env, PIN), { ok: true, message: 'Opened' });
  assert.deepEqual(server.opened, ['7']);
  assert.deepEqual(delays, [10 * 1000]);
  server.records = [record(1, { recordType: 12 })];
  await device.poll();
  assert.match(env.notifications[0], /was opened/);
  assert.equal((await open(env, PIN, '8')).ok, false);
  assert.equal(server.opened.length, 1);
});

test('creating a PIN needs the TTLock password of an account in use', async t => {
  const { server, env } = await paired(t);
  await assert.rejects(savePin(env, { password: 'x' }), { message: locale.error.credentials });
  await assert.rejects(savePin(env, { password: '' }), { message: locale.login.missing });
  await assert.rejects(savePin(env, { pin: '12345' }), { message: locale.pin.invalid });
  for (const pin of ['111111', '123456', '654321']) {
    await assert.rejects(savePin(env, { pin }), { message: locale.pin.weak });
  }
  server.uid = 6;
  await assert.rejects(savePin(env), { message: locale.pin.other_account });
  assert.equal(env.app.pin.enabled, false);
});

test('five wrong PINs block even the right one, and are reported once', async t => {
  const { server, env } = await paired(t);
  await savePin(env);
  // In parallel, to prove that no extra attempts slip through.
  const results = await Promise.all(Array.from({ length: 20 }, () => open(env, '000001')));
  assert.equal(results.filter(r => r.message === locale.keypad.wrong).length, 4);
  const right = await open(env, PIN);
  assert.equal(right.message, locale.keypad.blocked);
  assert.ok(right.blockedUntil > Date.now());
  assert.deepEqual(server.opened, []);
  assert.equal(env.notifications.length, 1);

  // A restart keeps the block; time ends it, with a fresh set of attempts.
  const later = new PinGuard(env.app.homey.settings, () => Date.now() + BLOCK_TIME + 1000);
  assert.equal(await new PinGuard(env.app.homey.settings).verify(PIN), 'blocked');
  assert.equal(await later.verify('000001'), 'wrong');
  assert.equal(await later.verify(PIN), 'ok');
});

test('the PIN is not stored or logged, and removing it turns opening off', async t => {
  const { server, env } = await paired(t);
  await savePin(env);
  await open(env, PIN);
  await open(env, '739105');
  const traces = JSON.stringify([env.settings, env.app.logLines]);
  assert.ok(!traces.includes(PIN) && !traces.includes('739105'));
  await api.clearPin({ homey: env.app.homey, params: { target: 'keypad' } });
  assert.equal((await open(env, PIN)).ok, false);
  assert.equal(server.opened.length, 1);
});

test('opening problems are explained', async t => {
  const { server, env } = await paired(t);
  await savePin(env);
  for (const [code, key] of [[-3002, 'gateway'], [-3003, 'busy'], [-4043, 'remote_off']]) {
    server.unlockError = code;
    assert.equal((await open(env, PIN)).message, locale.error[key]);
  }
});

test('only the keypad and permitted Flows can open: no writable capability', () => {
  const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
  const manifest = JSON.parse(read('app.json'));
  const setting = manifest.drivers[0].settings.find(({ id }) => id === 'allow_flow_open');
  assert.equal(setting.value, false);
  assert.ok(Object.values(manifest.capabilities).every(c => c.setable === false));
  assert.deepEqual(manifest.drivers[0].capabilities.filter(c => !c.startsWith('ttlock_')), ['measure_battery', 'measure_signal_strength']);
  assert.equal(manifest.drivers[0].settings.find(({ id }) => id === 'show_lock_button').value, false);
  // These ids belong to Homey's own cards for a lock.
  assert.ok(manifest.flow.actions.every(({ id }) => id !== 'lock' && id !== 'unlock'));
  for (const card of [...manifest.flow.triggers, ...manifest.flow.conditions, ...manifest.flow.actions]) {
    const { filter } = card.args.find(({ type }) => type === 'device');
    assert.match(filter, /driver_id=lock&capabilities=ttlock_last_event/, `${card.id} must not offer a gateway`);
  }
  const callers = ['app.js', 'api.js', 'drivers/lock/driver.js', 'drivers/lock/device.js', 'widgets/keypad/api.js']
    .flatMap(f => [...read(f).matchAll(/[\w.]+\.unlock\(/g)].map(m => `${f} ${m[0]}`));
  assert.deepEqual(callers, [
    'app.js device.unlock(',
    'drivers/lock/device.js this.unlock(', 'drivers/lock/device.js this.unlock(', 'drivers/lock/device.js this.unlock(',
    'widgets/keypad/api.js homey.app.unlock(',
  ]);
});

test('every way to open, lock or be refused has its own meaning', () => {
  const kinds = { opened: [84, 85, 92], locked: [52, 53, 59, 86], denied: [88, 91], alert: [65, 66], other: [60] };
  for (const [kind, types] of Object.entries(kinds)) {
    for (const type of types) assert.equal(describeRecord({ type, success: true }).kind, kind, `type ${type}`);
  }
  assert.equal(describeRecord({ type: 85, success: false }).kind, 'denied');
});

test('the first of two people is not an opening, the second one is', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  server.records = [77, 78, 79, 80, 81, 82, 83].map((recordType, i) => record(i + 1, { recordType }));
  await device.poll();
  assert.equal(env.triggers.length, 0);
  assert.equal(env.notifications.length, 0);
  assert.match(device.values.ttlock_last_event, /waiting for a second person/);

  server.records = [record(20, { recordType: 84 }), ...server.records];
  await device.poll();
  assert.deepEqual(env.triggers.map(e => e.id), ['lock_opened']);
});

test('without permission a Flow can lock but not open', async t => {
  const { server, env, device } = await paired(t);
  for (const id of ['unlock_once', 'keep_unlocked', 'set_auto_lock']) {
    await assert.rejects(env.listeners[id]({ device, seconds: 0 }), { message: locale.flow.not_allowed });
  }
  assert.deepEqual([server.opened, server.commands], [[], []]);
  await env.listeners.lock_and_check({ device });
  await env.listeners.stop_keep_unlocked({ device });
  assert.deepEqual(server.commands.map(c => c.name), ['lock', 'configPassageMode', 'lock']);
  assert.equal(server.commands[1].passageMode, '2');
  assert.equal(env.notifications.length, 0);
});

test('with permission a Flow can open, keep open and set auto-lock', async t => {
  const { server, env, device } = await paired(t);
  device.deviceSettings.allow_flow_open = true;
  await env.listeners.unlock_once({ device });
  await env.listeners.keep_unlocked({ device });
  await env.listeners.set_auto_lock({ device, seconds: 0 });
  assert.equal(server.opened.length, 2);
  const [passage, autoLock] = server.commands;
  assert.deepEqual([passage.passageMode, passage.isAllDay, passage.weekDays, passage.type], ['1', '1', '[1,2,3,4,5,6,7]', '2']);
  assert.deepEqual([autoLock.seconds, autoLock.type], ['0', '2']);
});

test('passage mode is undone when the lock does not open', async t => {
  const { server, env, device } = await paired(t);
  device.deviceSettings.allow_flow_open = true;
  server.unlockError = -4043;
  await assert.rejects(env.listeners.keep_unlocked({ device }), { message: locale.error.remote_off });
  assert.deepEqual(server.commands.map(c => c.passageMode), ['1', '2']);
});

test('a door that is not confirmed locked fails the Flow and is reported', async t => {
  const { server, env, device } = await paired(t);
  for (const [state, key] of [[1, 'still_open'], [2, 'not_confirmed']]) {
    server.openState = state;
    await assert.rejects(env.listeners.lock_and_check({ device }), { message: locale.flow[key] });
  }
  assert.equal(env.notifications.length, 2);
  assert.match(env.notifications[0], /may not be locked/);

  // Passage mode may be unsupported: the door is still locked, and the problem is still reported.
  server.openState = 0;
  server.commandErrors = { configPassageMode: -3003 };
  await assert.rejects(env.listeners.stop_keep_unlocked({ device }), { message: locale.error.busy });
  assert.equal(server.commands.at(-1).name, 'lock');
});

test('the condition reads the live state, and does not guess', async t => {
  const { server, env, device } = await paired(t);
  assert.equal(await env.listeners.is_locked({ device }), true);
  server.openState = 1;
  assert.equal(await env.listeners.is_locked({ device }), false);
  server.openState = 2;
  await assert.rejects(env.listeners.is_locked({ device }), { message: locale.flow.unknown_state });
});

test('the Flow PIN opens without the Flow permission, and is not the keypad PIN', async t => {
  const { server, env, device } = await paired(t);
  const FLOW_PIN = '058213';
  const run = pin => env.listeners.unlock_with_pin({ device, pin });
  await savePin(env);
  await assert.rejects(run(PIN), { message: locale.flow.pin_off });
  await savePin(env, { pin: FLOW_PIN }, 'flow');
  await assert.rejects(run(PIN), { message: locale.flow.pin_wrong });
  for (const pin of ['', undefined, null]) await assert.rejects(run(pin), { message: locale.flow.pin_wrong });
  assert.equal((await open(env, FLOW_PIN)).ok, false);
  assert.deepEqual(server.opened, []);
  await run(` ${FLOW_PIN} `);
  assert.equal(server.opened.length, 1);
  assert.ok(!JSON.stringify([env.settings, env.app.logLines]).includes(FLOW_PIN));

  await api.clearPin({ homey: env.app.homey, params: { target: 'flow' } });
  await assert.rejects(run(FLOW_PIN), { message: locale.flow.pin_off });
  assert.equal((await open(env, PIN)).ok, true, 'the keypad PIN stays');
  await assert.rejects(savePin(env, {}, 'other'), /Unknown PIN/);
});

test('wrong Flow PINs block the Flow card but not the keypad', async t => {
  const { server, env, device } = await paired(t);
  await savePin(env);
  await savePin(env, {}, 'flow');
  const run = pin => env.listeners.unlock_with_pin({ device, pin });
  for (let i = 0; i < 5; i++) await assert.rejects(run('000001'));
  await assert.rejects(run(PIN), { message: locale.flow.pin_blocked });
  assert.deepEqual(server.opened, []);
  assert.equal(env.notifications.length, 1);
  assert.equal((await open(env, PIN)).ok, true);
});

test('locks that share a gateway get one command at a time, also from the keypad', async t => {
  const { server, env, found, device } = await paired(t);
  const second = env.makeDevice({ ...found, data: { id: '8' }, name: 'Door' });
  await second.onInit();
  await savePin(env);
  second.deviceSettings.allow_flow_open = true;
  server.slow = true;
  const results = await Promise.all([
    env.listeners.lock_and_check({ device }),
    env.listeners.unlock_once({ device: second }),
    env.listeners.is_locked({ device: second }),
    open(env, PIN),
  ]);
  assert.equal(results[3].ok, true);
  assert.equal(server.maxActive, 1);
  assert.deepEqual([...server.opened].sort(), ['7', '8']);

  // A failed command does not hold up the next one.
  server.commandErrors = { lock: -3003 };
  const [failed, next] = await Promise.allSettled([
    env.listeners.lock_and_check({ device }), env.listeners.is_locked({ device: second }),
  ]);
  assert.deepEqual([failed.status, next.status], ['rejected', 'fulfilled']);
});

const stateReads = server => server.calls.filter(c => c.url === '/v3/lock/queryOpenState').length;

test('shows the state and signal, also on a lock added before 0.4.0', async t => {
  const { server, device } = await paired(t);
  await device.poll();
  assert.equal(device.values.ttlock_state, 'Locked');
  assert.equal(device.values.measure_signal_strength, -83);
  await device.poll();
  assert.equal(stateReads(server), 1, 'not on every poll');

  server.openState = 1;
  server.records = [record(1)];
  await device.poll();
  assert.equal(device.values.ttlock_state, 'Unlocked', 'read again after an event');

  // Locked itself without a record: found by the earlier check.
  server.openState = 0;
  assert.ok(device.stateDue - Date.now() <= 2 * 60 * 1000);
  device.stateDue = 0;
  await device.poll();
  assert.equal(device.values.ttlock_state, 'Locked');
  assert.ok(device.stateDue - Date.now() > 29 * 60 * 1000);
});

test('a lock left open is checked less and less often', async t => {
  const { server, device } = await paired(t);
  server.openState = 1;
  const waits = [];
  for (let i = 0; i < 6; i++) {
    device.stateDue = 0;
    await device.poll();
    waits.push(Math.round((device.stateDue - Date.now()) / 60000));
  }
  assert.deepEqual(waits, [2, 4, 8, 16, 30, 30]);
});

test('a state that cannot be read is unknown, never the old one', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  server.stateError = -3003;
  server.records = [record(1)];
  await device.poll();
  assert.equal(device.values.ttlock_state, 'Unknown');
  assert.equal(device.available, true);
  assert.equal(env.triggers.length, 1, 'events still work');
  const reads = stateReads(server);
  await device.poll();
  assert.equal(stateReads(server), reads, 'no retry on every poll');

  delete server.stateError;
  await env.listeners.lock_and_check({ device });
  assert.equal(device.values.ttlock_state, 'Locked', 'Flow commands update it too');
});

test('locks and gateways are added in one go, and later without a password', async t => {
  const server = await cloud(t);
  const env = await setup(server);
  const start = async () => {
    const { handlers, setHandler } = env.session();
    await env.driver.onPair({ setHandler });
    return handlers;
  };
  const first = await start();
  assert.equal(await first.find_connected(), 'none', 'no account yet: sign in');
  await first.login(LOGIN);
  const list = await first.list_devices();
  assert.deepEqual(list.map(({ name, data }) => [name, data.id]),
    [['Drawer', '7'], ['Hall', 'gateway-3'], ['TTLock gateway', 'gateway-4']]);
  assert.ok(list.every(({ store }) => store.accountId === '5'));
  const [lock, gateway] = list.slice(0, 2).map(found => env.makeDevice(found));
  await lock.onInit();
  await gateway.onInit();

  // One gateway call serves both devices.
  const gatewayCalls = () => server.calls.filter(c => c.url === '/v3/gateway/list').length;
  const before = gatewayCalls();
  await lock.poll();
  await gateway.check();
  assert.equal(gatewayCalls(), before + 1);
  assert.equal(gateway.class, 'other');
  assert.deepEqual(gateway.values, { ttlock_connection: 'Online', ttlock_lock_count: 1 });

  // The keypad must not offer the gateway as a lock.
  assert.deepEqual(env.app.getLocks(), [{ id: '7', name: 'Drawer' }]);

  server.locks.push({ lockId: 8, lockAlias: 'Door', electricQuantity: 90 });
  const logins = () => server.calls.filter(c => c.url === '/oauth2/token').length;
  const signedIn = logins();
  const second = await start();
  assert.equal(await second.find_connected(), 'new');
  await second.use_connected();
  assert.deepEqual((await second.list_devices()).map(({ data, store }) => [data.id, store.accountId]),
    [['8', '5'], ['gateway-4', '5']]);
  assert.equal(logins(), signedIn, 'no new sign-in');

  // Access revoked: ask for the password again, without breaking the pairing.
  server.token = 'revoked';
  server.refresh = 'revoked';
  assert.equal(await second.find_connected(), 'none');
  await second.login(LOGIN);
  assert.equal((await second.list_devices()).length, 4);
});

test('a gateway shows when it is offline or removed, and works without a lock', async t => {
  const server = await cloud(t);
  const env = await setup(server);
  const { handlers, setHandler } = env.session();
  await env.driver.onPair({ setHandler });
  await handlers.login(LOGIN);
  const gateway = env.makeDevice((await handlers.list_devices())[1]);
  await gateway.onInit();
  await gateway.check();
  assert.equal(gateway.values.ttlock_connection, 'Online');

  server.gateways[0].isOnline = 0;
  await gateway.check();
  assert.equal(gateway.values.ttlock_connection, 'Online', 'not read again so soon');
  gateway.shownAt = 0;
  await gateway.check();
  assert.equal(gateway.values.ttlock_connection, 'Offline');

  server.gateways = [];
  gateway.shownAt = 0;
  await gateway.check();
  assert.equal(gateway.available, false);
  assert.equal(gateway.reason, locale.error.gateway_gone);
});

async function withWebhook(t) {
  Object.assign(env, { WEBHOOK_ID: 'hook', WEBHOOK_SECRET: 'hooksecret' });
  t.after(() => { delete env.WEBHOOK_ID; delete env.WEBHOOK_SECRET; });
  const all = await paired(t);
  const delays = [];
  all.device._schedule = delay => delays.push(delay);
  return { ...all, delays };
}

const callback = (lockId = 7) => new URLSearchParams({
  lockId, notifyType: 1, records: JSON.stringify([{ recordType: 4, keyboardPwd: '445566', username: 'Alex' }]),
}).toString();

test('without a webhook the app works, and with one it shows only the address', async t => {
  const { env: plain } = await paired(t);
  assert.deepEqual(await api.getWebhook({ homey: plain.app.homey }), { url: '', receivedAt: 0, failed: false });
  const { env: hooked } = await withWebhook(t);
  assert.deepEqual(hooked.webhook.created, ['hook', 'hooksecret', {}]);
  const shown = await api.getWebhook({ homey: hooked.app.homey });
  assert.equal(shown.url, 'https://webhooks.athom.com/webhook/hook?homey=homey1');
  assert.ok(!JSON.stringify(shown).includes('hooksecret'));
});

test('a callback shows an opening at once, and the auto-lock soon after', async t => {
  const { server, env: { webhook, app }, device, delays } = await withWebhook(t);
  await device._run();
  assert.equal(device.locked, true);

  server.openState = 1;
  delays.length = 0;
  webhook.message({ body: callback() });
  assert.deepEqual(delays, [0]);
  await device._run();
  assert.equal(device.locked, false);
  assert.equal(delays.at(-1), 35000);

  server.openState = 0;
  await device._run();
  assert.equal(device.locked, true);
  assert.equal(delays.at(-1), 15 * 60000, 'fewer regular checks while callbacks arrive');
  assert.deepEqual(server.opened, []);
  const log = JSON.stringify(app.logLines);
  assert.ok(!log.includes('445566') && !log.includes('Alex'));
});

test('callbacks are understood in any form, and only for locks in Homey', async t => {
  const { env: { webhook }, delays } = await withWebhook(t);
  for (const body of [callback(), { lockId: 7 }, '{"lockId":7}', Buffer.from(callback())]) webhook.message({ body });
  assert.equal(delays.length, 4);
  for (const body of [callback(8), undefined, null, '', 'null', 'x', [], { lockId: {} }]) webhook.message({ body });
  assert.equal(delays.length, 4);
});

test('a callback during a check is not lost', async t => {
  const { server, env: { webhook }, device, delays } = await withWebhook(t);
  const running = device._run();
  webhook.message({ body: callback() });
  await running;
  assert.equal(delays.at(-1), 0);
  server.openState = 1;
  await device._run();
  assert.equal(device.locked, false);
  assert.equal(delays.at(-1), 35000);
});

test('callbacks cannot use up the API limit', async t => {
  const { server, env: { webhook }, device, delays } = await withWebhook(t);
  for (let i = 0; i < 50; i++) webhook.message({ body: callback() });
  assert.equal(delays.length, 30);

  device.callbacks = [];
  server.fail = 30006;
  await device._run();
  const { length } = delays;
  webhook.message({ body: callback() });
  assert.equal(delays.length, length, 'waits until the pause is over');
});

test('regular checks are frequent again when callbacks stop arriving', async t => {
  const { server, env: { webhook }, device, delays } = await withWebhook(t);
  await device._run();
  assert.equal(delays.at(-1), 60000, 'until the first callback');
  webhook.message({ body: callback() });
  await device._run();
  assert.equal(delays.at(-1), 15 * 60000);

  device.callbackAt -= 6 * 60000;
  await device._run();
  assert.equal(delays.at(-1), 15 * 60000, 'nothing happened, so nothing was missed');
  server.records = [record(1)];
  await device._run();
  assert.equal(delays.at(-1), 60000);

  webhook.message({ body: callback() });
  server.fail = 1;
  await device._run();
  assert.equal(delays.at(-1), 60000, 'a failed check is repeated soon');
});

test('an opening from Homey shows at once, and is read again after the auto-lock', async t => {
  const { server, env, device } = await paired(t);
  const delays = [];
  device._schedule = delay => delays.push(delay);
  await device._run();
  const reads = stateReads(server);
  await device.unlock();
  assert.equal(device.locked, false);
  assert.equal(device.values.ttlock_state, 'Unlocked');

  server.records = [record(1, { recordType: 12 })];
  await device._run();
  assert.deepEqual(env.triggers.map(e => e.id), ['became_unlocked', 'lock_opened']);
  assert.equal(stateReads(server), reads, 'not read while it is still open');
  assert.equal(device.locked, false);
  assert.ok(delays.at(-1) > 5000 && delays.at(-1) <= 10000, 'the check for its record is kept');
  device.soonAt = 0;
  await device._run();
  assert.ok(delays.at(-1) > 30000 && delays.at(-1) <= 35000);

  device.openUntil = Date.now();
  await device._run();
  assert.equal(device.locked, true);
  assert.equal(delays.at(-1), 60000);

  await device.unlock();
  await env.listeners.lock_and_check({ device });
  assert.equal(device.locked, true, 'locking is shown at once too');
  await device.unlock();
  server.records.push(record(2, { recordType: 45 }));
  await device._run();
  assert.equal(device.locked, true, 'an auto-lock event ends the wait');

  server.unlockError = -3003;
  await assert.rejects(device.unlock());
  assert.equal(device.locked, true, 'a failed opening is not shown');
});

test('the state Flows start once per change, not on unknown or after a restart', async t => {
  const { server, env, device } = await paired(t);
  const ids = () => env.triggers.map(e => e.id);
  device._schedule = () => {};
  const read = async state => {
    server.openState = state;
    device.stateDue = 0;
    await device._run();
  };
  await read(0);
  assert.deepEqual(ids(), [], 'the first state is only the baseline');
  await read(1);
  await read(1);
  await read(2);
  assert.deepEqual(ids(), ['became_unlocked']);
  device.knownLocked = undefined; // an app restart
  await read(1);
  assert.deepEqual(ids(), ['became_unlocked']);
  await read(0);
  assert.deepEqual(ids(), ['became_unlocked', 'became_locked']);
});

test('a failure to lock or unlock is an alert, not denied access', async t => {
  const { server, env, device } = await paired(t);
  await device.poll();
  server.records = [record(1, { recordType: 65, success: 0 }), record(2, { recordType: 66, success: 0 })];
  await device.poll();
  assert.deepEqual(env.triggers.map(e => e.id), ['lock_alert', 'lock_alert']);
  assert.match(env.notifications[0], /failed to unlock/);
});

test('a passing failure keeps the lock available and is retried soon', async t => {
  const { server, device } = await paired(t);
  const delays = [];
  device._schedule = delay => delays.push(delay);
  device.deviceSettings.poll_interval = 3600;
  await device._run();
  server.fail = 90000;
  await device._run();
  await device._run();
  assert.equal(device.available, true);
  assert.equal(delays.at(-1), 2 * 60000);
  await device._run();
  assert.equal(device.available, false);
  assert.equal(delays.at(-1), 3600000);
  server.fail = null;
  await device._run();
  assert.equal(device.available, true);

  server.fail = 10003;
  await device._run();
  assert.equal(device.available, false, 'a failure that needs the user is shown at once');
});

test('a command during a check keeps its own check', async t => {
  const { device } = await paired(t);
  const delays = [];
  device._schedule = delay => delays.push(delay);
  const running = device._run();
  await device.unlock();
  await running;
  assert.ok(delays.at(-1) > 5000 && delays.at(-1) <= 10000);
});

test('the webhook keeps trying until the cloud of Homey answers', async t => {
  const { env: { app, webhook } } = await withWebhook(t);
  const { homey } = app;
  const retries = [];
  homey.setTimeout = (fn, delay) => { retries.push({ fn, delay }); return 1; };
  const { getHomeyId } = homey.cloud;
  homey.cloud.getHomeyId = async () => { throw new Error('offline'); };
  Object.assign(app.webhook, { url: '' });
  webhook.created = null;
  await app._connectWebhook(60000);
  assert.equal(app.getWebhook().failed, true);
  assert.equal(webhook.created, null, 'no webhook is left behind');
  await retries[0].fn();
  assert.deepEqual(retries.map(({ delay }) => delay), [60000, 120000]);

  homey.cloud.getHomeyId = getHomeyId;
  await app._connectWebhook(60000);
  assert.equal(app.getWebhook().failed, false);
  assert.match(app.getWebhook().url, /homey1$/);
});

test('the state is read again right after the auto-lock time of the lock', async t => {
  const { server, env, device } = await paired(t);
  const delays = [];
  device._schedule = delay => delays.push(delay);
  const details = () => server.calls.filter(c => c.url === '/v3/lock/detail').length;
  const wait = async () => {
    await device.unlock();
    return Math.round((device.openUntil - Date.now()) / 1000);
  };
  assert.equal(await wait(), 35, 'not known yet');
  server.autoLock = 10;
  await device._run();
  await device._run();
  assert.equal(details(), 1, 'asked once a day');
  assert.equal(await wait(), 13);
  device.deviceSettings.allow_flow_open = true;
  await env.listeners.set_auto_lock({ device, seconds: 60 });
  assert.equal(await wait(), 63);
  await env.listeners.set_auto_lock({ device, seconds: 900 });
  assert.equal(await wait(), 300);
  await env.listeners.set_auto_lock({ device, seconds: 0 });
  assert.equal(await wait(), 35);
  server.autoLock = -1;
  device.autoLockAt = 0;
  await device._run();
  assert.equal(device.autoLock, 0);
  assert.ok(!JSON.stringify(env.app.getLog?.() || '').includes('999111'));
});

test('the auto-lock time is asked again in an hour after an outage, and the next day when it is refused', async t => {
  const { server, device } = await paired(t);
  device._schedule = () => {};
  const HOUR = 60 * 60 * 1000;
  const details = () => server.calls.filter(c => c.url === '/v3/lock/detail').length;
  const later = async ms => {
    device.autoLockAt -= ms;
    await device._run();
  };
  server.autoLock = 10;
  server.detailDown = true;
  await device._run();
  assert.equal(device.available, true);
  await device._run();
  assert.equal(details(), 1, 'not on every check');
  server.detailDown = false;
  await later(HOUR);
  assert.equal(details(), 2);
  assert.equal(device.autoLock, 10);

  server.detailError = -2018;
  await later(24 * HOUR);
  assert.equal(details(), 3);
  assert.equal(device.autoLock, 10, 'the last known time is kept');
  await later(HOUR);
  assert.equal(details(), 3, 'a refusal does not use up the API limit');
  await later(23 * HOUR);
  assert.equal(details(), 4);
});

test('every text is translated into every language', () => {
  const root = path.join(__dirname, '..');
  const read = file => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  const flat = (node, at = '') => Object.entries(node).flatMap(([key, value]) => (
    typeof value === 'string' ? [[`${at}${key}`, value]] : flat(value, `${at}${key}.`)));
  const marks = text => (text.match(/__\w+?__|\[\[\w+\]\]|!\{\{|euopen[\w./]*\w/g) || []).sort();
  const languages = ['nl', 'de', 'es'];
  const english = flat(locale);
  for (const language of languages) {
    const texts = Object.fromEntries(flat(read(`locales/${language}.json`)));
    assert.deepEqual(Object.keys(texts).sort(), english.map(([key]) => key).sort(), language);
    for (const [key, text] of english) assert.deepEqual(marks(texts[key]), marks(text), `${language} ${key}`);
    assert.ok(fs.existsSync(path.join(root, `README.${language}.txt`)));
  }

  const files = ['.homeycompose/app.json', 'widgets/keypad/widget.compose.json',
    ...fs.readdirSync(path.join(root, '.homeycompose/capabilities')).map(name => `.homeycompose/capabilities/${name}`),
    ...['driver', 'driver.flow', 'driver.settings'].map(name => `drivers/lock/${name}.compose.json`)];
  let found = 0;
  const check = node => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.en === 'string' && node.en !== 'TTLock Guard') {
      found++;
      for (const language of languages) {
        assert.ok(node[language], `${language}: ${node.en}`);
        assert.deepEqual(marks(node[language]), marks(node.en), `${language}: ${node.en}`);
      }
    }
    Object.values(node).forEach(check);
  };
  files.forEach(file => check(read(file)));
  assert.ok(found > 60);

  const settings = read('drivers/lock/driver.settings.compose.json');
  const { label } = settings.find(({ id }) => id === 'allow_flow_open');
  for (const language of ['en', ...languages]) {
    assert.ok(read(`locales/${language}.json`).flow.not_allowed.includes(label[language]), 'names the real setting');
  }
});

test('the way it was opened is shown in the language of this Homey', async t => {
  const { device } = await paired(t);
  for (let type = 1; type <= 100; type++) {
    const event = describeRecord({ type, success: true });
    assert.equal(device._method(event), event.description);
  }
  const dutch = require('../locales/nl.json');
  device.homey.__ = key => key.split('.').reduce((node, part) => node[part], dutch);
  assert.equal(device._method(describeRecord({ type: 12, success: true })), 'op afstand via de gateway');
});

test('API calls are counted per month, also over a restart', async t => {
  const { server, env: { app, settings }, device } = await paired(t);
  await device.poll();
  const usage = await api.getUsage({ homey: app.homey });
  assert.equal(usage.count, server.calls.length);
  await app.onUninit();
  assert.deepEqual(settings.usage, usage);
  app.usage = { month: '2020-01', count: 500 };
  assert.equal(app.getUsage().count, 0);
});
