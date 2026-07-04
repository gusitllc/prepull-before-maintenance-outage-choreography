# Outage-Window Minimization Choreography: Prepull-Before-Maintenance with DaemonSet Readiness as an Image-Present Barrier

### A unified deploy control loop in which a DaemonSet image-present barrier gates the maintenance flip, and the maintenance-lock TTL is arithmetically derived from the rollout timeout as a consistency invariant

| Field | Value |
|---|---|
| Document type | Technical Defensive Publication (public prior art) |
| Title | Outage-Window Minimization Choreography: Prepull-Before-Maintenance with DaemonSet Readiness as an Image-Present Barrier |
| Author | Gustavo Assuncao, PhD |
| Publisher | Gus IT LLC (Florida, USA) |
| Publication date | 2026-07-03 |
| Version | 1.0 |
| Classification | Public |
| License | AGPL-3.0-or-later + commercial (dual-licensed) |
| Deposit channel | Public Git repository + defensive-publication archive |
| Field | Deploy / Continuous Delivery (deploy-cd) |

## Abstract

This document discloses, as enabling public prior art, a unified control loop that minimizes the user-facing outage of a Recreate-class Kubernetes rollout when the workload image is large (on the order of one gigabyte) and the cluster's nodes cold-pull that image slowly (tens of minutes on constrained on-premises hardware). The core insight is choreographic: the two operations that dominate a naive maintenance-window outage — building the image and pulling it onto the node that will run the new pod — are moved *outside* the user-facing window and executed while production traffic still flows. The warm-up is performed by a purpose-built DaemonSet whose container image is *identical to the target workload image* and whose readiness probe is trivially true; because the Kubernetes kubelet cannot bring a pod to `Ready` without first having pulled that pod's image, the DaemonSet's `numberReady == desiredNumberScheduled` condition becomes an exact, per-node "the image is present on every node the workload could land on" barrier. That barrier — not a timer, not a guess — gates the moment the edge router is flipped to the maintenance page. A prepull that does not complete in time is not fatal: it degrades gracefully into a three-valued rollout supervisor that distinguishes a *real* failure signal from a pod that is merely still pulling, eliminating the false-rollback failure mode. Finally, the maintenance-lock TTL honored by a background watchdog is *derived arithmetically* from the rollout timeout plus fixed margins, making "the watchdog can never expose a half-rolled pod" a checkable consistency invariant rather than a hope. In production this choreography collapsed a measured ~13-minute outage to pod-swap time.

---

## 1. Executive Summary

### 1.1 Thesis

A large-image, Recreate-class deployment behind a single edge route has a naive maintenance-window outage roughly equal to `build + cold_pull + pod_start`. On constrained infrastructure the `cold_pull` term dominates — a ~1 GB image measured 7 minutes on one node and 33–65 minutes on others — and it sits squarely on the user-facing critical path. The thesis of this disclosure is that the outage can be reduced to `pod_start` alone, **without** adopting a full rolling-update / blue-green topology (which the workload's single-writer volume forbids), by *re-ordering* the deploy so that everything slow completes while the site is still up, and by using a **DaemonSet whose readiness is an image-present barrier** to make that re-ordering safe rather than merely optimistic.

The novelty is not warming a cache — standalone image pre-pull tools exist. The novelty is the **unified control loop** in which (a) the barrier's completion *gates the engagement of maintenance*, (b) a prepull miss *degrades into* the same supervisor that handles cold pulls, and (c) the maintenance lifetime is *derived from* the rollout deadline as an invariant. The three concerns — warm-up, supervision, and lock lifetime — are normally independent knobs; here they are one loop with a single consistency contract.

### 1.2 Contributions

1. **Prepull-before-maintenance ordering.** Build and cold-pull are executed *before* the edge is flipped, so the user-facing window brackets only the pod swap. Engaging maintenance earlier would drag the entire multi-tens-of-minutes pull into the outage — the exact regression this design exists to prevent.
2. **DaemonSet readiness as an image-present barrier.** A DaemonSet whose image *is* the target image, running a no-op sleep command with a trivially-true readiness probe, turns `numberReady == desiredNumberScheduled` into a precise per-node "image cached" signal that *gates* maintenance engagement.
3. **Barrier-as-cache-pin.** The same DaemonSet is left resident after the rollout, so its running pods keep the image referenced and protect it from the node's image garbage collector between deploys.
4. **Graceful degradation into a ternary supervisor.** A prepull that times out is non-fatal; the subsequent rollout is watched by a three-valued supervisor (`COMPLETE` / `REAL_FAILURE` / `TIMEOUT_NO_FAILURE`) that never rolls back a still-pulling pod.
5. **TTL-as-invariant.** The maintenance-lock TTL is derived from the rollout timeout plus fixed margins and asserted before the window opens, so the background watchdog that auto-clears a stuck lock can provably never clear it *during* a legitimate rollout.
6. **Volume-holder pinning composed into the same loop.** For a single-writer (RWO) volume, the choreography pins scheduling to the volume-holder node for the window and reverses the pin on exit, so neither the forward rollout nor a rollback can multi-attach.

### 1.3 What is disclosed vs. withheld

Everything needed to *build and operate* the mechanism is disclosed, including the exact Kubernetes object shapes and the control-flow logic. The **empirically-tuned numeric constants** — the production default rollout timeout, prepull timeout, poll cadences, and the specific margin terms — are the product of internal measurement and tuning and are marked **[WITHHELD — trade secret]**; illustrative values are supplied throughout so the disclosure is fully enabling. The *measured outcomes* (the ~7 min / 33–65 min cold-pull observations and the ~13-minute-to-pod-swap collapse) are disclosed as evidence of enablement.

---

## 2. Problem and the Inadequacy of Prior Art

### 2.1 The problem

Consider a stateful gateway workload deployed as a single Kubernetes `Deployment` with `strategy: Recreate`, mounting a `ReadWriteOnce` (RWO) persistent volume, and fronted by a single edge route (an ingress tunnel) that points at the workload's `Service`. Three structural facts create a painful outage:

- **Large image, slow pull.** The image is ~1 GB. On constrained on-premises nodes a cold pull measured 7 minutes on a warm-ish node and 33–65 minutes on cold nodes. This is intrinsic to the environment, not a misconfiguration.
- **Recreate, not RollingUpdate.** The RWO volume can be mounted by exactly one pod at a time. A rolling update that briefly runs old and new pods together would multi-attach and wedge. The workload is therefore forced into `Recreate`: the old pod terminates before the new one starts.
- **Single edge route.** There is one public route; there is no second stack to shift traffic to. A blue-green flip is not available without building an entire parallel data plane.

Under these constraints the classic mitigation is a *maintenance page*: repoint the edge route to a static "we'll be right back" service, do the deploy, repoint back. The trouble is *when* you flip. If maintenance is engaged first (the obvious ordering), the outage becomes `build + cold_pull + pod_start` — dominated by the tens-of-minutes pull. A measured instance of exactly this was ~13 minutes of user-facing downtime, most of it a cold pull.

### 2.2 Why the obvious fixes do not apply

- **RollingUpdate / surge**: forbidden by the RWO single-writer volume.
- **Blue-green / canary**: requires a second data plane and a traffic splitter the single-route topology does not have.
- **Smaller images / lazy-loading snapshotters** (e.g., stargz/eStargz, SOCI): valuable but orthogonal and infrastructure-invasive; they reduce the pull term but do not address *ordering*, *supervision*, or *lock lifetime*, and they were not deployable in the target environment.
- **Naive pre-pull scripts**: one can `docker pull` on a node ahead of time, but a bare pre-pull is (a) not a *barrier* that gates the deploy, (b) not integrated with rollback supervision, and (c) not coupled to the maintenance-lock lifetime. It optimizes one term and leaves the coordination — the actually hard part — unsolved.

### 2.3 Prior-art tools and their gap

Standalone image-warming controllers exist and are genuinely useful: `kube-fledged` maintains an image cache via a CRD and a management controller; OpenKruise's `ImagePullJob` / `NodeImage` pre-pulls images across nodes; various `initContainer`/DaemonSet "puller" recipes circulate. All of these are **standalone warmers**: their job begins and ends at "the image is on the nodes." None of them:

- makes warm-up completion the **gate for engaging a maintenance window** on an edge route;
- **degrades a warm-up miss into the rollout supervisor** so the same code path tolerates a cold pull under maintenance without a false rollback;
- **derives the maintenance-lock TTL from the rollout timeout** as a consistency invariant policed by a watchdog.

The delta this document claims is precisely the *unification*: warm-up, supervision, and lock lifetime as one control loop with one consistency contract, engineered specifically to shrink a maintenance window on a single-route, single-writer workload. Section 6 tabulates the delta.

---

## 3. The Mechanism in Detail

### 3.1 Overview of the control loop

The choreography is a strict sequence with a single guarded window. Steps 1–3 run **while the site is up**; the maintenance window opens only at step 4 and closes at step 7.

```mermaid
sequenceDiagram
    participant Op as Deploy driver
    participant Reg as Registry
    participant DS as Prepull DaemonSet
    participant Edge as Edge route
    participant Dep as Deployment (Recreate)
    Note over Op,Dep: SITE UP — traffic served by the OLD pod
    Op->>Reg: 1. build image :TAG
    Op->>DS: 2. apply DaemonSet(image=:TAG), await numberReady==desired
    DS-->>Op: image-present barrier satisfied on every node
    Note over Op,Edge: --- window opens ---
    Op->>Edge: 3/4. engage maintenance (TTL derived from rollout timeout)
    Op->>Dep: 5. pin to volume holder; set image :TAG
    Dep-->>Op: 6. ternary supervise: COMPLETE / REAL_FAILURE / TIMEOUT
    Op->>Edge: 7. release maintenance; un-pin
    Note over Op,Dep: SITE UP — traffic served by the NEW pod
```

The user-facing outage is the interval `[engage, release]`. Because build and pull already happened, that interval contains only the Recreate pod swap starting from a *warm* cache — i.e., `pod_start`, on the order of tens of seconds — instead of `build + cold_pull + pod_start`.

### 3.2 The DaemonSet image-present barrier

This is the load-bearing idea. We create a DaemonSet with three deliberate properties:

1. **Its container image is the target workload image at the new tag.** Pulling *this* DaemonSet's pod onto a node is, by construction, pulling the workload image onto that node's local content store.
2. **Its command is a no-op that stays alive** (`sh -c 'echo prepulled; sleep <long>'`). The pod does no work; it exists only to hold the image and to *be Ready*.
3. **Its readiness probe is trivially true** (`exec: sh -c true`, tiny period). Readiness is therefore a pure function of "did the pod reach Running," which in turn is a pure function of "was the image pulled."

Given those three properties, Kubernetes' own DaemonSet status field `numberReady` counts *exactly* the nodes on which the image is present, and `desiredNumberScheduled` counts the nodes the DaemonSet targets (constrained by the same `nodeSelector` and tolerations as the workload, so it lands on exactly the nodes the workload could schedule onto). The predicate

```
numberReady == desiredNumberScheduled  (and desired > 0)
```

is therefore a **precise, cluster-native, per-node image-present barrier**. No custom metric, no registry query, no SSH-to-node, no CRD — the barrier is read straight off first-class Kubernetes status. The deploy driver blocks on this predicate before doing anything user-visible.

```mermaid
flowchart LR
    subgraph nodes[Gateway node pool]
      A[node-a\nimage cached?] --> Ar((Ready))
      B[node-b\nimage cached?] --> Br((Ready))
      C[node-c\nimage cached?] --> Cr((Ready))
    end
    Ar --> S{numberReady == desired?}
    Br --> S
    Cr --> S
    S -- no --> W[poll again / off critical path]
    W --> S
    S -- yes --> G[BARRIER SATISFIED\ngate: engage maintenance]
```

A subtle but important consequence: the barrier is evaluated **off the critical path**. The DaemonSet pulls the image *while the old pod still serves traffic*. The barrier merely tells us *when* it is safe to open the window; it does not itself cost outage time.

### 3.3 Barrier persistence as a garbage-collection cache pin

After the rollout the DaemonSet is deliberately **left resident**. Its pods keep running the workload image, which keeps the image *referenced* on each node. Kubelet image garbage collection evicts unreferenced images under disk pressure; a resident pod referencing the image protects it from eviction between deploys. The barrier thus does double duty: a *pre-deploy gate* and a *between-deploy cache pin*. The footprint is negligible (tens of millicores, tens of mebibytes) and the operator may delete it to reclaim it. This dual role — the same object is both the readiness barrier and the persistent pin — is part of the disclosed mechanism.

### 3.4 The ternary rollout supervisor and graceful degradation

A prepull can miss its deadline (a node was especially cold, the barrier timed out). The design treats this as **non-fatal**: the driver proceeds to set the image anyway, and the pod cold-pulls *under maintenance*. That would be a disaster with a naive rollout watcher, because the classic `rollout status --timeout=<short>` interprets *silence* as *failure* and rolls back — on every long cold pull. Worse, on an RWO volume the rollback pod itself cannot attach (the failed pod may still hold the volume), so the "recovery" deadlocks.

The supervisor therefore returns **three** values, not two:

```mermaid
stateDiagram-v2
    [*] --> Watching
    Watching --> COMPLETE: updated==available==desired\nand observed>=generation
    Watching --> REAL_FAILURE: waiting-reason in\n{ImagePullBackOff, InvalidImageName,\nCreateContainerConfigError, CrashLoopBackOff}
    Watching --> TIMEOUT_NO_FAILURE: deadline elapsed\nAND no failure reason
    Watching --> Watching: Pending / ContainerCreating / Pulling\n(= progress, keep waiting)
    COMPLETE --> [*]: release window
    REAL_FAILURE --> Rollback: pinned -> no multi-attach
    TIMEOUT_NO_FAILURE --> [*]: DO NOT roll back\n(pod healthy, still pulling)
```

The crucial design decision is *what is and is not a failure*. `Pending`, `ContainerCreating`, and `Pulling` are **progress**, not failure, and are deliberately excluded from the failure set. Only genuine, terminal-ish waiting reasons — `ImagePullBackOff`, `InvalidImageName`, `CreateContainerConfigError`, `CrashLoopBackOff` — trip `REAL_FAILURE` and authorize a rollback. A bare deadline with none of those signals yields `TIMEOUT_NO_FAILURE`, on which the driver explicitly does **not** roll back; the operator inspects or extends. This is how a missed prepull degrades gracefully: the same supervisor that tolerates a warm swap tolerates a cold pull, differing only in duration.

### 3.5 The TTL consistency invariant

Maintenance is enforced by an edge-route repoint plus a **lock object carrying an `expires-at` timestamp**. A background *watchdog* runs on a fixed cadence and, if it finds the lock expired, forcibly clears maintenance — the safety net that guarantees the site cannot get *stuck* behind the maintenance page if the deploy driver dies.

That safety net introduces a hazard: if the lock's TTL is *shorter* than the rollout, the watchdog could clear maintenance **mid-deploy**, exposing a half-rolled (still-pulling) pod to production traffic. The design removes the hazard by making the TTL a **derived quantity**, not an independent knob:

```mermaid
flowchart TD
    RT[rollout_timeout_sec\nillustratively ~70m] --> SUM
    BM["build/prepull margin\n(WITHHELD)"] --> SUM
    SM["safety margin\n(WITHHELD)"] --> SUM
    SUM["min_ttl = rollout_timeout + build_margin + safety_margin"] --> CEIL["maint_ttl = ceil(min_ttl / 60) minutes"]
    CEIL --> ASSERT{"maint_ttl*60 >= rollout_timeout + margins ?"}
    ASSERT -- no --> FAIL[fail-closed: refuse to open window]
    ASSERT -- yes --> OK[open window with derived TTL]
```

Because `maint_ttl` is computed *from* `rollout_timeout` (plus fixed margins) and then *asserted* to outlast it before the window opens, the property "the watchdog can never fire during a legitimate rollout" becomes a checkable invariant. Raising the rollout timeout automatically raises the TTL; the two can never silently drift apart. The build and prepull terms are deliberately *outside* this window (they ran while the site was up), so the window need only cover the rollout wait itself. A caller who overrides the TTL too low is failed closed and told the minimum it must use.

### 3.6 Volume-holder pinning, composed in

Because the workload mounts an RWO volume, the Recreate pod must land on the node currently holding that volume; scheduling it elsewhere multi-attaches and wedges. The choreography composes this in: at window-open it discovers the volume-holder node (the node running the current pod) and **cordons every other candidate node** for the window, so the Recreate pod can only schedule onto the holder. On exit — success, failure, or interrupt — a cleanup trap **un-cordons** exactly the nodes it cordoned. The pin also protects the rollback path in `REAL_FAILURE`: the rollback pod, still under the pin, cannot multi-attach either.

### 3.7 Robust-by-construction cleanup

Every window-opening action has a guaranteed reversal on *any* exit (normal, failure, timeout, signal): release maintenance and un-cordon. The watchdog is the *backstop*; the trap is the *primary* path. Together they make "the site cannot get stuck on maintenance" true under both a crashed driver (watchdog) and an ordinary error (trap).

---

## 4. Data Model

The control loop's durable state is small and is chosen so the TTL invariant is enforced *in the data*, not only in code. An illustrative relational shape (see `src/schema.sql`):

- **`deploy_attempt`** — one row per deploy. Stores `rollout_timeout_sec`, the margin terms, and the derived `maint_ttl_sec`. A table `CHECK` constraint (`maint_ttl_sec >= rollout_timeout_sec + build_margin_sec + safety_margin_sec`) makes the invariant un-violable at the storage layer. Also records `prepull_ok`, `outcome` (one of `started`, `rollout-ok`, `rolled-back`, `failed-no-rollback`, `timeout-no-failure`), and the measured `outage_window_sec`.
- **`maintenance_lock`** — the edge lock the watchdog honors: `engaged_at`, `expires_at` (derived from the attempt's TTL), `released_at`. A partial index over unreleased locks lets the watchdog find an expired-but-active lock cheaply.
- **`prepull_node_state`** — per-node image-present observations captured from the barrier DaemonSet: `(attempt_id, node_name, image_ref, ready, observed_at)`. This is the barrier's audit trail — which nodes were warm before the window opened.

In the reference implementation the same state is held in memory; the SQL is provided to show the invariant is naturally expressible as a durable constraint.

---

## 5. Worked Example

The reference implementation (`src/`) runs entirely offline against a deterministic virtual-time cluster stub. It executes three scenarios; the printed results below are reproduced from an actual run.

**Scenario A — prepull-before-maintenance (the invention).** Three gateway nodes, each with an illustrative ~40-minute cold pull. Build and the barrier run while the site is up; the barrier is satisfied off the critical path. Maintenance is engaged only afterward, the pod swaps from a warm cache, and the window closes.
- Derived maintenance TTL: 110 m (from the illustrative rollout timeout + margins).
- Outcome: `rollout-ok`.
- **User-facing outage: ~30 s** (pod-swap time).

**Scenario B — same cluster, prepull disabled.** Now the ~40-minute pull falls *inside* the maintenance window. The ternary supervisor still tolerates it (no false rollback — silence is not failure), but the user sees the whole pull.
- Outcome: `rollout-ok`.
- **User-facing outage: ~2430 s (~40.5 m).**

**Scenario C — broken image.** A deliberately unpullable tag trips `ImagePullBackOff`. The supervisor returns `REAL_FAILURE`; the orchestrator rolls back under the volume pin (no multi-attach).
- Outcome: `rolled-back`, on a real signal, in pod-swap time.

**Summary:** A's outage is ~30 s vs. B's ~40.5 m — an ~81× collapse purely from *ordering the pull outside the window* and gating on the barrier. This mirrors the production observation of a ~13-minute outage collapsing to pod-swap time. The distinction between B (tolerated slow success) and C (detected real failure) demonstrates that the supervisor's three-valued logic is doing real work: it neither rolls back a healthy slow pull nor ignores a genuine failure.

---

## 6. Prior-Art Delta

| Capability | Standalone image warmers (kube-fledged, OpenKruise ImagePullJob/NodeImage) | Naive maintenance-page deploy | Rolling/blue-green | **This disclosure** |
|---|---|---|---|---|
| Warms image onto nodes ahead of use | Yes | No | N/A | Yes (via DaemonSet whose image *is* the target) |
| Warm-up completion **gates** the maintenance flip | No | No | N/A | **Yes** — `numberReady==desired` is the gate |
| Cold pull kept **outside** the user-facing window | No | No (pull is inside) | N/A | **Yes** — build+prepull precede engage |
| Warm-up miss **degrades into** the rollout supervisor | No | No | N/A | **Yes** — non-fatal, cold-pull-tolerant |
| Three-valued supervisor (no false rollback on slow pull) | No | No (short timeout false-rolls-back) | Partial | **Yes** |
| Maintenance-lock TTL **derived from** rollout timeout as an invariant | No | No (fixed/guessed TTL) | N/A | **Yes** — asserted, fail-closed |
| Warmer object reused as a GC **cache pin** | Partial (cache CRD) | No | No | **Yes** — same DaemonSet persists |
| Works on single-route + RWO single-writer workload | N/A | Yes (but slow) | No (multi-attach) | **Yes** — with volume-holder pinning composed in |

The honest novelty nub: image pre-pull is old, maintenance pages are old, rollout supervision is old. What is new here is the **single control loop** in which the pre-pull is a *barrier that gates maintenance engagement*, a barrier miss *falls through into* the rollout supervisor, and the maintenance lifetime is *derived from* the rollout deadline as a consistency invariant — a coordination contract, engineered for a single-route, single-writer, large-image workload, that none of the standalone components provides.

---

## 7. Claims

*The following claims are stated in patent-style prose to delimit the disclosed subject matter for prior-art purposes. This is a defensive publication; no exclusionary right is asserted.*

**Independent claim 1.** A method for reducing the user-facing outage of a rollout of a containerized workload in a cluster, comprising: (a) building or otherwise making available a workload image at a target reference while a prior version of the workload continues to serve production traffic through an edge route; (b) applying, while said prior version still serves traffic, a pull controller object whose container image is said workload image at said target reference and whose readiness condition is satisfied upon the container reaching a running state, such that a first status field counting ready instances and a second status field counting scheduled instances become equal only when said workload image is present on every node targeted by the pull controller object; (c) blocking engagement of a maintenance state of said edge route until said first and second status fields are equal, thereby using image presence on said nodes as a barrier gating maintenance engagement; (d) after said barrier is satisfied, engaging the maintenance state of the edge route and updating the workload to said target reference; and (e) supervising the update with a supervisor that distinguishes a completed update, a real failure signal, and a deadline elapsing without a failure signal, and that refrains from reverting the update in the last case; whereby the interval during which the edge route is in the maintenance state brackets substantially only a pod swap and not the building or pulling of the image.

**2.** The method of claim 1, wherein the pull controller object is a DaemonSet constrained by a node selector and tolerations matching those of the workload, so that its scheduled instances correspond to the nodes on which the workload could be scheduled.

**3.** The method of claim 1, wherein the readiness condition comprises a probe that succeeds unconditionally, so that readiness of an instance is a function solely of whether the workload image has been pulled onto that instance's node.

**4.** The method of claim 1, wherein the container of the pull controller object executes a no-op command that keeps the container running without performing workload processing.

**5.** The method of claim 1, further comprising retaining the pull controller object resident after the update so that its running instances keep the workload image referenced on each node and thereby protect the image from node-level image garbage collection between updates.

**6.** The method of claim 1, wherein said real failure signal comprises one or more container waiting reasons drawn from a set including image-pull-backoff, invalid-image-name, create-container-config-error, and crash-loop-backoff, and wherein waiting states indicating pull or container-creation progress are excluded from said set.

**7.** The method of claim 1, wherein, upon the barrier not being satisfied within a prepull deadline, the method proceeds to engage maintenance and update the workload notwithstanding, such that a subsequent cold image pull occurs under maintenance and is tolerated by the supervisor without reversion.

**8.** The method of claim 1, further comprising deriving a time-to-live of a maintenance lock arithmetically from a rollout timeout of the supervisor plus one or more margin terms, and asserting, before engaging maintenance, that said time-to-live outlasts said rollout timeout plus said margin terms.

**9.** The method of claim 8, further comprising running a watchdog that clears the maintenance state when the maintenance lock is expired, wherein the derivation of claim 8 guarantees that the watchdog cannot clear the maintenance state during a rollout within the rollout timeout.

**10.** The method of claim 8, wherein a caller-supplied override of the time-to-live that fails said assertion causes the method to refuse to engage maintenance and to report the minimum permissible time-to-live.

**11.** The method of claim 1, wherein the workload mounts a single-writer volume, the method further comprising pinning scheduling of the updated workload to the node currently holding said volume by cordoning other candidate nodes for the duration of the maintenance state, and un-cordoning exactly those nodes upon exit.

**12.** The method of claim 11, wherein, upon the supervisor reporting a real failure signal, the update is reverted while said pinning remains in force, so that the reverting instance schedules onto the volume-holder node without multi-attaching the single-writer volume.

**13.** The method of claim 1, wherein building the image, satisfying the barrier, and engaging maintenance are performed in that order, such that both the build and the image pull occur while the prior version serves production traffic and outside the interval during which the edge route is in the maintenance state.

**14.** The method of claim 1, further comprising a cleanup handler that, on any termination of the method including normal completion, error, timeout, or interrupt signal, releases the maintenance state and reverses any node cordoning performed for the update.

**15.** The method of claim 1, wherein the barrier is evaluated by polling first-class cluster status of the pull controller object without querying an image registry, without executing on the nodes directly, and without a custom resource definition.

**16.** A non-transitory computer-readable medium storing instructions that, when executed, cause a system to perform the method of claim 1.

**17.** A system comprising a deploy driver, an edge router, a cluster orchestrator, and a background watchdog, configured to perform the method of any of claims 1, 8, and 11, wherein the deploy driver gates edge-route maintenance engagement on the image-present barrier of claim 1, derives the maintenance-lock time-to-live per claim 8, and the watchdog enforces maintenance release consistent with said derivation.

---

## Appendix A — Reference Implementation Map

The `src/` directory contains a clean-room, dependency-free, offline-runnable Node.js (ESM) reference:

- `core.js` — the mechanism: `deriveMaintenanceTtlMin` / `assertTtlInvariant` (§3.5), `imagePresentBarrier` (§3.2), `ternaryRolloutSupervisor` (§3.4), and `deployWithMaintenanceChoreography` (the unified loop, §3.1). All effects are injected via a `deps` object; no real cluster, registry, or credentials.
- `cluster-stub.js` — a deterministic virtual-time cluster/registry/edge that models per-node cold-pull latency, DaemonSet readiness, Recreate pod swaps, and a bad-image failure path.
- `example.js` — the three scenarios of §5, with assertions so the file doubles as a smoke test.
- `schema.sql` — the §4 data model with the TTL invariant as a `CHECK` constraint.

## Appendix B — Empirically-Tuned Constants

The following are tuned from internal measurement and are withheld; illustrative values used in the reference are noted for enablement.

| Constant | Role | Status |
|---|---|---|
| Production rollout timeout | Supervisor hard deadline; must outlast worst-case cold pull | [WITHHELD — trade secret] (illustratively ~70 min) |
| Prepull barrier timeout | Max wait for `numberReady==desired` | [WITHHELD — trade secret] (illustratively ~60 min) |
| Build/prepull margin term | TTL derivation input | [WITHHELD — trade secret] |
| Safety margin term | TTL derivation input | [WITHHELD — trade secret] |
| Poll cadences | Barrier + supervisor polling intervals | [WITHHELD — trade secret] (illustratively 5–15 s) |
| Watchdog cadence | Lock-expiry check interval | [WITHHELD — trade secret] (illustratively ~5 min) |

*Measured outcomes disclosed for enablement:* a ~1 GB image cold-pulled in ~7 minutes on one node and 33–65 minutes on cold nodes; the choreography collapsed a measured ~13-minute outage to pod-swap time.

## Appendix C — Notice

This defensive publication is released to establish public, dated prior art over the disclosed mechanism and thereby bar others from patenting it. It is dual-licensed AGPL-3.0-or-later for the reference source and available under a separate commercial license from Gus IT LLC. Publication date: 2026-07-03.
