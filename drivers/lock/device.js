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
// Time for the bolt to move before asking the lock for its state.
const CONFIRM_DELAY = 3 * 1000;
const CONFIRM_ATTEMPTS = 2;
const STATE_INTERVAL = 30 * MINUTE;
// While unlocked, the state is read again sooner: not every lock reports that it locked itself.
const UNLOCKED_INTERVAL = 2 * MINUTE;
// Also added to locks that were in Homey before these existed.
const NEW_CAPABILITIES = ['locked', 'ttlock_state', 'measure_signal_strength'];
const LIMIT_PAUSE = 60 * MINUTE;
// After an outage, old events are still notified but no longer start Flows.
const FLOW_MAX_AGE = 60 * MINUTE;

class LockDevice extends Homey.Device {

  async onInit() {
    for (const id of NEW_CAPABILITIES) {
      if (!this.hasCapability(id)) await this.addCapability(id);
    }
    // Only a status: opening needs the keypad or a permitted Flow card.
    if (this.getCapabilityOptions('locked').setable !== false) {
      await this.setCapabilityOptions('locked', { setable: false });
    }
    // In case something sets it anyway. Locking is always allowed.
    this.registerCapabilityListener('locked', async locked => {
      if (!locked) throw new Error(this.homey.__('flow.no_direct_unlock'));
      await this.flowLock();
    });
    this.restart();
  }

  async onUninit() {
    this._stop();
  }

  async onDeleted() {
    this._stop();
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
    this._expectStateChange();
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
      // The lock may be used meanwhile: read its state first when it is back.
      this._expectStateChange();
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

    if (events.length) this._expectStateChange();
    if (now >= this.stateDue) {
      await this._readState(client, lockId).catch(err => {
        // Not every lock can tell its state: that must not make the device unavailable.
        if (['session', 'client', 'limit'].includes(err.kind)) throw err;
      });
    }
  }

  /** Makes the next poll read the state. */
  _expectStateChange() {
    this.stateDue = 0;
    this.unlockedInterval = UNLOCKED_INTERVAL;
  }

  /**
   * Reads the state from the lock and shows it. Shows "Unknown" rather than an old state.
   * @param {TTLockClient} client
   * @param {number} lockId
   * @returns {Promise<boolean|null>} see TTLockClient.isLocked()
   */
  async _readState(client, lockId) {
    let locked = null;
    try {
      locked = await client.isLocked(lockId);
      return locked;
    } finally {
      let wait = STATE_INTERVAL;
      if (locked === false) {
        wait = Math.min(this.unlockedInterval, STATE_INTERVAL);
        this.unlockedInterval *= 2;
      }
      this.stateDue = Date.now() + wait;
      const state = { true: 'locked', false: 'unlocked' }[locked] || 'unknown';
      this.homey.app.debug(`State: ${state}`);
      await this.setCapabilityValue('locked', locked);
      await this.setCapabilityValue('ttlock_state', this.homey.__(`state.${state}`));
    }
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
      const inReach = await client.getLockGateways(lockId);
      const signals = inReach.map(({ signal }) => signal).filter(signal => signal !== null);
      await this.setCapabilityValue('measure_signal_strength', signals.length ? Math.max(...signals) : null);
      const near = inReach.map(({ id }) => id);
      // Remembered, in case TTLock stops listing a gateway that went offline.
      if (near.length) await this.setStoreValue('gatewayIds', near);
      const ids = near.length ? near : this.getStoreValue('gatewayIds') || [];
      const gateways = (await this.homey.app.refreshGateways(this.getStoreValue('accountId')))
        .filter(({ id }) => ids.includes(id));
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

  _client() {
    const client = this.homey.app.getClient(this.getStoreValue('accountId'));
    if (!client) throw new TTLockError('session', 'No stored account');
    return client;
  }

  /**
   * Runs one Flow command at a time, so that the steps of two commands for this lock do not mix.
   * @param {string} name for the debug log
   * @param {function(TTLockClient, number): Promise} command gets the client and the lock id
   * @returns {Promise} the command's result; rejects with a message for the user
   */
  _command(name, command) {
    const run = async () => {
      try {
        const result = await command(this._client(), Number(this.getData().id));
        this.homey.app.debug(`Flow: ${name} ok`);
        return result;
      } catch (err) {
        this.homey.app.debug(`Flow: ${name} FAILED ${err.message}`);
        throw new Error(this.homey.app.commandErrorMessage(err));
      }
    };
    const result = (this.commands || Promise.resolve()).then(run);
    this.commands = result.catch(() => {});
    return result;
  }

  /** Off by default: whoever can start a Flow could otherwise open the door. */
  _requireFlowOpening() {
    if (this.getSetting('allow_flow_open') !== true) throw new Error(this.homey.__('flow.not_allowed'));
  }

  /** Locks, and rejects unless the lock itself confirms it. */
  async _lockAndConfirm(client, lockId) {
    await client.lock(lockId);
    this._schedule(RECORD_DELAY);
    let locked = null;
    for (let i = 0; i < CONFIRM_ATTEMPTS && !locked; i++) {
      await new Promise(resolve => { this.homey.setTimeout(resolve, CONFIRM_DELAY); });
      locked = await this._readState(client, lockId);
    }
    if (locked === false) throw new Error(this.homey.__('flow.still_open'));
    if (locked === null) throw new Error(this.homey.__('flow.not_confirmed'));
  }

  // Also on the timeline: nobody may be looking when a Flow fails to lock the door.
  async _reportLockFailure(promise) {
    try {
      await promise;
    } catch (err) {
      await this.notify('lock_failed', { reason: err.message });
      throw err;
    }
  }

  async flowLock() {
    await this._reportLockFailure(this._command('lock', (client, id) => this._lockAndConfirm(client, id)));
  }

  async flowUnlock() {
    this._requireFlowOpening();
    await this._command('unlock', () => this.unlock());
  }

  /**
   * Unlocks once if the Flow PIN is right. Needs no Flow permission: the PIN is the permission.
   * @param {string} pin
   */
  async flowUnlockWithPin(pin) {
    const { flowPin } = this.homey.app;
    const result = await flowPin.verify(String(pin ?? '').trim());
    this.homey.app.debug(`Flow: PIN ${result}`);
    if (result === 'now_blocked') await this.notify('flow_pin_blocked');
    if (result !== 'ok') throw new Error(this.homey.__(`flow.pin_${result === 'now_blocked' ? 'blocked' : result}`));
    await this._command('unlock with PIN', () => this.unlock());
  }

  /** Unlocks and stays unlocked, until flowStopKeepUnlocked() or someone locks it by hand. */
  async flowKeepUnlocked() {
    this._requireFlowOpening();
    await this._command('keep unlocked', async (client, id) => {
      await client.setPassageMode(id, true);
      try {
        await this.unlock();
      } catch (err) {
        // Otherwise the next normal opening would leave the door unlocked.
        await client.setPassageMode(id, false)
          .catch(undo => this.homey.app.debug(`Passage mode may still be on: ${undo.message}`));
        throw err;
      }
    });
  }

  /** Ends passage mode and locks. Always tries to lock, even if the first step fails. */
  async flowStopKeepUnlocked() {
    await this._reportLockFailure(this._command('stop keeping unlocked', async (client, id) => {
      let failure;
      await client.setPassageMode(id, false).catch(err => { failure = err; });
      await this._lockAndConfirm(client, id);
      if (failure) throw failure;
    }));
  }

  /** @param {number} seconds 0 turns auto-lock off */
  async flowSetAutoLock(seconds) {
    this._requireFlowOpening();
    await this._command(`auto-lock ${seconds} s`, (client, id) => client.setAutoLock(id, seconds));
  }

  /** @returns {Promise<boolean>} rejects when the lock does not know its state */
  async flowIsLocked() {
    const locked = await this._command('read state', (client, id) => this._readState(client, id));
    if (locked === null) throw new Error(this.homey.__('flow.unknown_state'));
    return locked;
  }

  /** Called after the PIN check or the Flow permission check, never directly. */
  async unlock() {
    await this._client().unlock(Number(this.getData().id));
    this._expectStateChange();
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
