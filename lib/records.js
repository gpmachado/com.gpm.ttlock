'use strict';

// recordType -> [kind, method, description], from TTLock's cloud record types.
const TYPES = {
  1: ['opened', 'app', 'phone app'],
  4: ['opened', 'passcode', 'passcode'],
  7: ['opened', 'card', 'card'],
  8: ['opened', 'fingerprint', 'fingerprint'],
  9: ['opened', 'other', 'wristband'],
  10: ['opened', 'key', 'mechanical key'],
  11: ['locked', 'app', 'phone app'],
  12: ['opened', 'gateway', 'remotely through the gateway'],
  29: ['alert', 'other', 'force applied to the lock'],
  30: ['other', 'other', 'door closed'],
  31: ['other', 'other', 'door opened'],
  32: ['opened', 'other', 'from the inside'],
  33: ['locked', 'fingerprint', 'fingerprint'],
  34: ['locked', 'passcode', 'passcode'],
  35: ['locked', 'card', 'card'],
  36: ['locked', 'key', 'mechanical key'],
  44: ['alert', 'other', 'tampering'],
  45: ['locked', 'other', 'automatically'],
  46: ['opened', 'other', 'unlock button'],
  47: ['locked', 'other', 'lock button'],
  48: ['alert', 'other', 'blocked after several invalid attempts'],
  49: ['opened', 'card', 'hotel card'],
  50: ['opened', 'other', 'high temperature'],
  51: ['denied', 'card', 'deleted card'],
  52: ['locked', 'app', 'deadlock, phone app'],
  53: ['locked', 'passcode', 'deadlock, passcode'],
  55: ['opened', 'remote', 'remote control'],
  57: ['opened', 'other', 'QR code'],
  58: ['denied', 'other', 'expired QR code'],
  59: ['locked', 'other', 'double lock'],
  60: ['other', 'other', 'double lock released'],
  61: ['locked', 'other', 'QR code'],
  62: ['denied', 'other', 'QR code'],
  63: ['opened', 'other', 'passage mode'],
  64: ['alert', 'other', 'door left open'],
  // TTLock gives no reason, so these are not reported as denied access.
  65: ['alert', 'other', 'failed to unlock'],
  66: ['alert', 'other', 'failed to lock'],
  67: ['opened', 'other', 'face'],
  68: ['denied', 'other', 'face'],
  69: ['locked', 'other', 'face'],
  71: ['denied', 'other', 'expired face'],
  75: ['opened', 'app', 'phone app'],
  76: ['opened', 'gateway', 'remotely through the gateway'],
  // 77-83: the first of two people was verified; the lock has not opened yet.
  77: ['other', 'app', 'phone app accepted, waiting for a second person'],
  78: ['other', 'passcode', 'passcode accepted, waiting for a second person'],
  79: ['other', 'fingerprint', 'fingerprint accepted, waiting for a second person'],
  80: ['other', 'card', 'card accepted, waiting for a second person'],
  81: ['other', 'other', 'face accepted, waiting for a second person'],
  82: ['other', 'remote', 'remote control accepted, waiting for a second person'],
  83: ['other', 'other', 'palm accepted, waiting for a second person'],
  84: ['opened', 'other', 'palm'],
  // TTLock documents 85 as a success, other sources as a failure: `success` decides.
  85: ['opened', 'other', 'palm'],
  86: ['locked', 'other', 'palm'],
  88: ['denied', 'other', 'expired palm'],
  // Not in TTLock's list; taken from the hass-ttlock project.
  91: ['denied', 'card', 'card'],
  92: ['opened', 'passcode', 'administrator passcode'],
};

/** @returns {boolean} whether TTLock's record type has a description here */
function isKnown(type) {
  return type in TYPES;
}

function describe(record) {
  const [kind, method, description] = TYPES[record.type] || ['other', 'other', `event ${record.type}`];
  return {
    ...record,
    kind: kind === 'opened' && !record.success ? 'denied' : kind,
    method,
    description,
  };
}

// The API filters by when the event happened, but a record can be uploaded later,
// so every poll looks back this far and skips what it has already seen.
const LOOKBACK = 24 * 60 * 60 * 1000;

/**
 * state: { since, seen: { [recordId]: date } }, or null on the first poll.
 * Returns the new events, oldest first. The first poll only returns the
 * baseline, flagged so that old events do not notify or start Flows.
 */
function processRecords(state, records, now) {
  const first = !state;
  const seen = first ? {} : state.seen;
  const events = records
    .filter(record => !(record.id in seen))
    .sort((a, b) => a.date - b.date || a.id - b.id)
    .map(describe);

  const nextSeen = {};
  for (const record of records) nextSeen[record.id] = record.date;
  return { first, events, state: { since: now - LOOKBACK, seen: nextSeen } };
}

module.exports = { describe, isKnown, processRecords, LOOKBACK };
