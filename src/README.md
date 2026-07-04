# Reference Source — Clean-Room, Illustrative

**Clean-room notice.** This directory is an independent, illustrative reimplementation written solely to make the disclosed mechanism enabling and reproducible. It contains **no proprietary source, no real credentials, no registry names, no cluster identifiers, and no secrets**. All external effects (cluster, registry, edge router, clock) are injected as stubs. Empirically-tuned production constants are withheld ([WITHHELD — trade secret]); the values here are illustrative and chosen only to make the demonstration legible.

## Run it

```bash
node example.js
```

Requires only Node.js (ESM; Node 16+). No `npm install`, no network, no Kubernetes, no credentials. The example runs entirely against an in-process virtual-time cluster stub and exits non-zero if any assertion fails, so it doubles as a smoke test.

## Files

| File | Purpose |
|---|---|
| `core.js` | The mechanism, dependency-free. `deriveMaintenanceTtlMin` / `assertTtlInvariant` (TTL consistency invariant), `imagePresentBarrier` (DaemonSet `numberReady==desired` gate), `ternaryRolloutSupervisor` (COMPLETE / REAL_FAILURE / TIMEOUT_NO_FAILURE), and `deployWithMaintenanceChoreography` (the unified loop). All side effects arrive via an injected `deps` object. |
| `cluster-stub.js` | A deterministic, offline `deps` implementation: a virtual-time cluster/registry/edge that models per-node cold-pull latency, DaemonSet readiness, Recreate pod swaps, volume-holder pinning, and a bad-image failure path. Replace this with real `kubectl`/API adapters to drive a live cluster. |
| `example.js` | Three runnable scenarios — prepull-before-maintenance, no-prepull, and broken-image — printing the derived TTL and the user-facing outage window, with assertions. |
| `schema.sql` | Illustrative durable state for the control loop; the TTL invariant is expressed as a table `CHECK` constraint. |

## How the reference maps to the disclosure

- §3.2 image-present barrier → `imagePresentBarrier` + `cluster.getDaemonSetReadiness`.
- §3.4 ternary supervisor → `ternaryRolloutSupervisor` + `REAL_FAILURE_SIGNALS`.
- §3.5 TTL invariant → `deriveMaintenanceTtlMin` + `assertTtlInvariant` (and the `deploy_attempt.ttl_outlasts_rollout` CHECK in `schema.sql`).
- §3.1 unified loop → `deployWithMaintenanceChoreography`.

To run against a real cluster, implement the `deps.cluster` / `deps.edge` interfaces (see `docs/OPEN-SOURCE-APP.md`) over `kubectl`/client-go and your edge router; `core.js` is unchanged.
