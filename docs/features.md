# Boushun Feature Reference

Boushun 0.2.3 provides:

- A v2 inventory with separate Device, Interface, IP assignment, VIP, Network, and Service entities.
- A source-composed Current state: a later passive, TCP, or UDP run replaces only that source's observation instead of erasing other valid results; historical detail and comparison use the same as-of semantics.
- Explicit local configuration loading from interfaces and routes, followed by separate Passive source refresh or authorized active checks. Live startup preserves the database without collecting.
- Passive source records from the neighbor cache, resolver configuration, DHCP leases, Kubernetes Nodes and Services, optional controller exports, and a local IEEE OUI CSV.
- Cache/export-only devices in a collapsed unconfirmed-candidate list, excluded from default topology. Configured local objects, API-registered resources, and direct responses have distinct status labels.
- Bounded Standard discovery with one ICMP echo attempt per address and per-target positive/negative evidence.
- Deep discovery with mDNS, SSDP, and read-only SNMPv3 collection of system, IF-MIB, LLDP-MIB, and BRIDGE-MIB/FDB data.
- Physical, Logical, and Services map views with confidence and layer filtering.
- Evidence-only Physical links with a separate unplaced-device tray, and an external-path-first Services view with ClusterIP-only services collapsed.
- View-specific automatic layouts and independently pinned positions for Physical, Logical, and Services views; automatically placed cards keep clear of pinned ones. **Reset layout** removes only the pins of the shown view. It also removes pins without a view name, which old databases can contain, for the devices in that view.
- Collector health, per-interface map/identity/scan controls, aggregated evidence, and arbitrary snapshot comparison.
- Separate retrieval, source observation, and direct response times. Confirmation belongs to an address and method; rereading cached data does not renew it. Result views describe the last completed checks, not continuous online status.
- Identity review for suspicious shared-MAC/many-address groupings, conflicted confidence, non-destructive naming suggestions, and an audited recommended split action.
- Independent TCP service discovery across every usable IP in a selected range, with LAN, web, Kubernetes, and custom-only presets plus per-run custom ports.
- Independent, rate-limited UDP service discovery with safe common, IoT, and custom-only presets, protocol-aware probes, one timeout retry, and explicit `open-or-filtered` results.
- A dedicated searchable Open ports screen showing TCP and UDP results with protocol and confirmed/changed/uncertain filters; TCP is reported as no longer open and UDP as no longer confirmed without overstating timeout evidence.
- Compact confirmed-port rows in the map detail drawer for device and IP nodes, with uncertain UDP checks kept in a separate warning.
- Per-protocol scope, port coverage, observation freshness, and new/no-longer-confirmed changes only when a prior scan has the same protocol, CIDR, and port set.
- Per-device or VIP/address `/32` TCP/UDP rescans plus inventory, open-port, and target-specific CSV exports.
- Persisted TCP/UDP schedules with a 15-minute minimum interval, one-scan-at-a-time execution, and in-app notifications for newly opened ports after a comparable baseline.
- A consistent action hierarchy with persistent control boundaries, visible keyboard focus, explicit detail buttons, and responsive pointer targets that remain distinct from read-only observations.
- An actionable Physical map empty state that explains accepted link evidence and links directly to Deep scan or source configuration.
- Asynchronous scans with phase progress, status polling, and cancellation.
- A sticky global scan status showing scan type, target, phase, completed/total checks, discoveries, elapsed time, percentage, and cancellation from every screen.
- Manual device name, role, tags, merge, and IP split projections with an audit trail.
- Semantic diffs for device identity, IP assignment, services, and links; ARP state-only churn is ignored.
- A MAC-centered device timeline over retained snapshots, reachable from History and Inventory, that keeps shared-MAC and manual-split branches separate and presents missing observations as unknown connectivity.
- Full database export, validated import preview, and confirmed reset with automatic rolling pre-change backups. Reset remains empty after reload or restart, including the local demo; local configuration loading restores only the probe and eligible ranges.
- Zoom, pan, viewport reset, node pinning, search, JSON/SVG export, and atomic local storage.

## Static read-only demo

The [public demo](https://emstoo.github.io/boushun/) uses the same UI with bundled synthetic observations and no live Boushun backend. The capabilities above describe the local server; the static demo has these limits:

| Capability | Local server | Static demo |
|---|---|---|
| Observations | Local collection and configured integrations | Generated synthetic snapshot only; no LAN collection |
| Navigation, search, filters, node inspection, pan/zoom | Available | Available |
| Node dragging and automatic-layout reset | Positions can be saved to the database | Current page session only; reload discards changes |
| JSON, SVG, inventory/ports/target CSV exports | Available | Synthetic data only; JSON and inventory/ports CSV are build-time files |
| History | Snapshot comparison is available with at least two snapshots; MAC-centered history is available for retained MAC observations | One generated snapshot disables comparison but still provides synthetic MAC-centered history |
| Scan, identity, interface-policy, schedule, and notification changes | Available subject to normal validation and busy-state restrictions | Disabled, including dynamically rendered controls |
| Database export, import, and reset | Available | Disabled; the database summary is view-only |

Fixture-loading failures show a persistent error and a reload action while mutations remain disabled. Layout changes are not persisted to browser storage or a server. See [operations](operations.md#static-demo-build-and-publication) for generation, publication, and recovery.

The local synthetic demo server uses the normal writable runtime and the same server safety checks. It is not the static read-only mode and must not be published remotely.
