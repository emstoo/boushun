const CANONICAL_MAC = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const HYPHENATED_MAC = /^(?:[0-9a-f]{2}-){5}[0-9a-f]{2}$/;
// Tools write these if they do not know the address, so they do not identify a device.
const UNKNOWN_MACS = new Set(["000000000000", "ffffffffffff"]);
const COMPACT_MAC = /^[0-9a-f]{12}$/;

/**
 * Normalizes the input formats supported by the collectors. Invalid input and
 * addresses that mean "unknown" return null.
 */
export function normalizeMac(value) {
  if (typeof value !== "string") return null;
  return isUnknownMac(value) ? null : compactMac(hexDigits(value));
}

/** Returns whether the text is a MAC address that means "unknown". */
export function isUnknownMac(value) {
  return UNKNOWN_MACS.has(hexDigits(value));
}

/**
 * Validates operator/API input against canonical, hyphenated, and compact
 * forms. Invalid input returns null.
 */
export function normalizeMacInput(value) {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (!CANONICAL_MAC.test(normalized) && !HYPHENATED_MAC.test(normalized) && !COMPACT_MAC.test(normalized)) return null;
  return compactMac(normalized.replaceAll(":", "").replaceAll("-", ""));
}

/** Returns whether two devices have MAC addresses that show they are not the same device. */
export function haveDifferentMacs(left, right) {
  const [leftMac, rightMac] = [normalizeMac(left.mac), normalizeMac(right.mac)];
  return leftMac !== null && rightMac !== null && leftMac !== rightMac;
}

export function isLocallyAdministeredMac(value) {
  const mac = normalizeMac(value);
  return mac ? (Number.parseInt(mac.slice(0, 2), 16) & 2) !== 0 : false;
}

function hexDigits(value) {
  return value.toLowerCase().replace(/[^0-9a-f]/g, "");
}

function compactMac(compact) {
  if (!COMPACT_MAC.test(compact)) return null;
  return compact.match(/.{2}/g).join(":");
}
