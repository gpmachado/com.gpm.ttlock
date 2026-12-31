'use strict';

const Homey = require('homey');
const { TTLockClient, TTLockError } = require('./lib/TTLockClient');
const { PinGuard } = require('./lib/PinGuard');
const { readLockId } = require('./lib/webhook');

const LOG_SIZE = 300;
// Homey's cloud can be out of reach when the app starts.
const WEBHOOK_RETRY = 60 * 1000;
const WEBHOOK_RETRY_MAX = 30 * 60 * 1000;
// The call counter is not written to the settings on every call.
const CALLS_SAVE_EVERY = 10;
// Failures that need their own explanation when controlling a lock.
const COMMAND_ERRORS = { '-2012': 'gateway', '-3002': 'gateway', '-3003': 'busy', '-3037': 'busy', '-4043': 'remote_off' };

class TTLockApp extends Homey.App {

  async onInit() {
    this.clients = new Map();
    this.logLines = [];
    this.calls = 0;
    this.usage = this.homey.settings.get('usage') || { month: '', count: 0 };
    this.pin = new PinGuard(this.homey.settings);
    this.flowPin = new PinGuard(this.homey.settings, Date.now, 'flowPin');
    this.homey.dashboards.getWidget('keypad').registerSettingAutocompleteListener('lock', async query => {
      return this.getLocks().filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()));
    });
    this.debug(`App started, version ${this.homey.manifest.version}`);
    // Not awaited: the app must also start while Homey's cloud is out of reach.
    this.webhook = { url: '', receivedAt: 0, failed: false };
    this._connectWebhook(WEBHOOK_RETRY);
  }

  async onUninit() {
    this.homey.clearTimeout(this.webhookTimer);
    this.homey.settings.set('usage', this.usage);
  }

  /**
   * Starts the webhook, and keeps trying less and less often until it works.
   * @param {number} wait time until the next attempt, in ms
   */
  async _connectWebhook(wait) {
    try {
      await this._startWebhook();
      this.webhook.failed = false;
    } catch (err) {
      this.webhook.failed = true;
      this.debug(`Webhook FAILED: ${err.message}`);
      this.webhookTimer = this.homey.setTimeout(
        () => this._connectWebhook(Math.min(wait * 2, WEBHOOK_RETRY_MAX)), wait);
    }
  }

  /** Receives TTLock's callbacks through Homey's cloud, if env.json has a webhook. */
  async _startWebhook() {
    const { WEBHOOK_ID: id, WEBHOOK_SECRET: secret } = Homey.env || {};
    if (!id || !secret) {
      this.debug('Webhook not set up');
      return;
    }
    // First, so that a failure here does not leave a second webhook after the next attempt.
    const homeyId = await this.homey.cloud.getHomeyId();
    const webhook = await this.homey.cloud.createWebhook(id, secret, {});
    webhook.on('message', message => {
      try {
        this.onWebhook(message);
      } catch (err) {
        // For example when the driver has not started yet.
        this.debug(`Webhook ignored: ${err.message}`);
      }
    });
    this.webhook.url = `https://webhooks.athom.com/webhook/${encodeURIComponent(id)}?homey=${encodeURIComponent(homeyId)}`;
    this.debug('Webhook ready');
  }

  /**
   * Only makes the lock check TTLock now. Never logs or uses the rest of the content.
   * @param {{ body: (string|object) }} message
   */
  onWebhook({ body }) {
    this.webhook.receivedAt = Date.now();
    const lockId = readLockId(body);
    if (!lockId) {
      this.debug(`Webhook not understood (${typeof body})`);
      return;
    }
    const device = this.homey.drivers.getDriver('lock').getLockDevices()
      .find(candidate => candidate.getData().id === lockId);
    this.debug(`Webhook received${device ? '' : ` for a lock that is not in Homey, number ending in ${lockId.slice(-3)}`}`);
    if (device) device.checkNow();
  }

  /**
   * For the settings page. No url when it is not set up, or when `failed`: out of reach for now.
   * @returns {{ url: string, receivedAt: number, failed: boolean }}
   */
  getWebhook() {
    return this.webhook;
  }

  /** Keeps recent lines for "npm run debug". Never pass secrets or user names. */
  debug(text) {
    this.log(text);
    this.logLines.push({ time: Date.now(), text });
    if (this.logLines.length > LOG_SIZE) this.logLines.shift();
  }

  _onCall(path, ms, err) {
    this.calls++;
    this._countCall();
    const result = err ? `FAILED ${err.kind} ${err.code || ''} ${err.message}` : 'ok';
    this.debug(`TTLock ${path} ${result} (${ms} ms, ${this.calls} calls since start)`);
  }

  /** Counts every call of this app per calendar month (UTC), for the API limit. */
  _countCall() {
    const { month, count } = this.getUsage();
    this.usage = { month, count: count + 1 };
    if (this.usage.count % CALLS_SAVE_EVERY === 0) this.homey.settings.set('usage', this.usage);
  }

  /** @returns {{ month: string, count: number }} calls so far this month, for example in "2026-12" */
  getUsage() {
    const month = new Date().toISOString().slice(0, 7);
    return { month, count: this.usage.month === month ? this.usage.count : 0 };
  }

  /** The user's own TTLock developer key, entered on the settings page. */
  get credentials() {
    const key = this.homey.settings.get('key');
    if (!key) throw new TTLockError('no_key', 'No developer key');
    return key;
  }

  /** What the settings page may see: never the secret. */
  getKey() {
    const key = this.homey.settings.get('key');
    return { clientId: key ? key.clientId : '', saved: Boolean(key) };
  }

  /** Saves the key only if TTLock accepts it. */
  async setKey({ clientId, clientSecret }) {
    const key = { clientId: String(clientId || '').trim(), clientSecret: String(clientSecret || '').trim() };
    if (!key.clientId || !key.clientSecret) throw new Error(this.homey.__('settings.missing'));
    try {
      await TTLockClient.checkKey(this._clientOptions(key));
    } catch (err) {
      throw new Error(this.errorMessage(err));
    }
    this.homey.settings.set('key', key);
    // Rebuilt with the new key on the next check. Tokens stay valid for the same Client ID.
    this.clients.clear();
    this.debug('Developer key saved');
  }

  getLocks() {
    return this.homey.drivers.getDriver('lock').getLockDevices()
      .map(device => ({ id: device.getData().id, name: device.getName() }));
  }

  /**
   * @param {string} target 'keypad' for the widget's PIN, 'flow' for the Flow card's PIN
   * @returns {PinGuard}
   */
  getPinGuard(target) {
    if (target === 'keypad') return this.pin;
    if (target === 'flow') return this.flowPin;
    throw new Error('Unknown PIN');
  }

  /** Needs the TTLock password of an account in use, so Homey access alone cannot set a PIN. */
  async setPin(target, { username, password, pin }) {
    const guard = this.getPinGuard(target);
    if (!username || !password) throw new Error(this.homey.__('login.missing'));
    if (!PinGuard.isValid(pin)) throw new Error(this.homey.__('pin.invalid'));
    if (PinGuard.isWeak(pin)) throw new Error(this.homey.__('pin.weak'));
    let client;
    try {
      client = await this.login({ username, password });
    } catch (err) {
      throw new Error(this.errorMessage(err));
    }
    if (!(this.homey.settings.get('accounts') || {})[client.account.uid]) {
      throw new Error(this.homey.__('pin.other_account'));
    }
    // Signing in may have replaced the tokens in use.
    this.saveClient(client);
    await guard.set(pin);
    this.debug(`PIN set: ${target}`);
  }

  clearPin(target) {
    this.getPinGuard(target).clear();
    this.debug(`PIN removed: ${target}`);
  }

  /** The only way to open a lock from the keypad. Returns { ok, message, blockedUntil } for the keypad. */
  async unlock({ lockId, pin }) {
    const device = this.homey.drivers.getDriver('lock').getLockDevices()
      .find(candidate => candidate.getData().id === lockId);
    const fail = message => ({ ok: false, message, blockedUntil: this.pin.blockedUntil });
    if (!device) return fail(this.homey.__('keypad.no_lock'));

    const result = await this.pin.verify(pin);
    this.debug(`Keypad: PIN ${result}`);
    if (result === 'now_blocked') await device.notify('pin_blocked');
    if (result !== 'ok') return fail(this.homey.__(`keypad.${result === 'now_blocked' ? 'blocked' : result}`));

    try {
      await device.unlock();
      return { ok: true, message: this.homey.__('keypad.opened') };
    } catch (err) {
      return fail(this.commandErrorMessage(err));
    }
  }

  _clientOptions(credentials = this.credentials) {
    return { credentials, host: this.host, onCall: (...args) => this._onCall(...args) };
  }

  /** Signs in without storing anything. The password is not kept. */
  async login({ username, password }) {
    return TTLockClient.login({ username: username.trim(), password }, this._clientOptions());
  }

  /** Stores a signed-in account and returns its id. */
  saveClient(client) {
    const id = String(client.account.uid);
    client.onTokens = account => this._store(id, account);
    this._store(id, client.account);
    this.clients.set(id, client);
    return id;
  }

  /**
   * Reads the gateways of an account and passes the result on to its gateway devices,
   * so that locks and gateways share one API call.
   * @param {string} accountId
   * @returns {Promise<Array>} see TTLockClient.getGateways()
   */
  async refreshGateways(accountId) {
    const client = this.getClient(accountId);
    if (!client) throw new TTLockError('session', 'No stored account');
    const gateways = await client.getGateways();
    for (const device of this.homey.drivers.getDriver('lock').getGatewayDevices()) {
      if (device.getStoreValue('accountId') !== accountId) continue;
      await device.show(gateways).catch(err => this.debug(`Gateway not updated: ${err.message}`));
    }
    return gateways;
  }

  getClient(id) {
    if (!this.clients.has(id)) {
      const account = (this.homey.settings.get('accounts') || {})[id];
      if (!account) return null;
      this.clients.set(id, new TTLockClient({
        ...this._clientOptions(),
        account,
        onTokens: updated => this._store(id, updated),
      }));
    }
    return this.clients.get(id);
  }

  /** @returns {Array<{ id: string, name: string }>} the connected TTLock accounts, without tokens */
  getAccounts() {
    return Object.entries(this.homey.settings.get('accounts') || {})
      .map(([id, { name }]) => ({ id, name: name || `TTLock ${id}` }));
  }

  /**
   * Forgets an account. Its devices stay in Homey, but need a repair to work again.
   * @param {string} id
   */
  disconnectAccount(id) {
    const accounts = this.homey.settings.get('accounts') || {};
    delete accounts[id];
    this.homey.settings.set('accounts', accounts);
    this.clients.delete(id);
    for (const device of this.homey.drivers.getDriver('lock').getDevices()) {
      if (device.getStoreValue('accountId') === id) device.restart();
    }
    this.debug('Account disconnected');
  }

  _store(id, account) {
    const accounts = this.homey.settings.get('accounts') || {};
    this.homey.settings.set('accounts', { ...accounts, [id]: account });
  }

  /** Like errorMessage, for commands that go through the gateway to the lock. */
  commandErrorMessage(err) {
    if (COMMAND_ERRORS[err.code]) err.kind = COMMAND_ERRORS[err.code];
    return this.errorMessage(err);
  }

  errorMessage(err) {
    if (!err.kind) return err.message;
    const text = this.homey.__(`error.${err.kind}`);
    return err.kind === 'api' ? `${text}: ${err.message}` : text;
  }

}

module.exports = TTLockApp;
