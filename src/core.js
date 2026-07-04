// core.js — Outage-Window Minimization Choreography (clean-room reference).
//
// Defensive-publication reference implementation. Dependency-free ESM. Demonstrates
// the unified control loop from DEFENSIVE-PUBLICATION.md:
//   1. deriveMaintenanceTtlMin / assertTtlInvariant — the TTL consistency invariant.
//   2. imagePresentBarrier    — DaemonSet numberReady==desired as a per-node barrier.
//   3. ternaryRolloutSupervisor — COMPLETE / REAL_FAILURE / TIMEOUT_NO_FAILURE.
//   4. deployWithMaintenanceChoreography — build -> prepull(barrier) -> engage
//      maintenance -> set image -> supervise -> release, so the outage brackets
//      only the pod swap, never the ~1GB cold pull.
//
// All external effects (cluster, clock, edge) are injected via a single `deps`
// object so the mechanism runs offline against cluster-stub.js. No real
// Kubernetes, registry, or credentials are used. Empirically-tuned production
// constants are supplied by the caller and withheld from this disclosure.

// Waiting-state reasons that are REAL failures (justify a rollback). Pending /
// ContainerCreating / Pulling are progress, NOT failure — their absence here is
// the whole point (it prevents the false-rollback bug).
export const REAL_FAILURE_SIGNALS = Object.freeze([
  'ImagePullBackOff',
  'InvalidImageName',
  'CreateContainerConfigError',
  'CrashLoopBackOff',
]);

// Three-valued rollout outcome. The middle state (timeout with NO failure) is
// what prevents rolling back a healthy, still-pulling pod.
export const ROLLOUT = Object.freeze({
  COMPLETE: 0,
  REAL_FAILURE: 1,
  TIMEOUT_NO_FAILURE: 2,
});

// ── 1. TTL consistency invariant ────────────────────────────────────────────
// The maintenance-lock TTL is DERIVED from the rollout timeout (plus fixed
// margins) and rounded up to whole minutes, so a background watchdog that clears
// an expired lock can never fire during a legitimate rollout. Bumping the
// rollout timeout raises the TTL automatically — they cannot drift.
export function deriveMaintenanceTtlMin({ rolloutTimeoutSec, buildMarginSec, safetyMarginSec }) {
  if (!(rolloutTimeoutSec > 0)) throw new Error('rolloutTimeoutSec must be > 0');
  const minTtlSec = rolloutTimeoutSec + (buildMarginSec || 0) + (safetyMarginSec || 0);
  return Math.ceil(minTtlSec / 60);
}

// Fail-closed guard: assert the chosen TTL actually outlasts the rollout window.
export function assertTtlInvariant({ maintTtlMin, rolloutTimeoutSec, buildMarginSec, safetyMarginSec }) {
  const requiredMin = deriveMaintenanceTtlMin({ rolloutTimeoutSec, buildMarginSec, safetyMarginSec });
  return { ok: maintTtlMin >= requiredMin, requiredMin, maintTtlMin };
}

// ── 2. Image-present barrier (DaemonSet numberReady == desired) ─────────────────
// Apply a DaemonSet whose image IS the target workload image with a trivially
// true readiness probe; a pod cannot be Ready without the image pulled, so
// numberReady counts exactly the warm nodes. numberReady==desired is a precise
// per-node "image present everywhere the workload could land" barrier, evaluated
// while production traffic still flows. A miss returns ok:false (non-fatal).
export async function imagePresentBarrier({ deps, namespace, dsName, imageRef, nodeSelector, timeoutSec, pollSec }) {
  const { cluster, clock } = deps;
  await cluster.applyPrepullDaemonSet({ namespace, dsName, imageRef, nodeSelector });
  const deadline = clock.now() + timeoutSec;
  for (;;) {
    const { desired, ready } = await cluster.getDaemonSetReadiness(namespace, dsName);
    if (desired > 0 && ready === desired) {
      return { ok: true, desired, ready, at: clock.now() };
    }
    if (clock.now() >= deadline) {
      // Barrier missed — NON-FATAL: the caller proceeds and the ternary
      // supervisor tolerates a subsequent cold pull. Graceful degradation.
      return { ok: false, reason: 'PREPULL_TIMEOUT', desired, ready, at: clock.now() };
    }
    await clock.sleep(pollSec);
  }
}

// ── 3. Ternary rollout supervisor ────────────────────────────────────────
// Poll until COMPLETE, a REAL failure signal appears, or the deadline elapses
// with no failure signal. Silence during a long cold pull returns
// TIMEOUT_NO_FAILURE (never REAL_FAILURE), so the caller does not roll back a
// healthy still-pulling pod (which, on an RWO volume, would also deadlock).
export async function ternaryRolloutSupervisor({ deps, namespace, deployment, selector, timeoutSec, pollSec }) {
  const { cluster, clock } = deps;
  const deadline = clock.now() + timeoutSec;
  for (;;) {
    const d = await cluster.getDeploymentStatus(namespace, deployment);
    const rolled =
      d.desired > 0 &&
      d.observedGeneration >= d.generation &&
      d.updated === d.desired &&
      d.available === d.desired;
    if (rolled) return { code: ROLLOUT.COMPLETE, at: clock.now(), status: d };

    const reasons = await cluster.getNewPodWaitingReasons(namespace, selector);
    const failure = reasons.find((r) => REAL_FAILURE_SIGNALS.includes(r));
    if (failure) return { code: ROLLOUT.REAL_FAILURE, at: clock.now(), reason: failure, reasons };

    if (clock.now() >= deadline) return { code: ROLLOUT.TIMEOUT_NO_FAILURE, at: clock.now(), status: d };
    await clock.sleep(pollSec);
  }
}

// ── 4. The unified choreography ──────────────────────────────────────────
// Ordering is the invention: build + the slow cold pull (the barrier) run BEFORE
// the edge flips to maintenance, so the user-facing window brackets only the pod
// swap. A prepull miss degrades into the ternary supervisor rather than
// aborting. The maintenance TTL is derived, and asserted, before the window
// opens. Cleanup is guaranteed on every exit path.
export async function deployWithMaintenanceChoreography(opts) {
  const {
    deps, namespace, deployment, dsName, selector, nodeSelector, imageRef,
    rolloutTimeoutSec, prepullTimeoutSec, buildMarginSec, safetyMarginSec,
    pollSec, autoRollback = true, doPrepull = true,
  } = opts;
  const { cluster, clock, edge, logger = () => {} } = deps;
  const timeline = [];
  const mark = (event, extra = {}) => {
    const e = { t: clock.now(), event, ...extra };
    timeline.push(e); logger(e); return e;
  };

  // Derive + assert the TTL from the rollout window BEFORE anything opens.
  const maintTtlMin = deriveMaintenanceTtlMin({ rolloutTimeoutSec, buildMarginSec, safetyMarginSec });
  const inv = assertTtlInvariant({ maintTtlMin, rolloutTimeoutSec, buildMarginSec, safetyMarginSec });
  if (!inv.ok) throw new Error(`TTL invariant violated: need >= ${inv.requiredMin}m, got ${maintTtlMin}m`);
  mark('ttl-derived', { maintTtlMin });

  // [build] Site is UP.
  mark('build-start');
  await cluster.buildImage(imageRef);
  mark('build-done');

  // [prepull] Warm every candidate node via the barrier — OFF the critical path,
  // site still UP. A miss is non-fatal.
  let barrier = { ok: true, skipped: true };
  if (doPrepull) {
    mark('prepull-start');
    barrier = await imagePresentBarrier({
      deps, namespace, dsName, imageRef, nodeSelector,
      timeoutSec: prepullTimeoutSec, pollSec,
    });
    mark('prepull-end', { ok: barrier.ok, ready: barrier.ready, desired: barrier.desired });
  }

  // [pin] Single-writer volume: constrain scheduling to the volume holder.
  await cluster.pinToVolumeHolder(namespace, deployment, nodeSelector);

  // [maintenance] ONLY NOW flip the edge — everything slow already happened.
  await edge.engageMaintenance({ ttlMin: maintTtlMin, at: clock.now() });
  const maintOnAt = clock.now();
  mark('maintenance-on', { ttlMin: maintTtlMin });

  let outcome;
  try {
    await cluster.setImage(namespace, deployment, imageRef);
    mark('image-set');

    const sup = await ternaryRolloutSupervisor({
      deps, namespace, deployment, selector,
      timeoutSec: rolloutTimeoutSec, pollSec,
    });
    mark('rollout-result', { code: sup.code, reason: sup.reason });

    if (sup.code === ROLLOUT.COMPLETE) {
      outcome = { ok: true, state: 'rollout-ok', barrier };
    } else if (sup.code === ROLLOUT.REAL_FAILURE) {
      if (autoRollback) {
        await cluster.rollback(namespace, deployment); // still pinned — no multi-attach
        mark('rolled-back', { reason: sup.reason });
        outcome = { ok: false, state: 'rolled-back', reason: sup.reason };
      } else {
        outcome = { ok: false, state: 'failed-no-rollback', reason: sup.reason };
      }
    } else {
      // TIMEOUT_NO_FAILURE — explicitly do NOT roll back (healthy, still pulling).
      outcome = { ok: false, state: 'timeout-no-failure', barrier };
    }
  } finally {
    // Robust-by-construction cleanup on ANY exit; the watchdog is the backstop.
    await cluster.uncordonPinned(namespace);
    await edge.releaseMaintenance({ at: clock.now() });
    mark('maintenance-off');
  }

  const maintOffAt = clock.now();
  return { ...outcome, maintTtlMin, outageWindowSec: maintOffAt - maintOnAt, timeline };
}
