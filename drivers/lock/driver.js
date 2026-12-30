'use strict';

const Homey = require('homey');
const LockDevice = require('./device');
const GatewayDevice = require('./gateway');

const PRUNE_DELAY = 5 * 60 * 1000;

const isGateway = device => device.getData().type === 'gateway';

class LockDriver extends Homey.Driver {

  /** Locks and gateways share this driver, so that they can be added in one go. */
  onMapDeviceClass(device) {
    return isGateway(device) ? GatewayDevice : LockDevice;
  }

  getLockDevices() {
    return this.getDevices().filter(device => !isGateway(device));
  }

  getGatewayDevices() {
    return this.getDevices().filter(isGateway);
  }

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

  /**
   * Everything of an account that can be added to Homey: locks first, then gateways.
   * @param {TTLockClient} client
   * @param {string} [accountId]
   * @returns {Promise<Array<object>>} devices for the list_devices view
   */
  async _findDevices(client, accountId) {
    const locks = await client.getLocks();
    const gateways = await client.getGateways().catch(err => {
      // The locks can be added without them.
      this.homey.app.debug(`Gateways not listed: ${err.message}`);
      return [];
    });
    return [
      ...locks.map(({ id, name }) => ({ name, data: { id: String(id) }, store: { accountId } })),
      ...gateways.map(({ id, name }) => ({
        name,
        data: { id: `gateway-${id}`, type: 'gateway' },
        store: { accountId },
        icon: '/gateway.svg',
        capabilities: ['ttlock_connection', 'ttlock_lock_count'],
      })),
    ];
  }

  /** Devices of the connected accounts that are not in Homey yet. */
  async _findConnected() {
    const known = new Set(this.getDevices().map(device => device.getData().id));
    const found = [];
    for (const accountId of Object.keys(this.homey.settings.get('accounts') || {})) {
      try {
        for (const device of await this._findDevices(this.homey.app.getClient(accountId), accountId)) {
          if (known.has(device.data.id)) continue;
          known.add(device.data.id);
          found.push(device);
        }
      } catch (err) {
        // The user can sign in again.
        this.homey.app.debug(`Connected account not usable: ${err.message}`);
      }
    }
    return found;
  }

  async _login(data) {
    try {
      const client = await this.homey.app.login(data);
      return { client, devices: await this._findDevices(client) };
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
    let connected = [];
    this._handleKeyCheck(session);

    // How many devices can be added without signing in again.
    session.setHandler('find_connected', async () => {
      connected = await this._findConnected();
      return connected.length;
    });

    session.setHandler('use_connected', async () => {
      login = null;
      return true;
    });

    session.setHandler('login', async data => {
      login = await this._login(data);
      return true;
    });

    session.setHandler('list_devices', async () => {
      this.homey.clearTimeout(this.pruneTimer);
      if (!login) return connected;
      const accountId = this.homey.app.saveClient(login.client);
      return login.devices.map(device => ({ ...device, store: { accountId } }));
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
    // A repair is a new sign-in.
    session.setHandler('find_connected', async () => 0);
    session.setHandler('login', async data => {
      const { client, devices } = await this._login(data);
      if (!devices.some(({ data: { id } }) => id === device.getData().id)) {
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
