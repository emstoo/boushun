# Boushun Test Design

## 1. Purpose and Design Approach

This document derives required test coverage for Boushun 0.2.3 from product behavior, public APIs, configuration, data model, user interface, and operational constraints, rather than treating existing tests as the specification. The functional scenarios define the required behavior; Section 8 records the current execution paths, CI checks, and validation boundaries.

The design is based on the feature, API, configuration, and operations references in `docs/`, `README.md`, `SECURITY.md`, `package.json`, `compose.yaml`, `Dockerfile`, `config/snmp-targets.example.json`, the build/maintenance scripts, and the production implementation under `src/`. Expected results are expressed as externally observable behavior, persisted-data invariants, and external-system boundaries rather than internal function placement.

The primary quality goals are:

- Never send packets to an unauthorized address or an excessively broad range.
- Do not confuse collection failure, lack of response, and a confirmed closed port.
- Preserve the latest valid observation from each source when another source produces a newer snapshot.
- Never persist partial results from a cancelled scan.
- Prevent unintended state loss or corruption during import, reset, migration, and concurrent writes.
- Never expose SNMPv3 credentials, kubeconfig material, or other secrets through APIs, evidence, errors, or logs.
- Display physical links only when supported by evidence, without presenting inference as fact.

## 2. Scope

### In scope

- IPv4/CIDR parsing, permitted ranges, and host enumeration
- Passive, Standard, and Deep network observation
- TCP and UDP service discovery
- Collection and normalization for Linux, DNS, DHCP, Kubernetes, controller exports, OUI, mDNS, SSDP, and SNMPv3
- Source-composed Current state, history, arbitrary snapshot comparison, and presence
- Inventory, identity review, manual overrides, merges, and splits
- Physical, Logical, and Services topologies, layout, and viewport behavior
- Asynchronous jobs, cancellation, mutual exclusion, schedules, and notifications
- JSON store, v1/v2 loading, export, import preview, import, reset, and backups
- HTTP APIs, CSV/JSON/SVG exports, static UI, and security headers
- Static read-only demo generation and publication from synthetic projected API fixtures without exposing the Boushun server
- Startup configuration, loopback request-host/origin restrictions, container privileges, and persistence boundaries
- Accessibility, keyboard operation, and important responsive behavior

### Normally out of scope

- IPv6 NDP, distributed probes, embedded UniFi/Omada authentication, and other features outside the current documented boundaries
- Correctness of IEEE data, Kubernetes itself, or SNMP devices themselves
- Discovery against the internet or a production LAN without explicit authorization
- Remote or multi-user publication of the Boushun server, including authentication, TLS, and proxy/firewall behavior; the generated static read-only demo is covered separately
- Pixel-perfect CSS matching; inaccessible controls, missing information, overlap, and missing focus behavior remain in scope

## 3. Priorities and Test Levels

| Priority | Definition |
|---|---|
| P0 | Can cause unauthorized scanning, secret disclosure, data corruption, false operational conclusions, or loss of a primary API |
| P1 | Can break a major feature, make history/topology/notifications inconsistent, or cause a recoverable persistence failure |
| P2 | Can degrade supporting displays, usability, compatibility, or diagnostics |

| Level | Primary purpose | External effects |
|---|---|---|
| Unit | Parsing, normalization, composition, diffs, layout, and input boundaries | None |
| Component | Collectors, store, jobs, and scheduler through replaceable boundaries | Temporary files and loopback only |
| API integration | HTTP contracts with a temporary store and fake collectors | Loopback only |
| UI/E2E | Primary browser-based user workflows | Fake APIs, static fixtures, or an isolated LAN |
| Deployment/acceptance | Privileges, persistence, static publication boundaries, and real collection on Linux or in a container | Local static artifacts, public-demo HTTPS checks, or explicitly authorized isolated scan ranges |

P0 behavior must be covered beyond unit level at the applicable API integration or deployment boundary. Time, UUIDs, DNS, sockets, the filesystem, Kubernetes APIs, SNMP sessions, and OS commands should be controllable so routine automation is deterministic.

## 4. Test Data and Environments

### Baseline datasets

- IPv4: all three private blocks, link-local, loopback, public, network/broadcast addresses, `/24`, `/25`, `/31`, `/32`, and invalid octets/prefixes.
- Devices: scanner, gateway, switch, access point, host, Kubernetes node, host without a MAC, and a suspicious grouping with at least three IPv4 addresses sharing one MAC.
- Observations: Passive, ICMP, Deep, TCP, and UDP observations with distinct timestamps and snapshot IDs.
- Services: TCP open/closed/timeout, UDP open/closed/open-or-filtered, Kubernetes ClusterIP/LoadBalancer/NodePort, and controller services.
- Topology: LLDP, FDB, controller links, a device without link evidence, a VIP, and a default route.
- Database: empty, v1, v2, maximum snapshot count, malformed JSON, structurally invalid state, and state containing excess audit/notification entries.
- Static demo: a fixed-clock synthetic projected state with representative topology, TCP/UDP services, history, automation/database summaries, and no live credentials or LAN observations.

Do not use real credentials in test SNMP configuration or kubeconfig files. Secret non-disclosure tests may place a harmless identifying marker only in a protected fixture. The oracle is that the marker never appears in an API body, snapshot, evidence record, warning, error, or log.

### Reset and observation datasets

Use only synthetic addresses within `192.168.50.0/24`, locally administered MACs, and `.test` names. Control collection and response clocks independently: an old source observation precedes reset, local loading follows reset, and later response and retrieval times differ. No test reads the host neighbor cache, credentials, mounted API configuration, or actual LAN. File tests use an isolated temporary store. API tests bind loopback. Browser tests drive the real UI against a synthetic server.

Fixtures include an unchanged STALE neighbor, REACHABLE/PERMANENT/NOARP entries, a DHCP lease, a saved controller export with and without source time, a Kubernetes registered node, a direct ICMP response without a neighbor entry, an ICMP timeout, TCP/UDP endpoints, and two addresses sharing one identity. Existing synthetic demo topology remains representative by supplying explicit synthetic response evidence.

### Network test isolation

- Unit and component tests replace connectors, probers, runners, APIs, and sessions. Observe destination, count, ordering, timeout, abort, and close behavior at those boundaries. Container CI additionally exercises real collection in a disconnected synthetic network namespace.
- Collection and local acceptance tests using real sockets are restricted to loopback or a dedicated network namespace/isolated LAN. The separate post-deployment smoke uses HTTPS to the public demo and its static resources; it never invokes a collection endpoint.
- Acceptance tests for multicast, ICMP, and SNMP require prior authorization for both the target CIDR and devices.
- Even in collection acceptance tests, constrain `BOUSHUN_ALLOWED_CIDRS` to the smallest range and verify that no scan packets are sent to public addresses through packet capture or a fake boundary.

## 5. Functional Test Design

### 5.1 IPv4 and scan boundaries

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| NET-01 | P0 | Provide valid IPv4 addresses and CIDRs | Octets, network, broadcast, first/last, and canonical values are consistent |
| NET-02 | P0 | Provide missing octets, non-digits, octets above 255, missing prefixes, or prefixes above 32 | Input is rejected before reaching any scan operation |
| NET-03 | P0 | Request a range broader than `/24` | Request is rejected as too broad and sends zero packets |
| NET-04 | P0 | Request public, loopback, or mixed private/public ranges | Anything outside private or link-local IPv4 is rejected |
| NET-05 | P0 | Request a range inside, equal to, outside, or partially overlapping an allowed CIDR; omit, empty, or malform the allowlist | Only fully contained ranges with a valid nonempty allowlist are accepted and remain eligible when narrower than the interface CIDR; invalid configuration sends no probes |
| NET-06 | P0 | Enumerate an ordinary subnet | Network and broadcast are excluded; each usable address appears once |
| NET-07 | P1 | Enumerate `/31` and `/32` | All addresses defined as usable by the product are returned without overflow or an infinite loop |
| NET-08 | P1 | Exclude a local address | Only the selected address is excluded; order and remaining addresses are preserved |
| NET-09 | P1 | Select a default range from multiple interfaces and policies | Only the first scan-eligible private/link-local interface becomes the default candidate |

### 5.2 Passive, Standard, and Deep collection

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| COL-01 | P0 | Start the application, load local configuration, or explicitly refresh Passive sources | Startup preserves stored state without network collection (a new synthetic demo may be seeded once). Local configuration reads interfaces/routes only. Passive source refresh may read neighbor cache, resolver, leases, and configured APIs, but starts no active probes. See [reset and observation acceptance](#513-reset-and-observation-acceptance) |
| COL-02 | P1 | One of address/route/neighbor collection fails | Preserve successful data, report degraded source health, and emit no secret-bearing warning |
| COL-03 | P1 | All local commands fail | Avoid an unnecessary collector crash and return diagnosable unavailable health/warnings |
| COL-04 | P1 | Supply valid interface, route, and neighbor JSON | Interface, network, gateway, device, and evidence references remain consistent |
| COL-05 | P0 | Supply FAILED/INCOMPLETE neighbors and each relevant NUD state | Failed neighbors are omitted; retained cache entries are candidates, never direct response confirmation. Preserve the reported NUD state separately |
| COL-06 | P1 | Supply dnsmasq, ISC, and JSON/Kea lease formats | Normalize address, MAC, hostname, expiry, and source, with names as text; isolate malformed documents as empty results |
| COL-07 | P1 | DHCP and reverse-DNS names conflict | Preserve the DHCP name and perform bounded reverse lookup only for unresolved addresses |
| COL-08 | P0 | Run a Standard scan | Send one ICMP attempt to each target except local/network/broadcast addresses and retain both positive and negative evidence |
| COL-09 | P0 | ICMP times out | Treat it as expected negative evidence, not an application failure or proof that the host is absent |
| COL-10 | P0 | Cancel Standard or Deep collection | Abort active operations and do not persist a partial snapshot |
| COL-11 | P1 | Run a Deep scan | Add mDNS, SSDP, and configured SNMPv3 to Passive/ICMP collection, with independent source health |
| COL-12 | P1 | Run Passive or Standard after a Deep scan | Mark Deep sources as not-run for the new snapshot without erasing their latest Current-state data |
| COL-13 | P1 | Load OUI CSV with quoting, duplicates, a header, and invalid rows | Load valid prefixes only and enrich only globally administered MAC addresses |
| COL-14 | P1 | Use locally administered, short, or unknown MAC addresses | Do not infer a manufacturer |

### 5.3 Kubernetes, controller, multicast, and SNMPv3

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| EXT-01 | P1 | No kubeconfig or ServiceAccount is available | Kubernetes is not-configured with empty data; overall collection continues |
| EXT-02 | P1 | Node and Service APIs both succeed | Normalize node roles/addresses/OS/architecture and service type/address/ports/NodePorts with verified evidence |
| EXT-03 | P1 | Only one Kubernetes API call succeeds | Preserve the available side and mark the source degraded |
| EXT-04 | P1 | Both API calls fail or time out | Mark the source unavailable without exposing credential or authentication material |
| EXT-05 | P0 | Abort the collector | End bounded API calls and do not persist a snapshot |
| EXT-06 | P1 | Import controller devices, links, and services | Enrich devices by MAC/address and add new entities/evidence without duplicates. Links follow a device that local collection already found. A regenerated export or a later scan shows each link once, and a removed link disappears. Exports that use one id for different devices or links, and devices with different MAC addresses at one IP address, stay separate |
| EXT-07 | P1 | A controller file is missing, malformed, or partial | Preserve valid fields and results from other files, use the last successful read of an unreadable file, mark the source degraded, and return a safe file-specific warning |
| EXT-08 | P0 | A controller document contains an out-of-schema secret marker, also inside a service port or next to a JSON syntax error | The marker never reaches a public API, warning, or evidence record; treat this as a security acceptance gate |
| EXT-09 | P1 | Receive duplicate or malformed mDNS/SSDP packets or a socket error | Deduplicate valid replies, ignore malformed packets, and close sockets at timeout or abort |
| EXT-10 | P0 | SNMP host/user/auth/priv fields are incomplete, or credential-bearing JSON is malformed | Reject invalid configuration before scanning; expose only a fixed safe error, never parser excerpts or file paths |
| EXT-11 | P1 | SNMP system/IF-MIB/LLDP/FDB reads succeed | Normalize system, interface, LLDP neighbor, bridge port, and FDB data and always close the session |
| EXT-12 | P1 | Some SNMP targets fail | Preserve successful targets, warn for failed targets, and close every session |
| EXT-13 | P0 | An SNMP error contains a key name and value | Redact the value from APIs, evidence, warnings, and logs |
| EXT-14 | P1 | Apply LLDP and FDB observations to topology | Use strong confidence for LLDP and inferred for FDB; never invent a link without a matching device |

### 5.4 TCP service discovery

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| TCP-01 | P0 | Combine a preset with single ports, ranges, duplicates, and reordered input | Validate, deduplicate, and sort ports |
| TCP-02 | P0 | Use 0, 65536, reversed ranges, non-numeric input, overlong input, or an empty custom-only preset | Reject with a client error before opening a connection |
| TCP-03 | P0 | Use 64 unique ports and then exceed the limit | Accept the limit and reject any excess before scanning |
| TCP-04 | P0 | Exercise maximum `/24` and 64-port coverage, then exceed an address or port boundary | Complete the maximum valid combination deterministically; rejected input makes zero connections |
| TCP-05 | P0 | Discover services regardless of ICMP results | Scan every usable address, including the probe host |
| TCP-06 | P1 | Simulate connect/refused/timeout/unreachable/unknown error | Distinguish open, closed, filtered-or-unreachable, unreachable, and error counts |
| TCP-07 | P1 | A connection opens | Send no application payload, close immediately, and record service, latency, and evidence |
| TCP-08 | P0 | Abort during the scan | Destroy active sockets and do not save a new snapshot |
| TCP-09 | P1 | Current state contains Kubernetes NodePorts | Add NodePorts to the Kubernetes preset without duplicates |
| TCP-10 | P1 | Concurrent workers complete out of order | Produce deterministic address/port ordering and accurate non-overflowing progress |

### 5.5 UDP service discovery

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| UDP-01 | P0 | Exercise valid, invalid, duplicate, and ranged preset/custom ports | Apply the independent 16-port UDP limit and normalize input |
| UDP-02 | P0 | Request ports 67, 68, 161, 162, 3702, or 5353 | Reject them before transmission because they belong to dedicated collectors |
| UDP-03 | P0 | Exercise maximum `/24` and 16-port coverage, then exceed an address or port boundary | Keep valid coverage within 4,096 checks; rejected input sends zero packets |
| UDP-04 | P0 | Scan DNS, NTP, NetBIOS, SSDP, CoAP, and an unknown port | Use bounded read-only protocol probes for known ports and an empty datagram for unknown ports |
| UDP-05 | P1 | Receive a valid reply, invalid-format reply, ICMP port-unreachable, or timeout | Keep state and service confidence distinct; do not confuse an open socket response with an identified service |
| UDP-06 | P0 | The first request times out and the retry responds | Retry once only and record the endpoint as open |
| UDP-07 | P0 | Both requests time out | Report open-or-filtered and do not add a confirmed inventory/topology service |
| UDP-08 | P0 | Configure a rate above the limit | Enforce an effective maximum of 50 datagrams per second |
| UDP-09 | P0 | Abort during delay, socket wait, or retry | Release timers/sockets and stop further sends and persistence |
| UDP-10 | P1 | Confirmed and uncertain endpoints coexist | Keep evidence, outcome counts, host/open/uncertain/transmission totals, and progress consistent |

### 5.6 Current state, inventory, and identity

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| INV-01 | P0 | No snapshot exists | Return empty inventory/topology without crashing the API or UI |
| INV-02 | P0 | Add local configuration, Passive, ICMP, Deep, TCP, and UDP snapshots in different orders | Preserve source-specific results with their original times. A successful comparable check replaces its own scope, including lost confirmation; unrelated workflows do not renew confirmation. Failures/cancellation do not replace successful results |
| INV-03 | P1 | Observe one device again by ID, MAC, or address | Merge addresses/evidence/sources without duplicates and retain the higher identity confidence |
| INV-04 | P0 | Build Current state | Do not mutate raw snapshots; composition records each source snapshot and timestamp |
| INV-05 | P1 | A scanner has synthetic and real interfaces | Replace the synthetic interface with real interfaces/addresses and omit loopback from the map |
| INV-06 | P1 | Evaluate defaults for virtual and down interfaces | Apply map/identity/scan defaults independently and let explicit settings override them |
| INV-07 | P1 | Set identity=false or map=false | Disable only that contribution or visibility without changing unrelated controls |
| INV-08 | P1 | A confirmed TCP/UDP endpoint has no assignment | Create an inferred device/interface/address and service linked to confirmed evidence |
| INV-09 | P0 | Only an uncertain UDP endpoint exists | Do not create an inventory device/service or topology entity |
| INV-10 | P1 | A Kubernetes external address matches a device address | Convert it to a separate VIP and preserve the former device as an advertiser |
| INV-11 | P1 | Use ClusterIP-only, LoadBalancer, and NodePort services | Collapse internal-only services and correctly build external paths and the NodePort group |
| INV-12 | P1 | One neighbor-cache MAC groups at least three IPv4 addresses | Mark identity conflicted and generate a review issue with keep/move guidance |
| INV-13 | P1 | Identity is address-only | Provide an informational issue and suggested name without claiming strong identity |
| INV-14 | P1 | Save manual name, role, and tags | Change only the projection, preserve raw observations, and append an audit record |
| INV-15 | P1 | Merge 2 to 20 devices | Move device, interface, assignment, advertiser, and link references consistently to the target |
| INV-16 | P1 | Apply manual/recommended splits before or after merges, then truncate the audit log | Move only selected addresses to the new device/interface and preserve merge/split application order independently of audit retention |
| INV-17 | P1 | Submit an invalid merge/split or request an unavailable recommendation | Reject without changing state or audit records |
| INV-18 | P0 | Local refresh changes the probe IP from `192.168.50.10` to `.20` after earlier active observations | Current self configuration contains only `.20` and the latest interfaces/routes/ranges. Other devices retain their response evidence; historical self configuration and raw snapshots remain unchanged |
| INV-19 | P1 | Load local configuration after DNS/DHCP records, then explicitly refresh Passive sources | Local loading retains DNS/DHCP data together with their original source status, snapshot ID, and time. The next Passive update replaces both data and source provenance, including a successful empty result |
| INV-20 | P1 | Kubernetes reports a Node with known `.2` and missing `.3` addresses, including duplicates | Add the missing address to the existing device with API evidence, without duplicate identities/assignments or mutating raw snapshots. Both addresses remain registered without a direct response time |

### 5.7 Topology, diffs, history, and layout

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| TOP-01 | P0 | Build the Physical view | Place only devices with explicit evidence links and put all others in the unplaced tray |
| TOP-02 | P1 | Calculate physical coverage | placed/total/percent match visible entities and remain valid for zero devices |
| TOP-03 | P1 | Build the Logical view | Correctly create network membership, VIP, advertiser, default-route, and Internet relationships |
| TOP-04 | P1 | Build the Services view | Show external device/VIP/service paths and collapse ClusterIP-only services |
| TOP-05 | P1 | Supply duplicate nodes/links or links with missing endpoints | Deduplicate by ID and remove links whose endpoints are absent |
| TOP-06 | P1 | Apply confidence, layer, and view filters | Show only matching items without changing the meaning of legends, counts, or details |
| TOP-07 | P1 | Change device identity/address/service/link across snapshots | Emit meaningful added/removed/changed events while ignoring ARP state-only churn |
| TOP-08 | P0 | Select a TCP/UDP comparison baseline | Use only an earlier scan with the same protocol, CIDR, and port set; when none exists, mark the observation as a baseline with no added or removed endpoints |
| TOP-09 | P0 | A formerly confirmed UDP endpoint is now uncertain | Report lost confirmation/uncertain, never confirmed closed |
| TOP-10 | P1 | Compare arbitrary from/to snapshots | Compose each side as of its selected point and return not-found for missing IDs |
| TOP-11 | P0 | Calculate presence over all history | Distinguish retrieval, source observation, and direct response times. Re-reading cached records never advances response time or response count. Historical projections use only evidence available at the selected point |
| TOP-12 | P1 | Compute automatic layout for all three views | Follow view-specific ranks/connections and give every node finite coordinates |
| TOP-13 | P1 | Load view-specific and legacy pins | Prefer view-specific pins and preserve independent positions after reload |
| TOP-14 | P1 | Save fractional, negative, over-20000, NaN, or invalid-ID positions | Keep only valid positions, round them, and clamp them to the supported range |
| TOP-15 | P2 | Zoom, pan, convert coordinates, and hit limits | Preserve the pointer center, clamp scale to 0.35–4, and restore defaults on reset |
| TOP-16 | P1 | Load the built-in demo without external collection | Produce an internally consistent state with valid evidence references, evidence-backed physical links, a logical Internet path, and representative confidence levels in every topology view |
| TOP-17 | P1 | Place cards automatically while other cards are pinned, and drop a card on another one | Automatic cards never overlap each other or a pinned card, and keep at least 8 pixels of space to a pinned one. Pinned cards stay where the user put them. A card without that space moves to the nearest free cell of its group when the dragged card is dropped; later groups move down only if the group needs another row |
| TOP-18 | P1 | Reset the layout of one view while other views have pins, also with a failing save, a card that is dropped during the save, a refresh during a save, a page that has not loaded, and a database that another tab replaced, also during a drag or while changes wait | Only the pins of the shown view are removed, and pins without a view name for its devices. Changes are saved one at a time in their order, also during a scan or a refresh, and a state that was requested before a save does not bring the older layout back. If a save fails or is rejected, the page shows an error and the layout without that change |

#### MAC-centered device timeline

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| MTL-01 | P1 | Normalize colon, hyphen, compact, mixed-case, malformed, short, and long MAC input | Equivalent valid API forms produce one canonical MAC; invalid forms are rejected, while collector normalization remains compatible with existing observations |
| MTL-02 | P1 | The same explicitly observed MAC has different IPs in successive snapshots | One selected timeline contains both points and qualifies the address change as occurring since the previous observation |
| MTL-03 | P0 | An IP-only observation precedes the first explicit MAC observation | The MAC timeline starts at the first explicit MAC association |
| MTL-04 | P0 | One MAC maps to multiple projected devices in one snapshot | API and UI retain separate branches and show an identity warning |
| MTL-05 | P0 | A manual split creates branches with the same observed MAC | The timeline preserves the split as separate branches |
| MTL-06 | P1 | A manual merge or device override applies to retained history | The current projection is shown consistently while raw snapshots remain unchanged |
| MTL-07 | P0 | Cache data is retrieved again without a direct response | Retrieval and response fields retain their separate evidence-derived times and counts |
| MTL-08 | P0 | The selected MAC is absent from one or more snapshots | Connectivity state remains unknown for the missing observation points |
| MTL-09 | P1 | A direct ICMP, TCP, UDP, SNMPv3, mDNS, or SSDP response belongs to a matching address | Method, address, optional port, evidence IDs, and original response time remain scoped and deduplicated |
| MTL-10 | P1 | Request an empty index, unknown valid MAC, invalid MAC, and populated timeline | Return the documented read-only empty, `404`, `400`, and success contracts |
| MTL-11 | P1 | Open the feature from History and Inventory, then edit or clear the selector | Both paths select the same canonical MAC and render the same data; compact and hyphenated input is normalized, while incomplete and unmatched input clears the previous result and shows the query state |
| MTL-12 | P1 | Use keyboard navigation, narrow viewport, and identity warnings | Controls remain operable and all meanings are conveyed through text and focus in addition to color and hover |
| MTL-13 | P0 | Build and load the public static fixture | Only synthetic MAC data is captured; timeline GETs work without a live API and mutations remain disabled |
| MTL-14 | P1 | Retained history reaches the configured maximum | Results remain bounded and label the oldest timestamp as retained history rather than complete lifetime history |
| MTL-15 | P0 | Inspect timeline responses with credential-bearing source fixtures | No credential value or raw sensitive source content appears |

### 5.8 Asynchronous jobs, schedules, and notifications

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| JOB-01 | P0 | Start a scan | Return 202 and a job ID; transition queued→running→completed with times and result snapshot ID |
| JOB-02 | P0 | Start another scan while one is active | Return conflict with the active job and do not start a second scan |
| JOB-03 | P0 | Cancel a queued or running job | Transition cancelling→cancelled without an error or partial snapshot |
| JOB-04 | P1 | Poll/cancel completed, failed, cancelled, and unknown jobs | Preserve terminal state and return not-found for an unknown job |
| JOB-05 | P1 | Submit malformed or oversized progress, metrics, or errors | Sanitize counts, percent, lengths, keys, and numeric values; expose no internal object |
| JOB-06 | P1 | Exceed job retention | Retain active jobs while removing older terminal jobs |
| SCH-01 | P0 | Create or update a schedule | Validate protocol, CIDR, preset, ports, and 15–10080 minutes; persist next run and audit |
| SCH-02 | P1 | Reach and exceed 10 schedules, then delete one | Enforce the limit; deleting a schedule never deletes observations |
| SCH-03 | P1 | Multiple schedules are due | Run one at a time in nextRunAt order and prevent duplicate execution from reentrant ticks |
| SCH-04 | P1 | A due schedule conflicts with an active scan | Mark it skipped and retain its next time and diagnostic state |
| SCH-05 | P1 | A scheduled scan succeeds, fails, or is cancelled | Keep runtime status, lastRunAt, nextRunAt, and bounded error text consistent |
| SCH-06 | P1 | A new port appears after a comparable baseline | Create one unread notification tied to the schedule |
| SCH-07 | P1 | Baseline differs, the port already existed, or fingerprint repeats | Do not create a notification or duplicate it |
| SCH-08 | P1 | Mark selected/all notifications read and exceed retention | Set readAt only on selected items and retain the latest 200 entries |
| SCH-09 | P0 | State cannot be read or written when the scheduler wakes | Keep the process running, report the error kind without state content, check again at the next interval, and never record a finished scan as failed |

### 5.9 Store, database, and backups

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| DB-01 | P0 | Initialize an empty data location | Create a 0700 data directory and 0600 version-2 state file |
| DB-02 | P0 | Initialize existing state | Preserve content and correct state-file permissions to 0600 |
| DB-03 | P0 | Submit concurrent writes | Serialize them without lost updates, partial JSON, or temporary-file collision |
| DB-04 | P0 | Save more snapshots than retained | Keep the latest 50 in order |
| DB-05 | P1 | Read v1 state, or state with numeric controller ids | Normalize to the v2 read model and safely write version 2 on the next mutation; a device with a numeric id stays the same device after the next collection |
| DB-06 | P0 | Export the database | Include format, schema, exportedAt, and complete state in a re-importable document, including snapshots that contain numeric controller names or ids |
| DB-07 | P0 | Preview import of wrapper/raw-v1/raw-v2 data | Validate and summarize without modifying state or creating a backup |
| DB-08 | P0 | Import malformed JSON, non-object data, unknown versions, bad types in any stored field that a view reads, excess snapshots, or extreme nesting | Reject with the location of the invalid value and preserve existing state; an accepted import never breaks an endpoint that reads it or the web app |
| DB-09 | P0 | Send an import body over 25 MiB | Reject without adopting the body or changing state |
| DB-10 | P0 | Use incorrect confirmation or import/reset during an active scan | Reject without changing backup or state |
| DB-11 | P0 | Import or reset successfully | Write a complete 0600 pre-change backup, then replace state atomically |
| DB-12 | P0 | Inject a filesystem failure during backup or primary write | Keep existing state readable and do not report success |
| DB-13 | P1 | Repeat imports/resets | Create operation-specific backups and retain only the latest five |
| DB-14 | P0 | Reset the database, reload, and restart | Clear observations, history, overrides, layout, DB settings, schedules, and notifications. Keep the DB empty through reload/restart; stale jobs and browser responses cannot restore pre-reset state. Preserve external inputs and retain the disclosed recovery backup |
| DB-15 | P1 | Read excess audit, notification, and schedule entries | Normalize to the supported limits and isolate invalid entries |

### 5.10 HTTP API, exports, and security

The HTTP endpoint and response-header requirements here apply to the local Boushun server. The static demo has no HTTP API; its hosting and read-only behavior are covered by UI-21 through UI-23 and DEP-08/DEP-09.

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| API-01 | P0 | Request `/api/health` and `/api/state` | Return consistent status, active scan, Current projection, topologies, source health, presence, and settings |
| API-02 | P1 | List/view/compare history | Return summaries and as-of projections; missing IDs return not-found |
| API-03 | P1 | Exercise valid/invalid methods, paths, and bodies for every mutation endpoint | Return documented status/error JSON and perform no unintended mutation |
| API-04 | P0 | Send malformed JSON, values of the wrong type, an invalid URL, or a normal API body over 64 KiB | Return a client error while keeping the process and state healthy |
| API-05 | P0 | Store/collector returns ENOENT, EACCES, EPERM, or a long error, or a response cannot be serialized | Suppress sensitive paths/details and return bounded safe error text; never leave a response open |
| API-06 | P0 | Request API, static, not-found, and error responses | Always apply nosniff, frame denial, no-referrer, and strict CSP headers |
| API-07 | P0 | Bind to loopback and non-loopback addresses | Loopback starts normally; every non-loopback address is rejected before the store or collector is initialized |
| API-08 | P0 | Download every export type | Use appropriate cache control, content type, content disposition, and filename |
| API-09 | P0 | Export CSV containing commas, quotes, newlines, or leading `= + - @` | Quote safely, mitigate formula injection, and include a UTF-8 BOM |
| API-10 | P1 | Export inventory, ports, and a selected target | Columns and protocol/state/change/coverage/device meanings match the UI |
| API-11 | P0 | Place credential markers in SNMP/kubeconfig/source fixtures | No marker appears in state, exports, errors, CSV, or UI |
| API-12 | P1 | Request root/JS/CSS and unknown/traversal paths | Return correct MIME/cache behavior, JSON not-found for unknown paths, and no traversal |
| API-13 | P0 | Send an unknown/malformed Host, a cross-origin browser request, a same-origin request, and an Origin-less local request | Reject the unknown or malformed Host before routing, reject cross-origin requests before mutation, and accept same-origin or non-browser local clients |

### 5.11 UI and user workflows

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| UI-01 | P1 | Load initial, empty-database, normal, and demo states | Correctly switch loading, empty, recovery, demo, and Current-state summaries |
| UI-02 | P1 | Navigate through every sidebar screen | Topology, Open ports, Inventory, Evidence, Sources, History, Automation, and Database do not overlap |
| UI-03 | P1 | Select profile/CIDR in the scan dialog | Offer only allowed candidates and show global status after starting |
| UI-04 | P0 | Poll, cancel, or reload during a scan | Restore scan kind, target, phase, counts, result, elapsed time, percent, and cancellation |
| UI-05 | P1 | Edit TCP/UDP preset and custom ports | Preview target/port counts consistently with server validation and block unsafe/excess input |
| UI-06 | P1 | Search/filter Open ports by protocol/state | Keep confirmed, no-longer-open/confirmed, and uncertain meanings distinct |
| UI-07 | P0 | Display a UDP timeout | Never mix it with confirmed open topology, display, or counts |
| UI-08 | P1 | Change map view/layer/confidence/search | Synchronize graph, legend, caption, empty state, and unplaced/group companion; label every node status in a shared legend without relying on color alone |
| UI-09 | P1 | Open nodes/links with pointer and keyboard | Reach the same details/evidence/actions and allow the detail view to close |
| UI-10 | P1 | Drag nodes, pan, zoom by wheel/buttons, and reset | Avoid accidental clicks and keep pinning separate from viewport movement |
| UI-11 | P1 | Override, merge, split, or apply a recommended split | Refresh projection and audit after confirmation while preserving raw evidence |
| UI-12 | P1 | Run target `/32` TCP/UDP rescans and target CSV export | Limit operation to the selected device/VIP/address without broadening to the network |
| UI-13 | P1 | Toggle map/identity/scan policy for an interface whose eligible candidate is equal to or narrower than its CIDR | Reflect saved controls in candidates, inventory, and map according to each policy without dropping contained narrower candidates |
| UI-14 | P1 | Compare arbitrary history entries | Associate semantic events with the selected snapshot metadata |
| UI-15 | P0 | Preview→IMPORT, RESET, and database failure paths | Preview is non-mutating; confirmation and active-scan gates are explicit; failures remain recoverable |
| UI-16 | P1 | Create/update/delete/run/toggle schedules and read notifications | Keep API state, badges, and lists synchronized without double submission |
| UI-17 | P2 | Use keyboard-only navigation, focus indicators, and screen-reader names | Reach every action; icons, dialogs, progress, and status expose identifiable name/role/state; persistent focus and control boundaries meet the project's 3:1 contrast threshold and control text meets 4.5:1 |
| UI-18 | P2 | Use narrow viewports, touch, and high zoom | Prevent control overlap or content loss, keep interactive controls distinguishable from static content, and provide pointer targets at least 40 CSS pixels high |
| UI-19 | P1 | API times out, returns 4xx/5xx, or polling stops | Show a safe toast/banner and restore buttons/loading to a usable state |
| UI-20 | P1 | Export JSON, SVG, and CSV | Preserve the selected/current meaning and never execute user-controlled content as script |
| UI-21 | P1 | Build and load the static demo at a site root and below a subpath | Assets resolve through relative URLs, the synthetic projected state/history/service data render without a live Boushun backend, and every sidebar view remains usable |
| UI-22 | P0 | Attempt scan, identity, schedule, notification, or database mutations in the static demo | Mutating controls remain unavailable and non-GET API requests are rejected locally, while search, view/filter changes, pan/zoom, node inspection, layout dragging, and client-side exports remain usable |
| UI-23 | P1 | Static fixture request/body stalls, returns an HTTP error, or contains invalid data; then reload | Enforce the combined 15-second load deadline, clear loading, retain a persistent error and disabled mutations, and recover on a fresh page load without a live API fallback or automatic retry |

### 5.12 Deployment and operational boundaries

| ID | Priority | Condition or action | Expected result |
|---|---:|---|---|
| DEP-01 | P0 | Build and start the standard container, audit its privilege-bearing files, and run an API-requested Standard scan | Remove every setuid/setgid bit from the image; retain no file capability except `/usr/bin/ping cap_net_raw=ep`; run non-root with a read-only root filesystem; keep PID 1 effective/permitted capabilities empty and its bounding set limited to NET_RAW; leave `no_new_privs` unset so `/usr/bin/ping` can acquire that capability; confirm the server-spawned ping receives the isolated responder's echo |
| DEP-02 | P0 | Use the persistent volume and tmpfs | Persist state/OUI under `/data` without requiring root-filesystem writes |
| DEP-03 | P1 | Exercise the health check | Check loopback `/api/health` on the configured port and mark non-2xx/connection failure unhealthy |
| DEP-04 | P0 | Omit or narrow `BOUSHUN_ALLOWED_CIDRS` | Compose rejects omission and runtime rejects scans outside the configured scope |
| DEP-05 | P0 | Mount SNMP/kubeconfig/controller/lease inputs | Read only explicitly mounted files and include no credential in the image or database export |
| DEP-06 | P1 | Send SIGINT/SIGTERM | Stop accepting new work, stop the scheduler, and exit within a bounded interval |
| DEP-07 | P1 | OUI update receives a valid IEEE MA-L CSV, an HTTP/empty/HTML response, an invalid header, or too few valid records; the loader encounters a missing, unreadable, or invalid file | Require the IEEE header and at least 1,000 valid MA-L records before an atomic 0600 replacement; preserve the existing file on every failure; report connected, missing, unreadable, and invalid loader states distinctly without exposing file content |
| DEP-08 | P0 | Generate and publish `dist/demo/` | Build from synthetic projected API responses only; emit static assets/fixtures with no live collector or server dependency, preserve subpath hosting, and never require relaxing loopback/Host/Origin protections in the production server |
| DEP-09 | P1 | Run the smoke against the published project URL | Require a successful document and synthetic fixture, visible topology, disabled scan controls, and a JSON download matching the loaded snapshot; fail within bounded deadlines without retry or automatic rollback |
| DEP-11 | P1 | Publish a version tag through the container workflow | Serialize GHCR publication in one ordered queue; reject commits outside `main` or without every required successful CI check; then push one image index containing `linux/amd64` and `linux/arm64`, with semantic-version, immutable commit, provenance, and SBOM metadata |
| DEP-12 | P1 | Lint, render, and YAML-parse the Helm chart with default and representative override values | Produce valid Kubernetes resources whose tag- or digest-selected image, CIDR allowlist, scheduling, persistence, and existing-input mounts follow the supplied values; every exec probe command element is a string; reject attempts to override chart-managed environment variables |
| DEP-13 | P0 | Render the default Helm workload | Preserve loopback-only HTTP and host-network LAN visibility, run exactly one non-root replica with a read-only root filesystem, restricted `/tmp`, runtime-default seccomp, and only `NET_RAW` added after dropping all capabilities; explicitly allow privilege escalation solely so ping can acquire its image file capability, and expose no Service or Ingress |
| DEP-14 | P0 | Render Helm persistence and Kubernetes API access | Mount a writable `/data` PVC and grant its ServiceAccount only cluster-wide `list` access to core Nodes and Services; namespace-qualify cluster-scoped RBAC names; permit disabling chart-managed RBAC or using an existing claim without embedding credentials |

### 5.13 Reset and observation acceptance

Reset starts an empty observation history. Loading local configuration restores only the probe and configured network ranges. Cache entries and saved exports are candidates, hidden from default topology and listed separately on demand. Configured APIs describe declared resources; they do not prove endpoint reachability. Direct responses describe a particular address, method, and time, never continuous online status or physical connectivity.

Keep retrieval time, source observation time, and last direct response time distinct. Unknown source time stays unknown. Re-reading an unchanged file or cache must not make its contents newly confirmed. Identity confidence and link confidence remain independent of response confirmation.

The result view represents the last completed check for each scope and method, with its time. Rechecking the same scope replaces its response set. A timeout means unconfirmed; a failed or cancelled operation retains the previous successful result with a visible failure/cancellation notice. An unrelated source refresh does not renew response times. Results from other scopes and methods retain their own provenance.

| ID | Priority | Action and oracle | Boundary |
|---|---|---|---|
| RST-01 | P0 | Start live mode with a new store. No collector/API/probe is invoked and state/history/topologies are empty | API |
| RST-02 | P0 | Reset populated state with the exact confirmation. Observations, history, overrides, layout, interface policies, schedules, and notifications are empty; a complete recovery backup exists. External source files are unchanged | Store/API |
| RST-03 | P0 | Reopen the same reset store, including demo mode. No implicit collection or demo reseeding occurs; state remains empty. A genuinely new demo store may be seeded once | API |
| RST-04 | P0 | An active job blocks reset; a job request waiting on a state read cannot start/save with pre-reset settings after reset succeeds. A failed backup/write preserves prior state | API fault injection; DB-10/DB-12 |
| RST-05 | P0 | Click Reset in the browser, inspect the prompt for deletion scope and retained backup, enter RESET, and verify empty graph/history/details without reloading. Release a pre-reset delayed response; it must not restore old UI state | Browser |
| LOC-01 | P0 | Load local configuration with cached neighbors and configured APIs available. Only interface/route reads occur; no neighbor/lease/controller/API read, DNS lookup, or probe. Snapshot contains only local facts and permitted scan ranges | Collector/API |
| LOC-02 | P1 | Use the empty-state action. Show the probe and configured networks only, enable eligible scan actions, and say configuration loaded with device confirmation not performed | Browser |
| OBS-01 | P0 | Refresh identical cache entries repeatedly, including each retained NUD state. Retain candidates and raw state; no online/recent claim or response time. Default topology and confirmed count exclude them | Inventory/API/browser |
| OBS-02 | P0 | Read an unchanged controller file at different times. Retrieval time changes; source time and stable evidence identity do not. Missing/invalid/future source times do not become direct response times; state=UP does not confirm reachability | Collector |
| OBS-03 | P0 | Fetch registered Kubernetes resources, including Ready/Unknown. Preserve API-reported state separately. API success never sets a direct response time; API failure does not mark devices offline | Inventory/API |
| OBS-04 | P0 | Receive an ICMP response after reset, with no matching neighbor. Create an address-scoped confirmed result with the actual response time and evidence. A cached second address sharing its MAC receives no confirmation | Collector/inventory |
| OBS-05 | P0 | Repeat the same completed ICMP check and receive no response. Previous response disappears from that check's current response set, remains in history, and is not labeled offline. A Passive refresh must not resurrect it | Composition/API |
| OBS-06 | P0 | Run a different scope or method and refresh local/Passive sources. Preserve unrelated completed results with original response times. Never attach a new collection time to an older response | Composition |
| OBS-07 | P0 | Inject a probe execution error, source failure, or cancellation. Distinguish error from timeout; do not replace successful confirmation with a partial/failed result. Surface a failure or partial-source notice | Collector/API/browser; COL-09/COL-10/JOB-03 |
| OBS-08 | P0 | Confirm a TCP/UDP endpoint or obtain only an uncertain UDP outcome. Confirmation applies to the responding address/port/method only; uncertain outcomes do not create confirmed devices/services | Inventory/API; TCP/UDP suites |
| OBS-09 | P0 | Read an SNMP FDB/LLDP record. A responding SNMP target may be confirmed, but learned neighbors/links are not promoted to directly responding devices or confirmed physical connections | Inventory/topology; EXT-14 |
| OBS-10 | P0 | Repeatedly retrieve cache/API/file data after a direct response. Presence separates first/last retrieval from first/last direct response and counts direct confirmations without counting repeated retrievals as responses | API |
| OBS-11 | P1 | Inspect Current, history at a selected point, JSON/CSV exports, and device details. Status, response addresses, provenance, and timestamps agree; raw history is unchanged. No evidence from a future snapshot enters a historical view | API/browser |
| OBS-12 | P1 | Inspect the result heading, legend, Sources, and completion messages. Show last check and its time; distinguish source fetch success, registered state, response, and unconfirmed candidates. Never claim continuous online status | Browser |
| REG-01 | P0 | Run existing scope, port/range/pacing/concurrency, cancellation, security, and database failure suites | Existing automated suites |
| REG-02 | P1 | Load live synthetic and static read-only demos. Representative topology, navigation, exports, read-only controls, and privacy checks continue to pass | Existing browser/static suites |
| DEP-10 | P0 | In the disconnected synthetic Docker fixture, populate/reset/recreate the application and load local configuration. Persistent reset remains empty after recreation; local loading does not restore cached devices; a separately authorized isolated check can add a responding target | Container acceptance |

### 5.14 Requirement coverage and claim rules

Requirement IDs are executable traceability markers, not broad topic labels. An automated test may cite an ID only when that test performs the condition or action in the corresponding row and asserts its complete expected result at the stated boundary. A test that checks only that a control is visible does not cover the workflow performed by that control. A test that exercises only one interaction mode does not cover pointer, keyboard, reload, or failure recovery requirements unless it performs and asserts each named mode.

When one test cites multiple IDs, its assertions must remain attributable to every cited ID. Split the test when one failure would not identify which requirement regressed, or when setup for one scenario can mask another. Regression tests may preserve a defect-specific input, but their oracle must state the durable product behavior rather than the former implementation detail.

Automated coverage uses the following markers:

- Node and browser tests put the covered IDs in the `test()` title.
- Executable deployment or post-deployment acceptance scripts use an adjacent `Requirements:` comment. Such a marker means the executable procedure performs and asserts the requirement; documentation alone is not sufficient.
- `REG-*` IDs are aggregate gates and use an `Aggregate requirements:` comment on the CI commands that execute their constituent suites.
- P0 and P1 IDs must have at least one executable marker. P2 IDs should be automated when a deterministic browser oracle is practical and otherwise need a documented manual acceptance procedure.
- A Node test validates that every marked ID exists in this design and that every P0/P1 ID has an executable marker. Semantic equivalence between a scenario and its claimed ID remains a review responsibility.

Coverage is intentionally distributed by boundary:

- Collector and evidence behavior: Linux/network/controller collector component tests, plus observation contract tests.
- Current projection, scoped confirmation, identity operations, and topology: current-state/inventory/topology/store tests and observation contract tests.
- Reset, restart, generation boundaries, presence, exports, and mutation failure atomicity: store and loopback server integration tests.
- Local UI workflows: browser acceptance must perform the mutation, scan, export, filtering, reload, and error-recovery actions rather than infer them from enabled controls.
- Static-demo UI workflows: browser acceptance verifies rendering, local-only interactions, fail-closed fixture handling, and the absence of live API mutation.
- Docker persistence and real collector behavior: disconnected container acceptance. Unit mocks and a demo browser do not prove this boundary.

## 6. Cross-Cutting Invariants

Every scenario should also verify these invariants where applicable:

1. Every inventory entity, link endpoint, and evidence reference points to an existing ID.
2. Projection, override, comparison, and rendering never mutate raw snapshots.
3. With a fixed clock and input, normalized results are deterministic except for UUIDs and generated timestamps.
4. Source states for not configured, not run, connected, degraded, and unavailable remain distinct.
5. Negative evidence remains distinct from collector failure.
6. TCP timeout means filtered-or-unreachable; UDP timeout means open-or-filtered; neither is confirmed closed.
7. Partial snapshots from cancelled/failed jobs are not published as Current, and a completed job's result snapshot ID references a saved snapshot.
8. A successful mutation has matching persisted state, audit, and API response; a failed mutation adds none of them.
9. User-controlled text is never interpreted as HTML and is mitigated as spreadsheet formula input in CSV.
10. Credential sources are input-only and never enter the public data model.
11. Publishing the static demo never relaxes the production server's loopback, Host, or Origin boundaries; the published artifact remains synthetic and read-only.

## 7. Non-Functional and Fault-Injection Coverage

### Performance and resources

- At `/24` with the maximum port count for each protocol, attempt totals and progress match the limits without blocking the event loop for an excessive interval.
- `/api/state` and exports remain practical with 50 snapshots, 500 audit entries, 200 notifications, and all topology views.
- TCP concurrency and UDP concurrency/pacing do not leak sockets, timers, or listeners.
- Search, filtering, drag, and zoom remain usable with a large inventory/topology.

### Fault injection

- Filesystem: failures at read, temporary write, rename, chmod, and backup cleanup.
- External sources: timeout, partial response, malformed JSON/packet, permission denial, and DNS failure.
- Network: refused, unreachable, timeout, late response, and abort/response races.
- Process: shutdown during a scan and request contention during database mutation.
- Browser: delayed API responses, polling failure, reload, download failure, repeated clicks, and missing or malformed static-demo fixtures.

After each injected failure, verify that the process remains responsive, `state.json` is parseable, prior snapshots remain, active flags are released, sockets/timers/sessions terminate, and no secret is exposed. Static-demo fixture failures must fail closed without falling through to a live Boushun API.

## 8. Execution Order and Release Gates

### Test baseline and change control

Prepare the specification, executable tests, fixtures, and necessary changes to existing tests before production implementation. Freeze that baseline when implementation begins. Thereafter obtain explicit user approval before changing any test, expectation, fixture, helper, runner configuration, skip, or specification. Do not remove assertions or change expected results merely to make implementation pass. Report a baseline defect with its reason and coverage impact and continue independent implementation while approval is pending.

Before implementation, record the frozen test files and expected failures of the new cases. Run the existing baseline to distinguish pre-existing failures from required behavioral changes. After implementation, run relevant component/API tests, the source/unit/integration check, and browser acceptance without changing the frozen tests. Container acceptance is required for the Docker-specific persistence claim; report it as unverified if the isolated container environment is unavailable.

Any P0 failure blocks completion. Do not accept an unexplained timeout merely because a retry passes. Report commands actually executed, results, fixture provenance, any approved test changes, and boundaries not exercised. Do not reset or scan the user's live database/network as part of these tests.

### 8.1 Pre-merge CI and local acceptance

The [CI workflow](../.github/workflows/ci.yml) runs three job groups; the Node.js group expands into the supported-version matrix:

1. `npm run check` on the latest releases of the supported Node.js 22, 24, and 26 lines for syntax, requirement-traceability, unit, component, store, and loopback API tests. The traceability test checks that every executable marker names a defined requirement and that every P0/P1 requirement has an executable marker; reviewers still verify that each marked scenario performs the complete action and oracle. The suite also includes a fixed-clock static-demo build test that captures projected synthetic API responses, verifies representative TCP/UDP, snapshot-history, and MAC-timeline data, checks shared-asset/runtime selection and export files, and asserts the read-only fixture contract. Runtime unit tests cover live JSON requests, layout persistence, static mutation rejection, shared fixture loading with independent response objects, request/body deadlines, invalid fixtures, and export targets.
2. Browser acceptance first runs `npm run verify:screenshots` against the committed README images, before any regeneration can overwrite them. It then runs `npm run test:e2e` in Chromium against the fixed-clock synthetic server and generated static site. Static cases cover root and `/boushun/` hosting, primary navigation, render-time capability restrictions, fixture failures and reload recovery, JSON/CSV downloads, and no live `/api/*` requests or console/page errors during normal use. The shared smoke contract is exercised locally, including unavailable-fixture and mismatched-export cases, without contacting Pages. After acceptance, CI uploads the Pages preview image, runs `npm run screenshots`, and validates the regenerated images with `npm run verify:screenshots`. PNG checks cover structure, expected width, minimum height, and absence of textual metadata; exact bytes are not compared across operating systems because browser rendering and fonts vary by runner.
3. `npm run test:helm` lints, renders, and YAML-parses the chart with default and representative override values, then checks its loopback/host-network boundary, single-replica strategy, typed exec probes, security context, persistent storage, minimal Kubernetes inventory RBAC, optional existing claim, and input-volume rendering. `npm run test:container` then builds the production image and validates the production Compose host-network configuration. Before collection, it audits the running image root filesystem and requires zero setuid/setgid files plus exactly one file capability, `/usr/bin/ping cap_net_raw=ep`; this makes a base-image update fail until its privilege-bearing files are reviewed. Runtime checks place the application and one fixture in an internal synthetic network namespace with a separate isolated responder: explicit local configuration loading must discover the fixture interface, an HTTP-requested Standard scan must make the server's PID 1 spawn ping and receive the responder's ICMP echo, and a TCP scan must find the fixture service. PID 1 must have `NoNewPrivs=0`, empty effective/permitted capability sets, and a bounding set containing only NET_RAW, matching the short-term file-capability requirement. The application retains its non-root user, read-only root filesystem, health check, persistent volume, and restricted temporary filesystem. Writes to the root filesystem and execution from `/tmp` must actually fail. Recreating the application container must preserve exported state and layout. After reset, another recreation must preserve the empty state; loading local configuration adds only the probe and configured ranges. The internal bridge has no external route, and fixture/responder processes retain no added capability. The script ignores local overrides and `.env`, refuses an existing `boushun-ci` project or data volume, and removes its synthetic containers, network, and volume on completion or test failure.

Run local checks from the repository root after `npm ci`, using a supported Node.js version. Install the matching browser with `npx playwright install chromium`; on supported Linux CI runners, `npx playwright install --with-deps chromium` also installs browser system dependencies. See the official [Playwright browser installation reference](https://playwright.dev/docs/browsers#install-browsers). Container acceptance additionally requires Docker Engine and the Compose plugin on Linux. It is not part of the browser test command.

On `SIGINT` or `SIGTERM`, container acceptance stops the active CLI process group, waits for it to close, then cleans up the resources it claimed and exits unsuccessfully. Repeated signals do not interrupt cleanup. A project refused during preflight is never removed. Cleanup failures are reported; `SIGKILL`, Docker daemon loss, or host shutdown may leave resources behind. Inspect their ownership before rerunning instead of blindly deleting an existing project.

CodeQL default setup runs independently of these jobs. The default branch also has an active code-scanning ruleset requiring CodeQL results, with `errors` and `high_or_higher` alert thresholds; its intended configuration is tracked in [the ruleset file](../.github/code-scanning-ruleset.json). The file alone does not activate GitHub enforcement. Existing functional checks and the no-bypass policy remain required.

Real host-LAN behavior, UDP, multicast, SNMP, and external Kubernetes/controller acceptance is intentionally excluded from public CI. Run those checks only in an explicitly authorized isolated Linux environment and record the scope and result for the release. The synthetic container checks do not prove compatibility with those external integrations.

Progression requires all P0 tests to pass. A P1 failure must be explicitly accepted with cause, impact, and workaround. Any unexplained timeout, partial failure, data discrepancy, resource leak, or credential-marker appearance blocks progression. A timeout that passes on retry is not accepted until its cause is understood.

### 8.2 Post-deployment smoke

The [Pages workflow](../.github/workflows/pages.yml) builds, deploys, and then runs a separate read-only `Published demo smoke` job. It is a post-publication check, not a pull-request merge gate. The [shared smoke helper](../test/helpers/static-demo-smoke.js) is used by both local static E2E cases and [the public-site test](../test/smoke/pages.spec.js), so local tests verify the assertion logic without claiming that Pages itself is available.

After dependencies and Chromium are installed, `npm run test:smoke` targets only `https://emstoo.github.io/boushun/`. It requires internet access and an already published demo, starts no server, and never invokes LAN collection. Success requires the document and fixture to load, the synthetic identity and read-only marker to match, topology to be visible, the loading-error banner to be hidden, scan controls to be disabled, and a successful JSON download with the expected filename and snapshot ID matching the loaded fixture.

[playwright.smoke.config.js](../playwright.smoke.config.js) sets a 60-second test timeout, 90-second global timeout, 20-second navigation/action timeouts, and zero retries; assertions retain the shared 5-second timeout. The workflow job has a 5-minute limit including dependency and browser setup. A failure marks the workflow failed but does not undo a completed deployment. Inspect the cause before rerunning; follow [the publication recovery procedure](operations.md#published-demo-check-and-recovery).

This is a short served-site check, not exhaustive UI acceptance, continuous uptime monitoring, validation of every CDN edge, or proof that the latest commit is served everywhere. Broader static UI behavior is covered before merge. A publication is not considered validated until its deploy and smoke jobs both succeed; local acceptance alone cannot establish that result.

### 8.3 Diagnostic artifacts

The browser and smoke configurations retain Playwright traces and screenshots on test failure. The workflows upload these synthetic artifacts for seven days:

| Artifact | When uploaded | Source |
|---|---|---|
| `static-demo-pages-screenshot` | After successful browser acceptance | `test-results/static-demo-pages.png` |
| `browser-failure-diagnostics` | When the browser acceptance test step fails | `test-results/` |
| `pages-smoke-failure-diagnostics` | When the public smoke test step fails | `test-results/smoke/` |

Setup failures, cancellation, and forced termination may produce no Playwright artifact; inspect the job logs in those cases. Failures in committed-image validation or screenshot generation are reported by their own steps, not the browser-test failure artifact condition. Never substitute live-network screenshots or data for these synthetic diagnostics.

## 9. Completion Criteria

- Every P0/P1 case maps to at least one automated test or explicit acceptance procedure.
- Every active-scan entry point verifies pre-send validation and observes actual destination/count.
- Recovery paths are covered for cancellation, mutual exclusion, import/reset failure, and atomic-write failure.
- Current state, history detail, and arbitrary comparison use the same as-of semantics.
- UDP uncertainty, Physical unplaced devices, ClusterIP collapse, and identity conflicts retain their meaning in both UI and API.
- Credential markers never appear in APIs, exports, evidence, warnings, errors, logs, or UI.
- The static demo is reproducibly generated from synthetic projected data, remains read-only without a live backend, and can be hosted from a subpath without weakening production server boundaries.
- Committed and regenerated screenshots pass their separate checks; each publication records its deployment and public smoke outcome, including any diagnostic or recovery action.
- Test results record the execution environment, fixture provenance, authorized network scope, and remaining known limitations.
