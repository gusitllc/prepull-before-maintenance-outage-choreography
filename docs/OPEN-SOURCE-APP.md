# Open-Source Reference App and Deployment Sketch

This document maps the disclosed mechanism onto the shape of a small open-source application and an AKS-style deployment, so a reader can reproduce the choreography on real infrastructure. Nothing here is proprietary; all identifiers are illustrative.

## The reference app

The reference in `src/` is intentionally *not* a web service — it is the **deploy control loop itself**, which is the invention. It ships as a dependency-free Node.js (ESM) library plus a runnable example:

- `core.js` exposes the four primitives (`deriveMaintenanceTtlMin`, `imagePresentBarrier`, `ternaryRolloutSupervisor`, `deployWithMaintenanceChoreography`) with all side effects injected via a `deps` object (`{ cluster, clock, edge, logger }`).
- `cluster-stub.js` provides an offline `deps` implementation. In a real deployment you replace it with a thin adapter over `kubectl`/client-go and your edge router.

To turn this into a production tool, implement the `deps.cluster` interface against your cluster:

| `deps.cluster` method | Real implementation |
|---|---|
| `buildImage(ref)` | `az acr build` / `docker buildx` / registry build API |
| `applyPrepullDaemonSet({dsName, imageRef, nodeSelector})` | render + `kubectl apply` the barrier DaemonSet |
| `getDaemonSetReadiness(ns, dsName)` | `kubectl get ds -o jsonpath='{.status.numberReady}/{.status.desiredNumberScheduled}'` |
| `pinToVolumeHolder(ns, dep, sel)` | find holder node of the running pod; `kubectl cordon` the others |
| `setImage(ns, dep, ref)` | `kubectl set image deployment/... =ref` |
| `getDeploymentStatus(ns, dep)` | `kubectl get deploy -o jsonpath` for generation/updated/available |
| `getNewPodWaitingReasons(ns, sel)` | `kubectl get pods -o jsonpath` over `containerStatuses[*].state.waiting.reason` |
| `rollback(ns, dep)` | `kubectl rollout undo` |
| `uncordonPinned(ns)` | `kubectl uncordon` the nodes cordoned above |

`deps.edge` is your maintenance toggle (repoint an ingress/tunnel ConfigMap and write a lock object carrying `expires-at`). `deps.clock` is `Date.now` wrapped; the stub uses virtual time only for determinism.

## The barrier DaemonSet (the crux)

The only unusual Kubernetes object is the barrier DaemonSet. Its shape, illustratively:

```yaml
apiVersion: apps/v1
kind: DaemonSet
metadata: { name: app-image-prepull, namespace: demo }
spec:
  selector: { matchLabels: { app: app-image-prepull } }
  updateStrategy: { type: RollingUpdate, rollingUpdate: { maxUnavailable: 100% } }
  template:
    metadata: { labels: { app: app-image-prepull } }
    spec:
      nodeSelector: { workload: gateway }        # match the workload's nodes
      tolerations: [ ... same as the workload ... ]
      imagePullSecrets: [ { name: registry-secret } ]
      terminationGracePeriodSeconds: 1
      containers:
      - name: prepull
        image: registry.example/app:TARGET_TAG   # IS the workload image
        imagePullPolicy: IfNotPresent
        command: ["/bin/sh","-c","echo prepulled; sleep 86400"]
        readinessProbe: { exec: { command: ["/bin/sh","-c","true"] }, periodSeconds: 5 }
        resources: { requests: { cpu: 10m, memory: 16Mi }, limits: { cpu: 50m, memory: 64Mi } }
```

`maxUnavailable: 100%` surges the prepull pods fast on a tag change; the trivially-true readiness probe makes `numberReady` a clean image-present count; the tiny resources and the resident `sleep` make it a cheap between-deploy cache pin.

## AKS-style deployment sketch

1. **Namespace + node pool.** A `gateway` node pool labeled `workload=gateway`; the workload Deployment (`strategy: Recreate`) mounts an RWO PVC and is fronted by a single ingress/tunnel route.
2. **Driver placement.** Run the control loop from CI or an operator pod with `kubectl`/API access. It needs RBAC to `get/apply` DaemonSets, `get/patch` the Deployment, `get` pods/nodes, `cordon/uncordon` nodes, and edit the edge ConfigMap + lock object.
3. **Watchdog.** A `CronJob` (illustratively every ~5 min) reads the lock's `expires-at` and clears maintenance if expired — the backstop that makes the site un-stickable. Its cadence and the derived TTL together satisfy the §3.5 invariant.
4. **Run.** `node example.js` reproduces the three scenarios offline; against a real cluster, the same `core.js` drives an actual deploy once the `deps` adapters are supplied.

## Licensing

The reference is dual-licensed **AGPL-3.0-or-later** (network-copyleft) plus a **commercial license** from Gus IT LLC for organizations that cannot adopt AGPL terms. Contact gus@gusit.de.
