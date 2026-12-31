'use strict';

/**
 * Finds the lock that a TTLock callback is about. The rest is ignored on purpose:
 * callbacks are not signed and can contain passcodes, so they only tell when to check.
 * @param {string|object} body form fields or JSON, as text or already parsed
 * @returns {string|null} the lock id, or null when the callback is not understood
 */
function readLockId(body) {
  let fields = body;
  if (Buffer.isBuffer(fields)) fields = fields.toString('utf8');
  if (typeof fields === 'string') {
    try {
      fields = JSON.parse(fields);
    } catch (err) {
      fields = Object.fromEntries(new URLSearchParams(fields));
    }
  }
  const id = fields && typeof fields === 'object' ? String(fields.lockId ?? '') : '';
  return /^\d+$/.test(id) ? id : null;
}

module.exports = { readLockId };
