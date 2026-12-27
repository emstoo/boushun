import { haveDifferentMacs, haveSameMac, normalizeMac } from "./mac.js";

/** Returns whether two devices share an IP address and no MAC address shows that they differ. */
export function sharesAddress(left, right) {
  return (left.addresses ?? []).some((address) => right.addresses?.includes(address)) && !haveDifferentMacs(left, right);
}

/**
 * Returns the only device that an IP address identifies, for a device whose MAC
 * address did not match. A device with further IPv4 addresses does not count,
 * because other devices can be hidden behind its MAC address, as with proxy ARP.
 */
export function deviceByAddress(devices, wanted) {
  const [match, ...others] = devices.filter((device) => sharesAddress(device, wanted));
  if (!match || others.length) return null;
  return match.addresses.every((address) => address.includes(":") || wanted.addresses.includes(address)) ? match : null;
}

/** Returns whether two devices have different MAC or EUI-64 addresses. */
export function haveDifferentHardware(left, right) {
  return haveDifferentMacs(left, right) || Boolean(left.eui64 && right.eui64) && left.eui64 !== right.eui64;
}

/**
 * Returns whether two devices with the same id are different. MAC and EUI-64
 * addresses show it. The exports of two files can use the same simple ids, so their devices are
 * different unless they share an address.
 */
export function isOtherDevice(left, right, inOtherFile) {
  if (haveDifferentHardware(left, right)) return true;
  if (left.eui64 && right.eui64) return false;
  return inOtherFile && !haveSameMac(left, right) && !sharesAddress(left, right);
}

/** Returns the id of a device that has none of its own or whose id another device uses. */
export function ownDeviceId(device) {
  const mac = normalizeMac(device.mac);
  return mac || !device.addresses?.length ? `device:mac:${mac}` : `device:ip:${device.addresses[0]}`;
}

/** Returns such an id, or another given one, with a number if one of the devices has it or it is reserved. */
export function unusedDeviceId(device, devices, reserved = [], id = ownDeviceId(device)) {
  const used = new Set([...devices.map((item) => item.id), ...reserved]);
  let unused = id;
  for (let number = 2; used.has(unused); number += 1) unused = `${id}-${number}`;
  return unused;
}

/** Returns whether nothing but a controller export showed that a device exists. */
export function isOnlyExported(device) {
  return device.source === "controller-export" && (device.sourceKinds ?? []).every((kind) => kind === "controller-export");
}
