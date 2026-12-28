'use strict';

const Homey = require('homey');
const { processRecords, LOOKBACK } = require('../../lib/records');
const { TTLockError } = require('../../lib/TTLockClient');

const MINUTE = 60 * 1000;
const BATTERY_INTERVAL = 60 * MINUTE;
const GATEWAY_INTERVAL = 30 * MINUTE;
const GATEWAY_OFFLINE_INTERVAL = 10 * MINUTE;
// These often pass by themselves, so they are only reported when they persist.
const PASSING_ERRORS = ['network', 'api'];
const PASSING_ERROR_LIMIT = 3;
// Time for the gateway to upload the record of a remote opening.
const RECORD_DELAY = 10 * 1000;
const LIMIT_PAUSE = 60 * MINUTE;
// After an outage, old events are still notified but no longer start Flows.
const FLOW_MAX_AGE = 60 * MINUTE;

class LockDevice extends Homey.Device {

  async onInit() {
    this.restart();
  }

  async onUninit() {
    this._stop();
  }

  async onDeleted() {
    this._stop();
    this.driver.pruneAccounts(this);
  }

  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('poll_interval')) this._schedule(newSettings.poll_interval * 1000);
  }

  _stop() {
    this.stopped = true;
    this.homey.clearTimeout(this.timer);
  }

  restart() {
    this.stopped = false;
    this.batteryAt = 0;
    this.gatewayAt = 0;
    this.gatewayMisses = 0;
    this.failures = 0;
    this._schedule(0);
  }

  _schedule(delay) {
    this.homey.clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = this.homey.setTimeout(() => this._run(), delay);
  }

  async _run() {
    // Settings or a repair can ask for a poll while one is still running.
    if (this.running) return;
    this.running = true;
    let delay = this.getSetting('poll_interval') * 1000;
    try {
      await this.poll();
      if (!this.getAvailable()) await this.setAvailable();
      await this._reportBack();
    } catch (err) {
      this.error(err);
      this.homey.app.debug(`Poll failed: ${err.message}`);
      if (err.kind === 'limit') delay = LIMIT_PAUSE;
      const reason = this.homey.app.errorMessage(err);
      await this.setUnavailable(reason).catch(this.error);
      await this._reportOutage(err, reason).catch(this.error);
    } finally {
      this.running = false;
    }
    this.homey.app.debug(`Next check in ${delay / 1000} s`);
    this._schedule(delay);
  }

  async poll() {
    const client = this.homey.app.getClient(this.getStoreValue('accountId'));
    if (!client) throw new TTLockError('session', 'No stored account');
    const lockId = Number(this.getData().id);
    const now = Date.now();

    if (now - this.batteryAt >= BATTERY_INTERVAL) {
      const lock = (await client.getLocks()).find(({ id }) => id === lockId);
      if (!lock) throw new TTLockError('gone', 'Lock not in account');
      if (typeof lock.battery === 'number') await this.setCapabilityValue('measure_battery', lock.battery);
      this.batteryAt = now;
      this.homey.app.debug(`Battery: ${lock.battery}%`);
    }

    const previous = this.getStoreValue('records');
    const records = await client.getRecords(lockId, previous ? previous.since : now - LOOKBACK);
    const { first, events, state } = processRecords(previous, records, now);

    this.homey.app.debug(`Records: ${records.length} read, ${events.length} new${first ? ' (first check, no alerts)' : ''}`);
    for (const event of events) {
      const age = Math.round((now - event.date) / 1000);
      this.homey.app.debug(`Event: type ${event.type}, ${event.kind}, ${event.description}, ${age} s ago`);
    }

    // Saved before notifying: a crash may lose an event but never repeats one.
    await this.setStoreValue('records', state);
    if (events.length) await this._show(events[events.length - 1]);
    if (!first) {
      for (const event of events) await this._announce(event, now);
    }

    // Last, so that records are still read while the gateway is offline.
    await this._checkGateway(client, lockId, now);
  }

  async _checkGateway(client, lockId, now) {
    const interval = this.gatewayMisses ? GATEWAY_OFFLINE_INTERVAL : GATEWAY_INTERVAL;
    if (now - this.gatewayAt >= interval) {
      const online = await this._isGatewayOnline(client, lockId);
      this.gatewayAt = now;
      this.gatewayMisses = online === false ? this.gatewayMisses + 1 : 0;
      this.homey.app.debug(`Gateway: ${{ true: 'online', false: 'offline' }[online] || 'unknown'}`);
    }
    // Two checks in a row, so a short Wi-Fi drop is not reported.
    if (this.gatewayMisses >= 2) throw new TTLockError('gateway', 'Gateway offline');
  }

  /** null when it cannot be known: a shared lock, or a Wi-Fi lock without a gateway. */
  async _isGatewayOnline(client, lockId) {
    try {
      const near = await client.getLockGatewayIds(lockId);
      // Remembered, in case TTLock stops listing a gateway that went offline.
      if (near.length) await this.setStoreValue('gatewayIds', near);
      const ids = near.length ? near : this.getStoreValue('gatewayIds') || [];
      const gateways = (await client.getGateways()).filter(({ id }) => ids.includes(id));
      return gateways.length ? gateways.some(({ online }) => online) : null;
    } catch (err) {
      if (err.kind !== 'api') throw err;
      return null;
    }
  }

  // Stored, so a restart during an outage neither repeats the report nor loses the recovery.
  async _reportOutage(err, reason) {
    this.failures++;
    if (this.getStoreValue('outage')) return;
    if (PASSING_ERRORS.includes(err.kind) && this.failures < PASSING_ERROR_LIMIT) return;
    await this.setStoreValue('outage', true);
    await this._notifyAvailability('unavailable', { reason });
  }

  async _reportBack() {
    this.failures = 0;
    if (!this.getStoreValue('outage')) return;
    await this.setStoreValue('outage', false);
    await this._notifyAvailability('available');
  }

  async _notifyAvailability(key, vars) {
    if (this.getSetting('notify_unavailable') === false) return;
    await this.notify(key, vars);
  }

  async notify(key, vars) {
    await this.homey.notifications.createNotification({
      excerpt: this.homey.__(`notification.${key}`, { lock: this.getName(), ...vars }),
    })
      .then(() => this.homey.app.debug(`Notification sent: ${key}`))
      .catch(err => this.homey.app.debug(`Notification FAILED: ${err.message}`));
  }

  /** Called by the app after the PIN check, never directly. */
  async unlock() {
    const client = this.homey.app.getClient(this.getStoreValue('accountId'));
    if (!client) throw new TTLockError('session', 'No stored account');
    await client.unlock(Number(this.getData().id));
    // The opening shows up as a record, which updates the device and the timeline.
    this._schedule(RECORD_DELAY);
  }

  _user(event) {
    return event.user || this.homey.__('unknown_user');
  }

  _time(event) {
    return new Date(event.date).toLocaleString('en-GB', {
      timeZone: this.homey.clock.getTimezone(),
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  }

  async _show(event) {
    await this.setCapabilityValue('ttlock_last_event',
      this.homey.__(`event.${event.kind}`, { method: event.description }));
    await this.setCapabilityValue('ttlock_last_user', this._user(event));
    await this.setCapabilityValue('ttlock_last_time', this._time(event));
  }

  async _announce(event, now) {
    const card = {
      opened: this.driver.openedTrigger,
      denied: this.driver.deniedTrigger,
      alert: this.driver.alertTrigger,
    }[event.kind];
    if (!card) return;

    const tokens = { user: this._user(event), method: event.description, time: this._time(event) };

    if (now - event.date <= FLOW_MAX_AGE) {
      await card.trigger(this, tokens, { method: event.method })
        .then(() => this.homey.app.debug(`Flow trigger sent: ${event.kind}`))
        .catch(err => this.homey.app.debug(`Flow trigger FAILED: ${err.message}`));
    } else {
      this.homey.app.debug('Flow trigger skipped: the event is older than one hour');
    }
    if (this.getSetting(event.kind === 'opened' ? 'notify_opened' : 'notify_problems')) {
      await this.notify(event.kind, tokens);
    } else {
      this.homey.app.debug('Notification off in the device settings');
    }
  }

}

module.exports = LockDevice;
