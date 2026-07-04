# Figures

This document collects the disclosure's diagrams with expanded captions. All diagrams are illustrative of the mechanism in `DEFENSIVE-PUBLICATION.md`; empirically-tuned constants are withheld.

## Figure 1 — The choreography timeline

```mermaid
sequenceDiagram
    participant Op as Deploy driver
    participant Reg as Registry
    participant DS as Prepull DaemonSet
    participant Edge as Edge route
    participant Dep as Deployment (Recreate)
    Note over Op,Dep: SITE UP — OLD pod serves traffic
    Op->>Reg: build image :TAG
    Op->>DS: apply DaemonSet(image=:TAG)
    DS-->>Op: numberReady == desiredNumberScheduled (barrier)
    Note over Op,Edge: === maintenance window OPENS ===
    Op->>Edge: engage maintenance (TTL derived from rollout timeout)
    Op->>Dep: pin to volume holder; set image :TAG (warm swap)
    Dep-->>Op: ternary supervise
    Op->>Edge: release maintenance; un-pin
    Note over Op,Dep: SITE UP — NEW pod serves traffic
```

**Caption.** The build and the ~1 GB cold pull execute *before* the window opens, while the old pod still serves production traffic. The maintenance window brackets only the pod swap. Contrast with the naive ordering, in which engaging maintenance first would pull the entire multi-tens-of-minutes cold pull into the user-facing outage.

## Figure 2 — DaemonSet readiness as an image-present barrier

```mermaid
flowchart LR
    subgraph pool[Candidate node pool  nodeSelector matches workload]
      A[node-a] --> Ar((pod Ready\n= image present))
      B[node-b] --> Br((pod Ready\n= image present))
      C[node-c] --> Cr((pod Ready\n= image present))
    end
    Ar --> S{numberReady == desired\n(and desired > 0)?}
    Br --> S
    Cr --> S
    S -- no --> W[poll — OFF the critical path,\nsite still serving]
    W --> S
    S -- yes --> G[[BARRIER SATISFIED\ngate: allow maintenance engage]]
```

**Caption.** Because a pod cannot reach `Ready` without its image pulled, and the readiness probe is trivially true, `numberReady` counts exactly the warm nodes. Equality with `desiredNumberScheduled` is a precise per-node image-present barrier read straight off first-class DaemonSet status — no registry query, no on-node execution, no CRD.

## Figure 3 — The ternary rollout supervisor

```mermaid
stateDiagram-v2
    [*] --> Watching
    Watching --> COMPLETE: updated==available==desired\nand observed>=generation
    Watching --> REAL_FAILURE: reason in {ImagePullBackOff,\nInvalidImageName, CreateContainerConfigError,\nCrashLoopBackOff}
    Watching --> TIMEOUT_NO_FAILURE: deadline elapsed AND no failure reason
    Watching --> Watching: Pending / ContainerCreating / Pulling = PROGRESS
    REAL_FAILURE --> Rollback: under volume pin -> no multi-attach
    TIMEOUT_NO_FAILURE --> Hold: DO NOT roll back (healthy, still pulling)
    COMPLETE --> [*]
```

**Caption.** Three-valued, not two-valued. Silence during a long cold pull yields `TIMEOUT_NO_FAILURE`, never `REAL_FAILURE`; the orchestrator does not revert a healthy still-pulling pod. This is what lets a missed prepull degrade gracefully rather than trigger the classic false-rollback (which, on an RWO volume, would additionally deadlock).

## Figure 4 — TTL derivation as a consistency invariant

```mermaid
flowchart TD
    RT[rollout_timeout_sec] --> SUM
    BM[build/prepull margin\nWITHHELD] --> SUM
    SM[safety margin\nWITHHELD] --> SUM
    SUM[min_ttl = rollout_timeout + margins] --> CEIL[maint_ttl = ceil(min_ttl/60)]
    CEIL --> A{maint_ttl*60 >= rollout_timeout + margins?}
    A -- no --> F[[fail-closed: refuse to open window;\nreport required minimum]]
    A -- yes --> O[[open window with derived TTL;\nwatchdog cannot fire mid-rollout]]
```

**Caption.** The maintenance-lock TTL is derived from the rollout timeout, not chosen independently, then asserted before the window opens. This makes "the watchdog can never expose a half-rolled pod" a checkable invariant; raising the rollout timeout raises the TTL automatically, so the two cannot drift.

## Figure 5 — Outage collapse (measured in the reference run)

```mermaid
gantt
    dateFormat  X
    axisFormat  %S
    title Outage window: prepull-before-maintenance vs naive
    section A — invention (site up during pull)
    build + cold pull (SITE UP)     :done, a1, 0, 2400
    maintenance window (pod swap)   :crit, a2, 2400, 30
    section B — naive (pull inside window)
    maintenance window (build+pull+swap) :crit, b1, 0, 2430
```

**Caption.** From the offline reference: scenario A's user-facing outage is ~30 s (pod swap only) because the ~40-minute pull ran while the site was up; scenario B's is ~2430 s because the same pull fell inside the window — an ~81× collapse from ordering alone. This reproduces the production observation of a ~13-minute outage collapsing to pod-swap time.
