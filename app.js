'use strict';

const Homey = require('homey');
const { TTLockClient, TTLockError } = require('./lib/TTLockClient');
const { PinGuard } = require('./lib/PinGuard');

const LOG_SIZE = 300;
// Failures that need their own explanation when controlling a lock.
const COMMAND_ERRORS = { '-2012': 'gateway', '-3002': 'gateway', '-3003': 'busy', '-3037': 'busy', '-4043': 'remote_off' };

class TTLockApp extends Homey.App {

  async onInit() {
    this.clients = new Map();
    this.logLines = [];
    this.calls = 0;
    this.pin = new PinGuard(this.homey.settings);
    this.flowPin = new PinGuard(this.homey.settings, Date.now, 'flowPin');
    this.homey.dashboards.getWidget('keypad').registerSettingAutocompleteListener('lock', async query => {
      return this.getLocks().filter(({ name }) => name.toLowerCase().includes(query.toLowerCase()));
    });
    this.debug(`App started, version ${this.homey.manifest.version}`);
  }

  /** Keeps recent lines for "npm run debug". Never pass secrets or user names. */
  debug(text) {
    this.log(text);
    this.logLines.push({ time: Date.now(), text });
    if (this.logLines.length > LOG_SIZE) this.logLines.shift();
  }

  _onCall(path, ms, err) {
    this.calls++;
    const result = err ? `FAILED ${err.kind} ${err.code || ''} ${err.message}` : 'ok';
    this.debug(`TTLock ${path} ${result} (${ms} ms, ${this.calls} calls since start)`);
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

  /** Forgets accounts that no lock uses any more. */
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
