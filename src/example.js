// example.js — runnable offline demonstration.  `node example.js`
// Runs three scenarios against the virtual-time stub and asserts the outcomes,
// so this file doubles as a smoke test. No network, no cluster, no credentials.
import { deployWithMaintenanceChoreography, ROLLOUT } from './core.js';
import { FakeCluster, FakeEdge } from './cluster-stub.js';

// Illustrative (NOT production-tuned) constants. Production values withheld
// ([WITHHELD — trade secret]); these only make the demo legible.
const ROLLOUT_TIMEOUT_SEC = 4200; // must outlast a worst-case cold pull
const PREPULL_TIMEOUT_SEC = 3600;
const BUILD_MARGIN_SEC = 600;
const SAFETY_MARGIN_SEC = 1800;
const POLL_SEC = 15;
const COLD_PULL_SEC = 2400; // ~40m cold ~1GB pull on an on-prem node

const IMAGE = 'registry.example/app:v-new';
const BAD_IMAGE = 'registry.example/app:v-broken';

function makeDeps({ badImageRef = null } = {}) {
  const cluster = new FakeCluster({
    nodes: [
      { name: 'node-a', labels: { workload: 'gateway' }, coldPullSec: COLD_PULL_SEC },
      { name: 'node-b', labels: { workload: 'gateway' }, coldPullSec: COLD_PULL_SEC },
      { name: 'node-c', labels: { workload: 'gateway' }, coldPullSec: COLD_PULL_SEC },
    ],
    holderNode: 'node-a',
    podStartSec: 20,
    badImageRef,
  });
  const edge = new FakeEdge(cluster);
  return { cluster, clock: cluster, edge, logger: () => {} };
}

const base = {
  namespace: 'demo', deployment: 'app', dsName: 'app-image-prepull',
  selector: 'app=app,pod-template-hash', nodeSelector: { workload: 'gateway' },
  rolloutTimeoutSec: ROLLOUT_TIMEOUT_SEC, prepullTimeoutSec: PREPULL_TIMEOUT_SEC,
  buildMarginSec: BUILD_MARGIN_SEC, safetyMarginSec: SAFETY_MARGIN_SEC, pollSec: POLL_SEC,
};

const fmt = (s) => `${Math.round(s)}s (~${(s / 60).toFixed(1)}m)`;

async function scenario(name, opts, badImageRef = null) {
  const deps = makeDeps({ badImageRef });
  const res = await deployWithMaintenanceChoreography({ ...base, imageRef: opts.imageRef ?? IMAGE, ...opts, deps });
  console.log(`\n=== ${name} ===`);
  console.log(`  derived maintenance TTL : ${res.maintTtlMin}m`);
  console.log(`  outcome                 : ${res.state} (ok=${res.ok})`);
  console.log(`  USER-FACING OUTAGE      : ${fmt(res.outageWindowSec)}`);
  return res;
}

async function main() {
  // A. Prepull-before-maintenance ON — the invention. Cold pull runs while the
  //    site is UP; the outage brackets only the warm pod swap.
  const a = await scenario('A  prepull-before-maintenance (invention)', { doPrepull: true });

  // B. Prepull DISABLED — same cluster; the pull now falls inside maintenance.
  //    Shows the outage the choreography eliminates. The ternary supervisor
  //    still tolerates the long pull (no false rollback).
  const b = await scenario('B  no prepull (pull inside the window)', { doPrepull: false });

  // C. Real failure — a broken image trips ImagePullBackOff; the supervisor
  //    returns REAL_FAILURE and the orchestrator rolls back (pinned, no
  //    multi-attach). Contrast with B: silence != failure, but a signal is.
  const c = await scenario('C  broken image -> real failure -> rollback',
    { doPrepull: true, imageRef: BAD_IMAGE }, BAD_IMAGE);

  console.log('\n--- summary ---');
  console.log(`  A outage ${fmt(a.outageWindowSec)}  vs  B outage ${fmt(b.outageWindowSec)}`);
  console.log(`  collapse factor: ${(b.outageWindowSec / a.outageWindowSec).toFixed(0)}x smaller with prepull-before-maintenance`);
  console.log(`  C correctly rolled back on a REAL signal (state=${c.state})`);

  // Assertions so the file doubles as a smoke test.
  const assert = (cond, msg) => { if (!cond) { console.error('ASSERT FAIL:', msg); process.exit(1); } };
  assert(a.outageWindowSec < 120, 'A outage should be near pod-swap time');
  assert(b.outageWindowSec > COLD_PULL_SEC, 'B outage should include the cold pull');
  assert(a.state === 'rollout-ok', 'A should complete');
  assert(c.state === 'rolled-back', 'C should roll back on a real signal');
  console.log('\nALL ASSERTIONS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });
