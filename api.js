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

  async getPin({ homey }) {
    return { enabled: homey.app.pin.enabled };
  },

  async setPin({ homey, body }) {
    await homey.app.setPin(body || {});
    return true;
  },

  async clearPin({ homey }) {
    homey.app.clearPin();
    return true;
  },

};
