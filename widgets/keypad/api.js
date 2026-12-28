'use strict';

module.exports = {

  async getStatus({ homey }) {
    const { app } = homey;
    return { locks: app.getLocks(), enabled: app.pin.enabled, blockedUntil: app.pin.blockedUntil };
  },

  async unlock({ homey, body }) {
    const { lockId, pin } = body || {};
    return homey.app.unlock({ lockId, pin });
  },

};
