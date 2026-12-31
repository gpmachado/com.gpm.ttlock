'use strict';

module.exports = {

  // Only reachable with a signed-in Homey session.
  async getLog({ homey }) {
    return homey.app.logLines;
  },

  async getKey({ homey }) {
    return homey.app.getKey();
  },

  async setKey({ homey, body }) {
    await homey.app.setKey(body || {});
    return true;
  },

  async getAccounts({ homey }) {
    return homey.app.getAccounts();
  },

  async disconnectAccount({ homey, params }) {
    homey.app.disconnectAccount(params.id);
    return true;
  },

  async getWebhook({ homey }) {
    return homey.app.getWebhook();
  },

  async getUsage({ homey }) {
    return homey.app.getUsage();
  },

  async getPin({ homey, params }) {
    return { enabled: homey.app.getPinGuard(params.target).enabled };
  },

  async setPin({ homey, params, body }) {
    await homey.app.setPin(params.target, body || {});
    return true;
  },

  async clearPin({ homey, params }) {
    homey.app.clearPin(params.target);
    return true;
  },

};
