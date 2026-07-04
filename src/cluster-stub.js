// cluster-stub.js — deterministic, offline virtual-time cluster/registry/edge.
// Replace with real kubectl/client-go + edge-router adapters to drive a live
// cluster; core.js is unchanged. No network, no credentials.

export class FakeCluster {
  constructor({ nodes, holderNode, podStartSec = 20, badImageRef = null } = {}) {
    this.t = 0;
    this.pending = [];
    this.nodes = new Map();
    for (const n of nodes) {
      this.nodes.set(n.name, {
        name: n.name,
        labels: n.labels || {},
        coldPullSec: n.coldPullSec ?? 2400,
        cache: new Set(n.cache || []),
        cordoned: false,
      });
    }
    this.holderNode = holderNode || nodes[0].name;
    this.podStartSec = podStartSec;
    this.badImageRef = badImageRef;
    this.built = new Set();
    this.daemonSets = new Map();
    this.deployment = {
      generation: 1, observedGeneration: 1, desired: 1,
      updated: 1, available: 1, imageRef: null, newPodReasons: [],
    };
  }

  now() { return this.t; }

  // Virtual-time sleep: advance the clock and fire any pulls that have completed.
  async sleep(sec) {
    this.t += sec;
    this.pending = this.pending.filter((p) => {
      if (p.at <= this.t) { p.fn(); return false; }
      return true;
    });
  }

  _schedule(at, fn) { this.pending.push({ at, fn }); }

  _matching(nodeSelector) {
    const [k, v] = Object.entries(nodeSelector)[0];
    return [...this.nodes.values()].filter((n) => n.labels[k] === v);
  }

  async buildImage(imageRef) { this.built.add(imageRef); }

  // Apply the barrier DaemonSet: schedule an off-critical-path warm pull on each
  // matching node that lacks the image.
  async applyPrepullDaemonSet({ dsName, imageRef, nodeSelector }) {
    const nodes = this._matching(nodeSelector);
    this.daemonSets.set(dsName, { imageRef, nodes: nodes.map((n) => n.name) });
    for (const n of nodes) {
      if (n.cache.has(imageRef)) continue;
      this._schedule(this.t + n.coldPullSec, () => n.cache.add(imageRef));
    }
  }

  // numberReady == count of matching nodes with the image cached (pod Ready).
  async getDaemonSetReadiness(_ns, dsName) {
    const ds = this.daemonSets.get(dsName);
    if (!ds) return { desired: 0, ready: 0 };
    const ready = ds.nodes.filter((name) => this.nodes.get(name).cache.has(ds.imageRef)).length;
    return { desired: ds.nodes.length, ready };
  }

  async pinToVolumeHolder(_ns, _dep, nodeSelector) {
    for (const n of this._matching(nodeSelector)) {
      if (n.name !== this.holderNode) n.cordoned = true;
    }
    return this.holderNode;
  }

  async uncordonPinned() {
    for (const n of this.nodes.values()) n.cordoned = false;
  }

  // Recreate swap: warm cache -> only pod-start latency; cold -> full pull + start.
  async setImage(_ns, _dep, imageRef) {
    const d = this.deployment;
    d.generation += 1; d.imageRef = imageRef;
    d.updated = 0; d.available = 0; d.newPodReasons = ['ContainerCreating'];

    if (this.badImageRef && imageRef === this.badImageRef) {
      // A deliberately bad image surfaces a REAL failure reason.
      this._schedule(this.t + this.podStartSec, () => {
        d.observedGeneration = d.generation;
        d.newPodReasons = ['ImagePullBackOff'];
      });
      return;
    }

    const holder = this.nodes.get(this.holderNode);
    const warm = holder.cache.has(imageRef);
    const readyAt = this.t + (warm ? this.podStartSec : holder.coldPullSec + this.podStartSec);
    d.newPodReasons = warm ? ['ContainerCreating'] : ['Pulling'];
    this._schedule(readyAt, () => {
      holder.cache.add(imageRef);
      d.observedGeneration = d.generation;
      d.updated = d.desired; d.available = d.desired; d.newPodReasons = [];
    });
  }

  async getDeploymentStatus() { return { ...this.deployment }; }
  async getNewPodWaitingReasons() { return [...this.deployment.newPodReasons]; }

  async rollback(_ns, _dep) {
    const d = this.deployment;
    d.generation += 1; d.observedGeneration = d.generation;
    d.updated = d.desired; d.available = d.desired; d.newPodReasons = [];
  }
}

// Edge maintenance toggle + lock with a derived expiry (what a watchdog honors).
export class FakeEdge {
  constructor(cluster) { this.cluster = cluster; this.state = 'live'; this.lockExpiresAt = null; }
  async engageMaintenance({ ttlMin }) {
    this.state = 'maintenance';
    this.lockExpiresAt = this.cluster.now() + ttlMin * 60;
  }
  async releaseMaintenance() { this.state = 'live'; this.lockExpiresAt = null; }
}
