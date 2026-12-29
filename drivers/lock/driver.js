'use strict';

const Homey = require('homey');

const PRUNE_DELAY = 5 * 60 * 1000;

class LockDriver extends Homey.Driver {

  async onInit() {
    this.openedTrigger = this.homey.flow.getDeviceTriggerCard('lock_opened');
    this.openedTrigger.registerRunListener((args, state) => {
      return args.method === 'any' || args.method === state.method;
    });
    this.deniedTrigger = this.homey.flow.getDeviceTriggerCard('access_denied');
    this.alertTrigger = this.homey.flow.getDeviceTriggerCard('lock_alert');

    const onAction = (id, run) => this.homey.flow.getActionCard(id).registerRunListener(run);
    onAction('lock', ({ device }) => device.flowLock());
    onAction('unlock', ({ device }) => device.flowUnlock());
    onAction('unlock_with_pin', ({ device, pin }) => device.flowUnlockWithPin(pin));
    onAction('keep_unlocked', ({ device }) => device.flowKeepUnlocked());
    onAction('stop_keep_unlocked', ({ device }) => device.flowStopKeepUnlocked());
    onAction('set_auto_lock', ({ device, seconds }) => device.flowSetAutoLock(seconds));
    this.homey.flow.getConditionCard('is_locked')
      .registerRunListener(({ device }) => device.flowIsLocked());
  }

  async _login(data) {
    try {
      const client = await this.homey.app.login(data);
      return { client, locks: await client.getLocks() };
    } catch (err) {
      this.error('Login failed:', err.kind, err.code);
      throw new Error(this.homey.app.errorMessage(err));
    }
  }

  // Lets the login view warn before anything is typed.
  _handleKeyCheck(session) {
    session.setHandler('has_key', async () => this.homey.app.getKey().saved);
  }

  async onPair(session) {
    let login;
    this._handleKeyCheck(session);

    session.setHandler('login', async data => {
      login = await this._login(data);
      return true;
    });

    session.setHandler('list_devices', async () => {
      this.homey.clearTimeout(this.pruneTimer);
      const accountId = this.homey.app.saveClient(login.client);
      return login.locks.map(lock => ({
        name: lock.name,
        data: { id: String(lock.id) },
        store: { accountId },
      }));
    });

    // If pairing was cancelled the account is unused. Wait, because on success
    // the new device may not be registered yet when the session closes.
    session.setHandler('disconnect', async () => {
      this.homey.clearTimeout(this.pruneTimer);
      this.pruneTimer = this.homey.setTimeout(() => this.pruneAccounts(), PRUNE_DELAY);
    });
  }

  async onRepair(session, device) {
    this._handleKeyCheck(session);
    session.setHandler('login', async data => {
      const { client, locks } = await this._login(data);
      if (!locks.some(lock => String(lock.id) === device.getData().id)) {
        throw new Error(this.homey.__('error.wrong_account'));
      }
      await device.setStoreValue('accountId', this.homey.app.saveClient(client));
      this.pruneAccounts();
      device.restart();
      return true;
    });
  }

  pruneAccounts(removed) {
    this.homey.app.pruneAccounts(this.getDevices()
      .filter(device => device !== removed)
      .map(device => device.getStoreValue('accountId')));
  }

}

module.exports = LockDriver;
