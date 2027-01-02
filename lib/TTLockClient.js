'use strict';

const { createHash } = require('crypto');

const HOST = 'https://euapi.ttlock.com';
const TIMEOUT = 20 * 1000;
const REFRESH_MARGIN = 24 * 60 * 60 * 1000;
const TOKEN_ERRORS = [10003, 10004];
// Sent as `type`: 1 would mean that a phone already did it over Bluetooth.
const VIA_GATEWAY = 2;
// Unlocked, locked, deadlocked, first of two people and administrator: all with a passcode.
const PASSCODE_RECORDS = [4, 34, 53, 78, 92];

// Shared by all accounts and locks, because several locks can use the same gateway.
let gatewayQueue = Promise.resolve();

/**
 * Sends one command at a time: a gateway answers "busy" to parallel ones.
 * A command that fails or times out does not stop the next one.
 * @param {function(): Promise} send
 * @returns {Promise} the result of `send`
 */
function throughGateway(send) {
  const result = gatewayQueue.then(send);
  gatewayQueue = result.catch(() => {});
  return result;
}

/**
 * TTLock can send the passcode itself as the name of a passcode without a name,
 * and a wrong one partly hidden ("123***"), which can still give away a real passcode.
 * @param {{ username: string, keyboardPwd: string, recordType: number }} record
 * @returns {string} the name, or '' when there is none or it may be a passcode
 */
function safeUser({ username, keyboardPwd, recordType }) {
  if (!username || username === keyboardPwd) return '';
  if (/^[\d*]*\*[\d*]*$/.test(username)) return '';
  return PASSCODE_RECORDS.includes(recordType) && /^\d{4,9}$/.test(username) ? '' : username;
}

/**
 * Enough of an account name to recognise it in the settings.
 * @param {string} name email address or phone number
 * @returns {string} for example "ma***@example.com" or "+5***"
 */
function maskName(name) {
  const at = name.lastIndexOf('@');
  return `${name.slice(0, 2)}***${at > 0 ? name.slice(at) : ''}`;
}

class TTLockError extends Error {

  /** kind: client | credentials | session | network | limit | api */
  constructor(kind, message, code) {
    super(message);
    this.kind = kind;
    this.code = code;
  }

}

function errorKind(code) {
  if (code === 10000 || code === 10001) return 'client';
  if (code === 10007) return 'credentials';
  if (code === 10011 || TOKEN_ERRORS.includes(code)) return 'session';
  if (code === 30006) return 'limit';
  return 'api';
}

/**
 * TTLock cloud client. unlock() must only be called after the PIN check, or by a Flow
 * when the user allowed it in the device settings.
 *
 * credentials: { clientId, clientSecret }, the user's own developer key
 * account: { uid, accessToken, refreshToken, expiresAt }
 */
class TTLockClient {

  constructor({ credentials, account = {}, onTokens = () => {}, onCall = () => {}, host = HOST, fetch = globalThis.fetch }) {
    this.credentials = credentials;
    this.account = account;
    this.onTokens = onTokens;
    this.onCall = onCall;
    this.host = host;
    this.fetch = fetch;
    this.refreshing = null;
  }

  /** Throws unless TTLock accepts the key. Signs in as nobody: only the key is judged. */
  static async checkKey(options) {
    try {
      await TTLockClient.login({ username: 'homey-key-check', password: '' }, options);
    } catch (err) {
      if (err.kind !== 'credentials') throw err;
    }
  }

  static async login({ username, password }, options) {
    const client = new TTLockClient(options);
    // TTLock's API requires the password as an MD5 hash.
    const res = await client._request('/oauth2/token', {
      ...client.credentials,
      username,
      password: createHash('md5').update(password, 'utf8').digest('hex'),
    });
    client._setTokens(res);
    client.account.uid = res.uid;
    client.account.name = maskName(username);
    return client;
  }

  _setTokens(res) {
    if (!res.access_token) throw new TTLockError('api', 'No access token in the response');
    this.account = {
      ...this.account,
      accessToken: res.access_token,
      refreshToken: res.refresh_token || this.account.refreshToken,
      expiresAt: Date.now() + Number(res.expires_in || 0) * 1000,
    };
  }

  // Several locks share one account, so concurrent callers share one refresh.
  _refresh() {
    if (!this.refreshing) {
      this.refreshing = this._request('/oauth2/token', {
        ...this.credentials,
        grant_type: 'refresh_token',
        refresh_token: this.account.refreshToken,
      }).then(res => {
        this._setTokens(res);
        this.onTokens(this.account);
      }).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  // onCall only gets the path and the outcome, never parameters or answers.
  async _request(path, params) {
    const start = Date.now();
    try {
      const body = await this._send(path, params);
      this.onCall(path, Date.now() - start);
      return body;
    } catch (err) {
      this.onCall(path, Date.now() - start, err);
      throw err;
    }
  }

  // Always POST, so tokens never end up in a URL.
  async _send(path, params) {
    let body;
    try {
      const res = await this.fetch(this.host + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      const text = await res.text();
      try {
        body = JSON.parse(text);
      } catch (err) {
        throw new TTLockError('network', `Unexpected response (HTTP ${res.status})`);
      }
      if (!res.ok && !body.errcode) {
        throw new TTLockError('network', `HTTP ${res.status}`);
      }
    } catch (err) {
      if (err instanceof TTLockError) throw err;
      throw new TTLockError('network', err.message);
    }
    // TTLock answers HTTP 200 even when a call fails.
    if (body.errcode) {
      throw new TTLockError(errorKind(body.errcode), body.errmsg || `Error ${body.errcode}`, body.errcode);
    }
    return body;
  }

  async _call(path, params) {
    if (Date.now() > this.account.expiresAt - REFRESH_MARGIN) await this._refresh();
    const send = token => this._request(path, {
      ...params,
      clientId: this.credentials.clientId,
      accessToken: token,
      date: Date.now(),
    });
    const token = this.account.accessToken;
    try {
      return await send(token);
    } catch (err) {
      if (!TOKEN_ERRORS.includes(err.code)) throw err;
      // Another caller may already have replaced the rejected token.
      if (token === this.account.accessToken) await this._refresh();
      return send(this.account.accessToken);
    }
  }

  /** For calls that reach the lock itself, not only TTLock's cloud. */
  _gatewayCall(path, params) {
    return throughGateway(() => this._call(path, params));
  }

  async _list(path, params, pageSize) {
    const items = [];
    for (let pageNo = 1; ; pageNo++) {
      const res = await this._call(path, { ...params, pageNo, pageSize });
      items.push(...(res.list || []));
      if (pageNo >= (res.pages || 1)) return items;
    }
  }

  // The raw answer holds the lock's keys and super passcode: keep only what is needed.
  async getLocks() {
    const keys = await this._list('/v3/key/list', {}, 1000);
    return keys.map(key => ({
      id: key.lockId,
      name: key.lockAlias || key.lockName || 'TTLock',
      battery: key.electricQuantity,
    }));
  }

  /**
   * @param {number} lockId
   * @returns {Promise<number|null>} seconds, 0 when off, null when unknown. The rest of the
   *   answer has passcodes, and is dropped here.
   */
  async getAutoLock(lockId) {
    const { autoLockTime } = await this._call('/v3/lock/detail', { lockId });
    return Number.isFinite(autoLockTime) ? Math.max(0, autoLockTime) : null;
  }

  /** Opens the lock through its gateway. */
  async unlock(lockId) {
    await this._gatewayCall('/v3/lock/unlock', { lockId });
  }

  /** Locks the lock through its gateway. */
  async lock(lockId) {
    await this._gatewayCall('/v3/lock/lock', { lockId });
  }

  /**
   * Asks the lock for its state through the gateway.
   * @param {number} lockId
   * @returns {Promise<boolean|null>} true when locked, false when unlocked, null when unknown
   */
  async isLocked(lockId) {
    const { state } = await this._gatewayCall('/v3/lock/queryOpenState', { lockId });
    return { 0: true, 1: false }[state] ?? null;
  }

  /**
   * Turns passage mode on, all day and every day, or off.
   * This replaces a passage mode schedule made in the TTLock phone app.
   * @param {number} lockId
   * @param {boolean} on
   */
  async setPassageMode(lockId, on) {
    await this._gatewayCall('/v3/lock/configPassageMode', {
      lockId,
      type: VIA_GATEWAY,
      passageMode: on ? 1 : 2,
      autoUnlock: 2,
      isAllDay: 1,
      weekDays: JSON.stringify([1, 2, 3, 4, 5, 6, 7]),
    });
  }

  /**
   * Sets the delay before the lock locks by itself.
   * @param {number} lockId
   * @param {number} seconds 0 turns auto-lock off. TTLock does not document this;
   *   it is taken from the hass-ttlock project.
   */
  async setAutoLock(lockId, seconds) {
    await this._gatewayCall('/v3/lock/setAutoLockTime', { lockId, type: VIA_GATEWAY, seconds });
  }

  /** Gateways of this account, with their cloud connection and the number of locks in reach. */
  async getGateways() {
    const gateways = await this._list('/v3/gateway/list', {}, 200);
    return gateways.map(gateway => ({
      id: gateway.gatewayId,
      name: gateway.gatewayName || 'TTLock gateway',
      online: gateway.isOnline === 1,
      locks: typeof gateway.lockNum === 'number' ? gateway.lockNum : null,
    }));
  }

  /** Gateways within reach of a lock, with the signal in dBm (null when not given). */
  async getLockGateways(lockId) {
    const res = await this._call('/v3/gateway/listByLock', { lockId });
    return (res.list || []).map(({ gatewayId, rssi }) => ({
      id: gatewayId,
      signal: typeof rssi === 'number' && rssi < 0 ? rssi : null,
    }));
  }

  // The raw answer holds passcodes and card numbers in keyboardPwd: leave them out.
  async getRecords(lockId, startDate) {
    const records = await this._list('/v3/lockRecord/list', { lockId, startDate }, 200);
    return records.map(record => ({
      id: record.recordId,
      type: record.recordType,
      success: record.success !== 0,
      user: safeUser(record),
      date: record.lockDate,
    }));
  }

}

module.exports = { TTLockClient, TTLockError };
