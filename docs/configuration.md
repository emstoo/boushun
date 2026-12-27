# Boushun Configuration and Data Sources

Run commands in this document from the repository root. Relative paths are resolved from that directory.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `BOUSHUN_HOST` | `127.0.0.1` | Loopback HTTP listen address (`127.0.0.1`, `::1`, or `localhost`) |
| `BOUSHUN_PORT` | `4177` | HTTP listen port |
| `BOUSHUN_DATA_DIR` | repository `data/` or container `/data` | State directory |
| `BOUSHUN_ALLOWED_CIDRS` | unset; active scans disabled | Comma-separated IPv4 CIDRs; the entire requested scan range must be allowed |
| `BOUSHUN_DHCP_LEASE_PATHS` | known dnsmasq paths | Colon-separated dnsmasq, ISC, or Kea lease files |
| `KUBECONFIG` | standard kubeconfig search | Optional path used by the Kubernetes client |
| `BOUSHUN_OUI_PATH` | `$BOUSHUN_DATA_DIR/oui.csv` | IEEE MA-L CSV |
| `BOUSHUN_SNMP_CONFIG` | unset | SNMPv3 target JSON path |
| `BOUSHUN_CONTROLLER_SNAPSHOT_PATHS` | unset | Colon-separated normalized controller JSON exports |

## Container inputs

Mount SNMPv3 configuration, kubeconfig, controller exports, and DHCP leases explicitly. For example, create an ignored `compose.override.yaml` after creating the referenced local files:

```yaml
services:
  boushun:
    environment:
      BOUSHUN_SNMP_CONFIG: /run/boushun/snmp-targets.json
      KUBECONFIG: /run/boushun/kubeconfig
    volumes:
      - ./config/snmp-targets.json:/run/boushun/snmp-targets.json:ro
      - ./config/kubeconfig:/run/boushun/kubeconfig:ro
```

Remove unused entries. A kubeconfig that refers to separate certificate files also needs those files mounted and its paths adjusted for the container. Use the same pattern with `BOUSHUN_CONTROLLER_SNAPSHOT_PATHS` or `BOUSHUN_DHCP_LEASE_PATHS` for other read-only sources. Never bake credentials into the image or commit the local configuration files.

For Helm, use `extraEnv`, `extraVolumeMounts`, and `extraVolumes` to reference an existing Kubernetes Secret or other read-only volume. Keep credential values out of Helm values and source control; the chart does not create, copy, or inspect Secrets. In-cluster Kubernetes collection normally uses the chart ServiceAccount and does not require a kubeconfig mount.

## OUI data

Boushun never downloads OUI data at runtime. Update the local database deliberately:

```console
./scripts/update-oui.sh data/oui.csv
```

For the standard container, update the persistent volume instead:

```console
docker compose exec boushun ./scripts/update-oui.sh /data/oui.csv
```

The script downloads the IEEE MA-L UTF-8 CSV, requires its expected header and at least 1,000 valid MA-L records, then atomically replaces the destination with mode `0600`. An HTTP error, empty response, HTML response, invalid header, or insufficient record count leaves the previous database untouched.

For Helm, update the chart's persistent volume from the explicitly named Boushun Pod:

```console
kubectl -n boushun get pods -l app.kubernetes.io/instance=boushun
kubectl -n boushun exec <pod-name> -c boushun -- ./scripts/update-oui.sh /data/oui.csv
kubectl -n boushun exec <pod-name> -c boushun -- stat -c '%u:%g %a %s' /data/oui.csv
```

Expect UID/GID `1000:1000`, mode `600`, and a nonzero byte count. Then run **Refresh source records** or a Passive scan; Passive collection does not send active probes. The Sources screen must show **OUI vendor database** as `connected` with a nonzero record count. A missing file is `not-configured`; an unreadable or invalid file is `degraded` with a distinct fixed message. Automatic OUI updates are intentionally absent. If automation is added outside Boushun, keep it disabled by default and require explicit operator opt-in.

## SNMPv3

Copy `config/snmp-targets.example.json` outside the source tree, replace the placeholder keys, set mode `0600`, and point `BOUSHUN_SNMP_CONFIG` to it. The supported levels are `noAuthNoPriv`, `authNoPriv`, and `authPriv`; `authPriv` with SHA-256 and AES is the default. Credentials are read from the file and excluded from API responses, evidence, errors, and command lines.

Only explicitly listed targets are contacted. Each session is closed after its bounded read. LLDP produces strong links; an FDB-only placement is inferred.

## Controller bridge schema

Vendor bridge scripts can periodically produce read-only JSON for Boushun while keeping controller credentials in the bridge environment:

An optional top-level `observedAt` ISO timestamp records when the bridge observed the source data. Missing, invalid, or future timestamps are treated as unknown. Reading the file again updates retrieval time only; even a reported `UP` state remains candidate evidence rather than a direct response. Unchanged content retains its evidence identity.

Names and ids are stored as text, so a numeric id such as `7` becomes `"7"`. A device name of `false` means that the name is unknown. A field whose value has an unusable type, such as an object in `name`, is ignored with a warning, and the rest of the record is kept. In a list, only the unusable items are ignored. Text instead of a list is used as its only item. Each entry of a service `ports` list is an object with `port` and the optional fields `protocol`, `name`, and `nodePort`; other fields of an entry are not stored.

If local collection already found a device with the same MAC address, or with the same IP address and no different MAC address, the exported device is combined with it. Otherwise it is added as its own device, also when only the MAC addresses differ, or when exported devices with different MAC or EUI-64 addresses have the IP address of a local device without a MAC address. A MAC or EUI-64 address of only zeros or only `ff` counts as missing. Use each `id` once per file; a repeated `id` causes a warning. Two exported devices with the same MAC address are one device. If several files use one `id` for different devices, none of the exported devices keeps it. Each gets the id of the local device that it is combined with, another `id` that an export gives it, or one from its MAC or IP address. The new id ends with a number if it also means several devices. Names, map positions, and merges that you saved for this `id` no longer apply to them, with two exceptions: a local device keeps its own id and what you saved for it while local collection finds it, and a merge that has this `id` as its target still applies to the other devices in it, which then have this `id` and the name and position that you saved for it. For this reason, use an `id` that starts with `device:ip:` or `device:mac:` only for the device that has this address. Records of several files with one `id` are the same device only if they also have the same MAC or EUI-64 address, or the same IP address and no different MAC addresses. Records that repeat an `id` in one file are the same device unless their addresses show several devices. Give a device that has no MAC and IP address, such as a Zigbee device with an EUI-64 address, an `id` that no other file uses, for example one that contains the address. If the `id` is missing or means several devices, the device gets an id from the file path, its `id`, and the address, and loses what you saved for it when one of these changes. Without an `id`, it is stored only if `mac` is an EUI-64 address.

A link connects two devices by `id` and follows a device that is combined with a local one. An `id` means the device that the same file declares. If that has no address, or if the file does not list the `id` any more, it means the device for which the file used the `id` last, so do not reuse the `id` of a removed device. Boushun knows this only from the stored history, which holds the last 50 scans, so keep the devices that a link uses in the file, with their addresses. If the file never used the `id` for a device with an address, it means a device of another file or a local device. A file that lists such an `id` without an address must use the id of a local device or one that starts with `device:mac:`; otherwise the link is not shown. To refer to a device of another file, leave it out of the `devices` of this file. Include `mac` where possible: with an IP address alone, a link to a local device is stored only if the address belongs to exactly one local device and the export lists all IPv4 addresses of that device. If the export has a `mac` and lists all addresses of several local devices without one, these count as one device. A link is also not stored if its `id` means several devices. A link to a device that the scan did not find is shown only if an earlier scan found that device on the local network, with SNMP, or by its response, and the current state still contains it. If several exported devices have the address that answered, the answer counts only for the one with a MAC address, and for none if several have different ones or none has one.

The optional link `id` keeps a link apart from others in the file. Without it, a link is identified by the file path, `source`, `target`, `layer`, and `relation`, so regenerating the file does not create a new link. Give parallel links with the same values their own `id`, because their order in the file identifies them otherwise. A link that is removed from the file disappears with the next scan that reads it.

If a file cannot be read, the scan warns and uses the content of the last successful read in the stored history, as if the file had not changed. This also applies to a deleted file; to remove its devices and links, remove its path from `BOUSHUN_CONTROLLER_SNAPSHOT_PATHS`. They then disappear with the next scan other than a local refresh, except for devices that another source also found. Until the file can be read again, a device without `mac` can be matched to a different device that got its IP address in the meantime, and the same applies to an SNMP answer from an address in the file.

If a file is not valid JSON, the warning names the file but never quotes its content.

```json
{
  "devices": [{ "id": "device:ap-1", "name": "AP", "mac": "00:11:22:33:44:55", "addresses": ["192.168.50.20"], "role": "access-point" }],
  "links": [{ "source": "device:switch-1", "target": "device:ap-1", "layer": "l2", "relation": "controller-uplink", "confidence": "strong", "label": "port 8" }],
  "services": []
}
```
