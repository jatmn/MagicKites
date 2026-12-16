# Bunny API keys for MagicKites

Give the manager one scoped `BUNNY_API_KEY` for Magic Containers. Keep
**Grant all permissions and resources** (`GlobalAllow`) off. Never use the
account API key. The manager uses a separate database token for its database.
Manual DNS and CDN setup needs no zone keys in MagicKites.

## Create the manager key

1. Open **Account → Scoped API keys → Create API Key** in Bunny. Name the key
   for this installation and set an expiry.
2. Under **Permissions**, add Magic Containers. Select **Create**, **Read**,
   **Delete** and **Statistics**. Choose **All** for Magic Containers resources.
   Leave other products off. Optionally limit allowed IPs to known manager egress addresses.
3. Create the key, copy it once into the manager's secret settings and verify
   it in **Settings → Bunny API key permissions**. Never put a Bunny API key in
   a runner, a pipeline or source control.

MagicKites must list every app before provisioning. Bunny supports resource
IDs or `*`, without name patterns. A list of selected runner IDs cannot cover
new apps. Use a dedicated CI account where possible. **Read** can expose
environment values and **Delete** can remove any app in the account. The
manager checks runner ownership in software. The key itself cannot enforce
a runner name prefix.

The [Bunny dashboard guide](https://bunny.net/docs/account/scoped-api-keys)
describes an empty **Selected** list as allowing all resources. In the
[November 2026 pilot](provider-capabilities.md#bunny-magic-containers),
omitting resources or leaving them empty caused `GET /mc/apps` to return 403. Choose **All** explicitly or use `*` as shown here.

```json
{
  "Permissions": [
    "MagicContainers.Create",
    "MagicContainers.Read",
    "MagicContainers.Delete",
    "MagicContainers.Statistics"
  ],
  "Resources": { "MagicContainers": ["*"] },
  "GlobalAllow": false
}
```

## Calls and permissions

These paths are relative to `https://api.bunny.net`. They cover the
[Bunny client](../packages/providers/bunny.ts), including read-only registry
queries that use POST.

| Permission                                | Calls                                                                                                                                                | Purpose                                                |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `MagicContainers.Create`                  | `POST /mc/apps`                                                                                                                                      | Provision a runner                                     |
| `MagicContainers.Read`                    | `GET /mc/apps`, `GET /mc/apps/{id}`                                                                                                                  | Inventory, ownership, image digest and deletion checks |
| `MagicContainers.Read`                    | `GET /mc/apps/{id}/overview`, `GET /mc/apps/{id}/logs`                                                                                               | Fleet health and on-demand logs                        |
| `MagicContainers.Read`                    | `GET /mc/limits`, `GET /mc/regions`, `GET /mc/registries`                                                                                            | Pool setup discovery                                   |
| `MagicContainers.Read`                    | `POST /mc/registries/public-images/search`, `POST /mc/registries/images`, `POST /mc/registries/tags/paged`, `POST /mc/registries/config-suggestions` | Find images and tags and resolve an image digest       |
| `MagicContainers.Delete`                  | `DELETE /mc/apps/{id}`                                                                                                                               | Retire a managed runner                                |
| `MagicContainers.Statistics`              | `GET /mc/apps/{id}/statistics/charts`, `GET /mc/apps/{id}/summary`                                                                                   | CPU, RAM, ephemeral disk, egress and monthly costs     |
| No access expected                        | `GET /dnszone`, `GET /pullzone`                                                                                                                      | Check that the manager key cannot list zones           |
| `DnsZone.Read` on the selected DNS zone   | `GET /dnszone/{zoneId}`                                                                                                                              | Optional DNS key check                                 |
| `PullZone.Read` on the selected pull zone | `GET /pullzone/{id}`                                                                                                                                 | Optional pull zone key check                           |
| No access expected                        | `GET /mc/apps` with either optional key                                                                                                              | Check isolation from Magic Containers                  |

The pilot saw 401 for discovery of limits, regions and registries with a
Magic Containers-only key. Use the Admin-supplied setup values if discovery
is unavailable. Keep unrelated products off. Charts need both `fromDate`
and `granularity` to avoid a 400 response.

**Update is not needed.** Scaling and release changes create and retire apps.
Leave `MagicContainers.Update` off because it also allows restart, undeploy
and volume deletion. Read covers logs, so leave `MagicContainers.Logs` off.
Leave billing, account, Stream, Scripting, database management and other
products off. No feature currently needs Edge Storage. A future
[storage zone reader](https://bunny.net/docs/api-reference/core/storage-zone/list-storage-zones)
would use `StorageZone.Read` for one zone and need `StorageZone.Update` only
for settings changes.

## Optional custom-domain keys

For a separate DNS or pull zone helper, repeat the dashboard steps for each
key with **Selected** set to exactly one zone. Keep each key distinct from
the other keys. MagicKites only checks read access. It never changes a
record, hostname or certificate. Leave both pairs unset for manual setup.

```dotenv
BUNNY_DNS_API_KEY=<scoped-dns-key>
BUNNY_DNS_ZONE_ID=<dns-zone-id>
BUNNY_PULLZONE_API_KEY=<scoped-pull-zone-key>
BUNNY_PULLZONE_ID=<pull-zone-id>
```

- For [DNS reads](https://bunny.net/docs/api-reference/core/dns-zone/get-dns-zone)
  grant `DnsZone.Read`. Only a helper that
  [manages the CNAME](https://bunny.net/docs/api-reference/core/dns-zone/add-dns-record)
  needs `DnsZone.Update`.
- For [pull zone and certificate status](https://bunny.net/docs/api-reference/core/pull-zone/get-pull-zone)
  grant `PullZone.Read`. Only a helper managing
  [hostnames](https://bunny.net/docs/api-reference/core/pull-zone/add-custom-hostname),
  [certificates](https://bunny.net/docs/api-reference/core/pull-zone/load-free-certificate)
  or Force SSL needs `PullZone.Update`.

These examples illustrate a helper with write access. Omit Update for
read-only checks. Bunny also accepts Update for the corresponding reads.
Use the dashboard for zone selection. The example resource map names
below have not been verified against a live pilot key.

```json
{
  "Permissions": ["DnsZone.Read", "DnsZone.Update"],
  "Resources": { "DnsZones": ["<dns-zone-id>"] },
  "GlobalAllow": false
}
```

```json
{
  "Permissions": ["PullZone.Read", "PullZone.Update"],
  "Resources": { "PullZones": ["<pull-zone-id>"] },
  "GlobalAllow": false
}
```

## Verify and rotate

The manager checks at startup and on **Re-check permissions**. To verify
manually, use GET with the key in the `AccessKey` header. Keep tracing off,
discard response bodies and display only the status. Use your own resources
for the checks.

| Key       | Expect 200                                                       | Expect 403                                  |
| --------- | ---------------------------------------------------------------- | ------------------------------------------- |
| Manager   | `/mc/apps`, `/mc/apps/{id}` for a runner, its charts and summary | `/pullzone`, `/dnszone`                     |
| DNS       | `/dnszone/{zoneId}` for its zone                                 | `/dnszone/{otherZoneId}`, `/mc/apps`        |
| Pull zone | `/pullzone/{id}` for its zone                                    | `/pullzone` (account-wide list), `/mc/apps` |

The other DNS zone and the pull key's list check are manual. Per-app checks
are skipped without an available app. A 200 where access should be denied
raises **Bunny key is broader than MagicKites needs** in the automated checks.
This can indicate a global key. Passing these reads cannot prove all other
access is denied or confirm Create, Delete or Update grants. Review the key
settings in Bunny too.

For an unexpected 403 (`scopedApiKey.forbidden`), check the permission,
resource selection and allowed IPs. For app inventory check Read and **All**.
A 401 can mean an invalid, expired or unsupported key or endpoint. Treat
unavailable results as inconclusive. See
[Bunny's authentication guide](https://bunny.net/docs/api-reference/scoped-api-keys).

Permissions are fixed when the key is created. [Rotate the manager key](managed-deployment.md#rotating-a-bunny-scoped-api-key)
or repeat the same replacement process for the affected optional key and
its single zone. Verify the new results before revoking the old key.
