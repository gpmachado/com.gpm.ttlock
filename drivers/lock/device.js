'use strict';

const Homey = require('homey');
const { isKnown, processRecords, LOOKBACK } = require('../../lib/records');
const { TTLockError } = require('../../lib/TTLockClient');

const MINUTE = 60 * 1000;
const BATTERY_INTERVAL = 60 * MINUTE;
const GATEWAY_INTERVAL = 30 * MINUTE;
const GATEWAY_OFFLINE_INTERVAL = 10 * MINUTE;
// These often pass by themselves, so they are only reported when they persist.
const PASSING_ERRORS = ['network', 'api'];
const PASSING_ERROR_LIMIT = 3;
const PASSING_ERROR_RETRY = 2 * MINUTE;
// Time for the gateway to upload the record of a remote opening.
const RECORD_DELAY = 10 * 1000;
// Time for the bolt to move before asking the lock for its state.
const CONFIRM_DELAY = 3 * 1000;
const CONFIRM_ATTEMPTS = 2;
const STATE_INTERVAL = 30 * MINUTE;
// While unlocked, the state is read again sooner: not every lock reports that it locked itself.
const UNLOCKED_INTERVAL = 2 * MINUTE;
// Also added to locks that were in Homey before these existed.
const NEW_CAPABILITIES = ['ttlock_state', 'measure_signal_strength'];
const LIMIT_PAUSE = 60 * MINUTE;
const BUTTON_ATTEMPTS = 4;
const BUTTON_DELAY = 1000;
// After an opening, when the auto-lock time is unknown or off.
const RELOCK_DELAY = 35 * 1000;
const RELOCK_DELAY_MAX = 5 * MINUTE;
// Time for the bolt to move after the auto-lock time.
const RELOCK_MARGIN = 3 * 1000;
const AUTO_LOCK_INTERVAL = 24 * 60 * MINUTE;
const AUTO_LOCK_RETRY = 60 * MINUTE;
// Anyone who knows the webhook's address can call it, so it may not use up the API limit.
const MAX_CALLBACKS = 30;
// While callbacks arrive, regular checks are only a safety net.
const CALLBACK_INTERVAL = 15 * MINUTE;
// A new event without a callback this recently means that callbacks do not arrive.
const CALLBACK_GRACE = 5 * MINUTE;
// After an outage, old events are still notified but no longer start Flows.
const FLOW_MAX_AGE = 60 * MINUTE;

class LockDevice extends Homey.Device {

  async onInit() {
    for (const id of NEW_CAPABILITIES) {
      if (!this.hasCapability(id)) await this.addCapability(id);
    }
    await this._showLockButton(this.getSetting('show_lock_button') === true);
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
    if (changedKeys.includes('show_lock_button')) await this._showLockButton(newSettings.show_lock_button);
  }

  /**
   * Adds or removes Homey's lock button. Homey draws it even when it is read-only,
   * so hiding it means removing the capability.
   * @param {boolean} show
   */
  async _showLockButton(show) {
    if (!show) {
      if (this.hasCapability('locked')) await this.removeCapability('locked');
      return;
    }
    if (!this.hasCapability('locked')) await this.addCapability('locked');
    for (let attempt = 1; ; attempt++) {
      try {
        await this._setUpLockButton();
        return;
      } catch (err) {
        // Homey can reject a capability that it has only just added.
        this.homey.app.debug(`Lock button not ready: ${err.message}`);
        if (attempt === BUTTON_ATTEMPTS) throw err;
        await new Promise(resolve => { this.homey.setTimeout(resolve, BUTTON_DELAY); });
      }
    }
  }

  async _setUpLockButton() {
    let options;
    try {
      options = this.getCapabilityOptions('locked');
    } catch (err) {
      // Homey throws when there are none.
      options = null;
    }
    // Version 0.5.0 made it read-only. A new button is not.
    if (options?.setable === false) await this.setCapabilityOptions('locked', { ...options, setable: true });
    if (!this.lockButtonReady) {
      // Unlocks only with the same permission as a Flow, checked on every press.
      this.registerCapabilityListener('locked', async locked => {
        await (locked ? this.buttonLock() : this.flowUnlock());
      });
      this.lockButtonReady = true;
    }
    await this.setCapabilityValue('locked', this.locked ?? null);
  }

  _stop() {
    this.stopped = true;
    this.homey.clearTimeout(this.timer);
  }

  restart() {
    this.stopped = false;
    this.batteryAt = 0;
    this.gatewayAt = 0;
    this.autoLockAt = 0;
    this.gatewayMisses = 0;
    this._expectStateChange();
    this.failures = 0;
    this.pausedUntil = 0;
    this.openUntil = 0;
    this.soonAt = 0;
    this._schedule(0);
  }

  /** Checks the lock now, because TTLock reported an event. Limited per hour. */
  checkNow() {
    const now = Date.now();
    this.callbackAt = now;
    this.callbacksWork = true;
    if (this.stopped || now < this.pausedUntil) return;
    this.callbacks = (this.callbacks || []).filter(time => now - time < 60 * MINUTE);
    if (this.callbacks.length >= MAX_CALLBACKS) {
      this.callbacksWork = false;
      this.homey.app.debug('Webhook ignored: too many this hour');
      return;
    }
    this.callbacks.push(now);
    this.recheck = true;
    // The running check may have read the lock before this event.
    this.again = Boolean(this.running);
    this._expectStateChange();
    if (!this.running) this._schedule(0);
  }

  /** @returns {number} time until the next regular check, in ms */
  _interval() {
    const interval = this.getSetting('poll_interval') * 1000;
    return this.callbacksWork ? Math.max(interval, CALLBACK_INTERVAL) : interval;
  }

  _schedule(delay) {
    this.homey.clearTimeout(this.timer);
    if (this.stopped) return;
    this.timer = this.homey.setTimeout(() => this._run(), delay);
  }

  /**
   * Checks again shortly after a command, also when another check is running or comes first.
   * @param {number} delay in ms
   */
  _checkSoon(delay) {
    this.soonAt = Date.now() + delay;
    this._schedule(delay);
  }

  async _run() {
    // Settings or a repair can ask for a poll while one is still running.
    if (this.running) return;
    // A timer can fire slightly early.
    if (this.soonAt - Date.now() < 1000) this.soonAt = 0;
    this.running = true;
    this.again = false;
    let delay = this.getSetting('poll_interval') * 1000;
    try {
      await this.poll();
      if (!this.getAvailable()) await this.setAvailable();
      await this._reportBack();
      delay = this._interval();
      if (this.recheck && !this.again) {
        this.recheck = false;
        // Shows it as locked again soon after it locks itself.
        if (this.locked === false) {
          this.stateDue = 0;
          delay = Math.min(delay, this._relockDelay());
        }
      }
      const open = this.openUntil - Date.now();
      if (open > 0) delay = Math.min(delay, open);
    } catch (err) {
      this.error(err);
      // The lock may be used meanwhile: read its state first when it is back.
      this._expectStateChange();
      this.homey.app.debug(`Poll failed: ${err.message}`);
      if (err.kind === 'limit') {
        delay = LIMIT_PAUSE;
        this.pausedUntil = Date.now() + LIMIT_PAUSE;
        this.again = false;
      }
      const reason = this.homey.app.errorMessage(err);
      this.failures++;
      const passing = PASSING_ERRORS.includes(err.kind) && this.failures < PASSING_ERROR_LIMIT;
      if (passing) delay = Math.min(delay, PASSING_ERROR_RETRY);
      // An unavailable device gets the latest reason.
      if (!passing || !this.getAvailable()) await this.setUnavailable(reason).catch(this.error);
      if (!passing) await this._reportOutage(reason).catch(this.error);
    } finally {
      this.running = false;
    }
    if (this.again) {
      this._expectStateChange();
      delay = 0;
    }
    if (this.soonAt && Date.now() >= this.pausedUntil) {
      delay = Math.min(delay, Math.max(0, this.soonAt - Date.now()));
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

    if (now - this.autoLockAt >= AUTO_LOCK_INTERVAL) {
      this.autoLockAt = now;
      await this._readAutoLock(client, lockId);
    }

    const previous = this.getStoreValue('records');
    const records = await client.getRecords(lockId, previous ? previous.since : now - LOOKBACK);
    const { first, events, state } = processRecords(previous, records, now);

    this.homey.app.debug(`Records: ${records.length} read, ${events.length} new${first ? ' (first check, no alerts)' : ''}`);
    for (const event of events) {
      const age = Math.round((now - event.date) / 1000);
      this.homey.app.debug(`Event: type ${event.type}, ${event.kind}, ${event.description}, ${age} s ago`);
    }

    if (!first && events.length && this.callbacksWork && now - this.callbackAt > CALLBACK_GRACE) {
      this.callbacksWork = false;
      this.homey.app.debug('Webhook missed an event: back to the normal interval');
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
    if (events.some(({ kind, date }) => kind === 'locked' && date >= this.openedAt)) this.openUntil = 0;
    if (now >= this.stateDue && now >= this.openUntil) {
      await this._readState(client, lockId).catch(err => {
        // Not every lock can tell its state: that must not make the device unavailable.
        if (['session', 'client', 'limit'].includes(err.kind)) throw err;
      });
    }
  }

  async _readAutoLock(client, lockId) {
    try {
      this.autoLock = await client.getAutoLock(lockId);
      this.homey.app.debug(`Auto-lock: ${this.autoLock === null ? 'unknown' : `${this.autoLock} s`}`);
    } catch (err) {
      // Not every account may read it: the default delay is used instead, and asking again soon is no use.
      if (err.kind === 'api') return;
      this.autoLockAt -= AUTO_LOCK_INTERVAL - AUTO_LOCK_RETRY;
      if (['session', 'client', 'limit'].includes(err.kind)) throw err;
    }
  }

  /** @returns {number} time after an opening until the lock has locked itself, in ms */
  _relockDelay() {
    if (!this.autoLock) return RELOCK_DELAY;
    return Math.min(this.autoLock * 1000 + RELOCK_MARGIN, RELOCK_DELAY_MAX);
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
      this.openUntil = 0;
      await this._showState(locked);
    }
  }

  /** @param {boolean|null} locked null when unknown */
  async _showState(locked) {
    this.locked = locked;
    const state = { true: 'locked', false: 'unlocked' }[locked] || 'unknown';
    this.homey.app.debug(`State: ${state}`);
    if (this.hasCapability('locked')) await this.setCapabilityValue('locked', locked);
    await this.setCapabilityValue('ttlock_state', this.homey.__(`state.${state}`));
    await this._announceState(locked);
  }

  /**
   * Starts the Flows for a change of state. The last known state is stored, so that neither a
   * restart nor an unknown state in between starts them twice or hides a change.
   * @param {boolean|null} locked null when unknown
   */
  async _announceState(locked) {
    if (locked === null) return;
    const previous = this.knownLocked ?? this.getStoreValue('locked') ?? null;
    this.knownLocked = locked;
    if (previous === locked) return;
    await this.setStoreValue('locked', locked);
    if (previous === null) return;
    const name = locked ? 'locked' : 'unlocked';
    await (locked ? this.driver.lockedTrigger : this.driver.unlockedTrigger).trigger(this, {}, {})
      .then(() => this.homey.app.debug(`Flow trigger sent: became ${name}`))
      .catch(err => this.homey.app.debug(`Flow trigger FAILED: ${err.message}`));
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
  async _reportOutage(reason) {
    if (this.getStoreValue('outage')) return;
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
    this._checkSoon(RECORD_DELAY);
    await this._confirmLocked(client, lockId);
  }

  async _confirmLocked(client, lockId) {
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

  /**
   * Answers the button once the lock has accepted the command, because the check after it takes
   * long. When that check fails, the button shows the real state and the timeline says so.
   */
  async buttonLock() {
    await this._reportLockFailure(this._command('lock', async (client, id) => {
      await client.lock(id);
      this._checkSoon(RECORD_DELAY);
    }));
    this._reportLockFailure(this._command('check lock', (client, id) => this._confirmLocked(client, id)))
      .catch(() => {});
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
    await this._command(`auto-lock ${seconds} s`, async (client, id) => {
      await client.setAutoLock(id, seconds);
      this.autoLock = seconds;
    });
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
    // The gateway confirmed the opening: shown now, and read again when the lock may have locked itself.
    this.openedAt = Date.now();
    this.openUntil = this.openedAt + this._relockDelay();
    await this._showState(false).catch(this.error);
    // The opening shows up as a record, which updates the device and the timeline.
    this._checkSoon(RECORD_DELAY);
  }

  /** @returns {string} how it was opened, in the language of this Homey */
  _method({ type, description }) {
    if (!isKnown(type)) return this.homey.__('method.unknown', { type });
    return this.homey.__(`method.${description.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`);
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
      this.homey.__(`event.${event.kind}`, { method: this._method(event) }));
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

    const tokens = { user: this._user(event), method: this._method(event), time: this._time(event) };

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
