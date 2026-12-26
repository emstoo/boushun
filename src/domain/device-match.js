import { haveDifferentMacs } from "./mac.js";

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
