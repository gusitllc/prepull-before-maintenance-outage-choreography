1# Prior Art

This note situates the disclosure against real, citable prior art and isolates the honest novelty nub. Nothing here concedes that any single reference anticipates the *unified control loop*; the point is the opposite — each reference covers one component, and the coordination contract is what is new.

## Image pre-pull / cache warming

- **kube-fledged** (open-source Kubernetes operator). Maintains a set of images pre-pulled onto nodes via an `ImagesInCache` CRD and a management controller. Purpose: keep a cache warm so pods start fast. It is a *standalone warmer* — it has no notion of an edge maintenance window, does not gate anything on cache completeness for a specific deploy, and does not couple to rollout supervision or a lock TTL.
- **OpenKruise `ImagePullJob` and `NodeImage`** (open-source). Declaratively pre-pull images across selected nodes and report per-node status. Again a *warmer*: it reports when images are present but does not use that as a barrier gating a maintenance flip, nor integrate with rollback/timeout logic.
- **Ad-hoc DaemonSet / initContainer "puller" recipes.** Widely circulated: a DaemonSet that runs the target image to seed the node cache. The present disclosure builds on this idea but adds the three things such recipes lack — the readiness-as-barrier *gate*, the *graceful-degradation* fall-through, and the *TTL invariant*.

## Lazy image loading (orthogonal)

- **stargz-snapshotter / eStargz** and **SOCI (Seekable OCI)**. Reduce time-to-first-byte by lazily loading image content. These attack the *pull latency term* itself and are complementary; they do not address *ordering* relative to a maintenance window, *supervision*, or *lock lifetime*, and they require snapshotter/runtime changes not always available on constrained on-prem clusters.

## Progressive delivery / deploy strategies

- **Kubernetes Deployment strategies** (`RollingUpdate`, `Recreate`) and **progressive-delivery controllers** (Argo Rollouts, Flagger). These provide surge, canary, and blue-green traffic shaping. They presuppose either the ability to run old and new pods concurrently or a second stack plus a traffic splitter. The target workload here forbids both — a single-writer RWO volume rules out concurrent pods, and a single edge route rules out blue-green — which is exactly why a *minimized maintenance window* is the applicable technique rather than a rolling strategy.

## Rollout observation / rollback

- **`kubectl rollout status`** with a timeout, and CI wrappers around it. The default behavior treats a timeout as failure, which on a slow cold pull produces false rollbacks. The disclosed ternary supervisor's contribution is precisely to *not* conflate silence with failure, and to enumerate the *real* failure reasons that authorize reversion.

## Maintenance pages / edge routing

- Repointing an ingress/tunnel to a static maintenance backend is standard operational practice. Standard practice engages maintenance *around the whole deploy*; the disclosure's contribution is to engage it *only after* build and pull, gated by the image-present barrier, and to bound its lifetime by a TTL derived from the rollout timeout.

## Delta table

| Reference / practice | Warms cache | Gates maintenance on cache | Pull outside window | Ternary (no false rollback) | TTL derived as invariant | Cache pin reuse |
|---|---|---|---|---|---|---|
| kube-fledged | ✔ | �’ | ✗ | ✗ | ✗ | partial |
| OpenKruise ImagePullJob/NodeImage | ✔ | ✗ | ✗ | ✗ | ✗ | ✗ |
| DaemonSet puller recipe | ✔ | ✗ | ✗ | ✗ | ✗ | partial |
| stargz / SOCI | (lazy) | ✗ | ✗ | ✗ | ✗ | ✗ |
| Argo Rollouts / Flagger | N/A | ✗ | N/A | partial | ✗ | ✗ |
| kubectl rollout status | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| **This disclosure** | ✔ | **✔** | **✔** | **✔** | **✔** | **✔** |

## The novelty nub (honest statement)

Pre-pull is old. Maintenance pages are old. Rollout supervision is old. TTL locks are old. What is not in the prior art is the **single control loop** in which: (1) a DaemonSet whose image *is* the target image makes `numberReady==desired` a per-node image-present **barrier that gates engaging maintenance**; (2) a barrier miss **falls through into** the same three-valued supervisor that tolerates a cold pull without a false rollback; and (3) the maintenance-lock TTL is **derived from and asserted against** the rollout timeout as a consistency invariant — all composed with volume-holder pinning for a single-route, single-writer, large-image workload. That coordination contract, not any one component, is the disclosed invention.
