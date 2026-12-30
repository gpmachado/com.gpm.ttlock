'use strict';

const Homey = require('homey');

const MINUTE = 60 * 1000;
const CHECK_INTERVAL = 5 * MINUTE;
// Longer than the interval of the locks, which normally do this check for the gateway.
const MAX_AGE = 35 * MINUTE;

/** A TTLock gateway: only shows its connection. The locks report an outage. */
class GatewayDevice extends Homey.Device {

  async onInit() {
    if (this.getClass() !== 'other') await this.setClass('other');
    this.restart();
  }

  async onUninit() {
    this.homey.clearTimeout(this.timer);
  }

  async onDeleted() {
    this.homey.clearTimeout(this.timer);
    this.driver.pruneAccounts(this);
  }

  restart() {
    this.shownAt = 0;
    this._schedule(0);
  }

  _schedule(delay) {
    this.homey.clearTimeout(this.timer);
    this.timer = this.homey.setTimeout(() => {
      this.check()
        .catch(err => this.homey.app.debug(`Gateway check failed: ${err.message}`))
        .finally(() => this._schedule(CHECK_INTERVAL));
    }, delay);
  }

  /** Reads the connection itself, only if no lock did so recently. */
  async check() {
    if (Date.now() - this.shownAt < MAX_AGE) return;
    // Also after a failure, so that a limit or an outage is not made worse.
    this.shownAt = Date.now();
    try {
      await this.homey.app.refreshGateways(this.getStoreValue('accountId'));
    } catch (err) {
      await this.setUnavailable(this.homey.app.errorMessage(err));
    }
  }

  /**
   * Shows the result of a check, made by this device or by a lock.
   * @param {Array} gateways see TTLockClient.getGateways()
   */
  async show(gateways) {
    this.shownAt = Date.now();
    const gateway = gateways.find(({ id }) => `gateway-${id}` === this.getData().id);
    if (!gateway) {
      await this.setUnavailable(this.homey.__('error.gateway_gone'));
      return;
    }
    await this.setCapabilityValue('ttlock_connection',
      this.homey.__(gateway.online ? 'state.online' : 'state.offline'));
    await this.setCapabilityValue('ttlock_lock_count', gateway.locks);
    if (!this.getAvailable()) await this.setAvailable();
  }

}

module.exports = GatewayDevice;
