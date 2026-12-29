'use strict';

const { randomBytes, scrypt, timingSafeEqual } = require('crypto');
const { promisify } = require('util');

const derive = promisify(scrypt);
const MAX_FAILURES = 5;
const BLOCK_TIME = 15 * 60 * 1000;

/** Checks one PIN. Stores only a salted hash, and survives app restarts. */
class PinGuard {

  /**
   * @param {object} settings the app's settings store
   * @param {function(): number} [now]
   * @param {string} [name] where it is stored, so that each PIN has its own failures and block
   */
  constructor(settings, now = Date.now, name = 'pin') {
    this.settings = settings;
    this.key = name;
    this.failuresKey = `${name}Failures`;
    this.now = now;
  }

  get enabled() {
    return Boolean(this.settings.get(this.key));
  }

  /** Time at which this PIN works again, or 0. */
  get blockedUntil() {
    const { until = 0 } = this.settings.get(this.failuresKey) || {};
    return until > this.now() ? until : 0;
  }

  static isValid(pin) {
    return typeof pin === 'string' && /^\d{6}$/.test(pin);
  }

  static isWeak(pin) {
    return /^(\d)\1+$/.test(pin) || '01234567890'.includes(pin) || '09876543210'.includes(pin);
  }

  async set(pin) {
    const salt = randomBytes(16);
    const hash = await derive(pin, salt, 32);
    this.settings.set(this.key, { salt: salt.toString('hex'), hash: hash.toString('hex') });
    this.settings.set(this.failuresKey, { count: 0, until: 0 });
  }

  clear() {
    this.settings.unset(this.key);
  }

  /** Returns 'ok', 'wrong', 'blocked' (already), 'now_blocked' or 'off'. */
  async verify(pin) {
    const stored = this.settings.get(this.key);
    if (!stored) return 'off';
    if (this.blockedUntil) return 'blocked';

    // Counted before the slow check, so parallel attempts cannot get extra tries.
    const { count: previous = 0, until = 0 } = this.settings.get(this.failuresKey) || {};
    const count = (until ? 0 : previous) + 1;
    const blocked = count >= MAX_FAILURES;
    this.settings.set(this.failuresKey, { count, until: blocked ? this.now() + BLOCK_TIME : 0 });

    const expected = Buffer.from(stored.hash, 'hex');
    const actual = await derive(PinGuard.isValid(pin) ? pin : '', Buffer.from(stored.salt, 'hex'), 32);
    if (timingSafeEqual(actual, expected)) {
      this.settings.set(this.failuresKey, { count: 0, until: 0 });
      return 'ok';
    }
    return blocked ? 'now_blocked' : 'wrong';
  }

}

module.exports = { PinGuard, MAX_FAILURES, BLOCK_TIME };
