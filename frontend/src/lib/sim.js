import { xof, aeadEncrypt, aeadDecrypt, counter } from "./ascon";

const MOD = 1n << 128n;
export const mulCycles = (L) => Math.max(1, Math.ceil(Math.log2(L)));
export const CACHE_WINDOW = 8;
export const MAX_SKIP = 256;
// Bounds the ratchet work one packet can trigger. Verification happens before commit, so this
// only limits CPU spent on forged far-future headers; outages longer than this many epochs
// need an out-of-band resync.
export const MAX_EPOCH_SKIP = 64;
// A forced link outage (sensor out of range) drops this many consecutive packets: longer than
// L3's 256-key skip limit and L2's window, but well inside L4's 64-epoch lookahead.
export const OUTAGE_PKTS = 300;
// With random link outages on, each packet has this chance of starting a 300-packet outage
// (on average one outage every 400 packets).
export const OUTAGE_RATE = 1 / 400;
const HISTORY = 3000;
const te = new TextEncoder();
const td = new TextDecoder();

export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const b2n = (b) => { let x = 0n; for (let i = b.length - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[i]); return x; };
const n2b = (x) => { const b = new Uint8Array(16); for (let i = 0; i < 16; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const H = (label, data, n = 16) => {
  const l = te.encode(label);
  const m = new Uint8Array(l.length + data.length);
  m.set(l); m.set(data, l.length);
  return xof(m, n);
};
const w32 = (a, o, v) => { for (let k = 0; k < 4; k++) a[o + k] = (v >>> (8 * k)) & 255; };
const r32 = (a, o) => (a[o] | (a[o + 1] << 8) | (a[o + 2] << 16) | (a[o + 3] << 24)) >>> 0;

// Sequential continuous engine: s_{i+1} = (s_i + XOF(s_i)) mod 2^128, old state erased
const chainInit = (seed) => b2n(H("RL/chain/seed", seed));
const chainStep = (s) => (s + b2n(H("RL/chain/step", n2b(s)))) % MOD;
const chainKN = (s) => { const o = H("RL/chain/pkt", n2b(s), 32); return { key: o.slice(0, 16), nonce: o.slice(16) }; };
const chainHdr = (i) => { const h = new Uint8Array(4); w32(h, 0, i); return h; };

// Proposed epoch engine: one-way epoch ratchet, s_j = base + j*delta mod 2^128 (seekable)
const epochInit = (seed) => H("RL/epoch/seed", seed);
const ratchet = (E) => H("RL/epoch/ratchet", E);
const epochParams = (E) => ({ base: b2n(H("RL/epoch/base", E)), delta: b2n(H("RL/epoch/delta", E)) | 1n });
const seekState = (p, j) => (p.base + BigInt(j) * p.delta) % MOD;
const seekKey = (s) => H("RL/epoch/key", n2b(s));
const seekNonce = (e, j) => { const n = new Uint8Array(16); w32(n, 0, e); w32(n, 4, j); n[15] = 0x5e; return n; };
const seekHdr = (e, j) => { const h = new Uint8Array(8); w32(h, 0, e); w32(h, 4, j); return h; };

const tryDec = (kn, part) => { const p = aeadDecrypt(kn.key, kn.nonce, part.hdr, part.ct); return p ? td.decode(p) : null; };

class ReuseTracker {
  constructor() { this.m = new Map(); this.count = 0; }
  add(kn, i) {
    const k = hex(kn.key) + hex(kn.nonce);
    const p = this.m.get(k);
    if (p !== undefined && p !== i) this.count++;
    else this.m.set(k, i);
    if (this.m.size > 20000) this.m.delete(this.m.keys().next().value);
  }
}

class Sender {
  constructor(seed, L) {
    this.s = chainInit(seed);
    this.E = epochInit(seed); this.p = epochParams(this.E);
    this.e = 0; this.j = 0; this.es = this.p.base; this.L = L; this.i = 0;
    this.reuse = new ReuseTracker();
  }
  emit(reading) {
    const pt = te.encode(reading);
    const i = this.i;
    const kn = chainKN(this.s);
    const ch = chainHdr(i);
    const chain = { hdr: ch, ct: aeadEncrypt(kn.key, kn.nonce, ch, pt), nonce: hex(kn.nonce) };
    this.reuse.add(kn, `c${i}`);
    this.s = chainStep(this.s);
    if (this.j === this.L) {
      this.E = ratchet(this.E); this.p = epochParams(this.E);
      this.e++; this.j = 0; this.es = this.p.base;
    }
    const sk = { key: seekKey(this.es), nonce: seekNonce(this.e, this.j) };
    const sh = seekHdr(this.e, this.j);
    const seek = { hdr: sh, ct: aeadEncrypt(sk.key, sk.nonce, sh, pt), nonce: hex(sk.nonce) };
    this.reuse.add(sk, `s${i}`);
    const pkt = { i, e: this.e, j: this.j, reading, chain, seek };
    this.es = (this.es + this.p.delta) % MOD;
    this.j++; this.i++;
    return pkt;
  }
}

class NoRecovery {
  constructor(seed) { this.s = chainInit(seed); }
  process(pkt) {
    const kn = chainKN(this.s);
    const pt = tryDec(kn, pkt.chain);
    // Advance only on a verified packet: duplicates, replays and forgeries leave the state alone.
    // A genuine loss still desyncs this lane for good, since it never looks ahead.
    if (pt) { this.s = chainStep(this.s); return { status: "decrypted", pt, kn, lat: 0, stall: 0, sync: "SYNCED" }; }
    return { status: "failed", lat: 0, stall: 0, sync: "DESYNCED" };
  }
  memory() { return 1; }
  leak() {
    return { idx: [], note: "Only the current chain state is held. The step is one-way, so no past packet can be decrypted." };
  }
}

class CacheLane {
  constructor(seed, W) { this.s = chainInit(seed); this.pos = 0; this.W = W; this.cache = new Map(); }
  remember(idx, s, used) {
    const prev = this.cache.get(idx);
    this.cache.delete(idx);
    this.cache.set(idx, { s, used: used || (prev ? prev.used : false) });
    while (this.cache.size > this.W) this.cache.delete(this.cache.keys().next().value);
  }
  process(pkt) {
    const r0 = counter.rounds;
    const kn = chainKN(this.s);
    const pt = tryDec(kn, pkt.chain);
    if (pt) {
      this.remember(this.pos, this.s, true);
      this.s = chainStep(this.s); this.pos++;
      return { status: "decrypted", pt, kn, lat: 0, stall: 0, sync: "SYNCED" };
    }
    for (const [idx, c] of this.cache) {
      if (idx >= this.pos) continue;
      const k2 = chainKN(c.s);
      const p2 = tryDec(k2, pkt.chain);
      if (!p2) continue;
      const extra = counter.rounds - r0;
      if (c.used) return { status: "rejected", lat: 0, stall: extra, sync: "SYNCED", note: "replay: cached state already used" };
      c.used = true;
      return { status: "recovered", pt: p2, kn: k2, lat: extra, stall: extra, sync: "SYNCED", note: "late packet decrypted from cache" };
    }
    // Look ahead in temporaries and touch the cache only once a tag verifies, so a forged packet
    // cannot push the past states that late packets still need out of the window.
    const pending = [[this.pos, this.s]];
    let s = this.s;
    for (let k = 1; k <= this.W; k++) {
      s = chainStep(s);
      const rk = counter.rounds;
      const k2 = chainKN(s);
      const p2 = tryDec(k2, pkt.chain);
      if (p2) {
        for (const [idx, ps] of pending) this.remember(idx, ps, false);
        this.remember(this.pos + k, s, true);
        this.s = chainStep(s); this.pos += k + 1;
        const extra = rk - r0;
        return { status: "recovered", pt: p2, kn: k2, lat: extra, stall: extra, sync: "RESYNCING", note: `trial-decrypted ${k} step(s) ahead` };
      }
      pending.push([this.pos + k, s]);
    }
    return { status: "failed", lat: 0, stall: counter.rounds - r0, sync: "DESYNCED", note: "no match in cache or lookahead window" };
  }
  memory() { return this.cache.size + 1; }
  leak(history) {
    const idx = [];
    for (const [i, c] of this.cache) {
      const p = history.get(i);
      if (p && tryDec(chainKN(c.s), p.chain)) idx.push(i);
    }
    return { idx, note: `Up to ${this.W} cached past states stay in memory, so recent past packets are exposed.` };
  }
}

class SkipLane {
  constructor(seed, max) { this.s = chainInit(seed); this.n = 0; this.max = max; this.skipped = new Map(); }
  process(pkt) {
    const i = r32(pkt.chain.hdr, 0);
    if (i < this.n) {
      const kn = this.skipped.get(i);
      if (!kn) return { status: "rejected", lat: 0, stall: 0, sync: "SYNCED", note: "no stored key: duplicate/replay or evicted" };
      const pt = tryDec(kn, pkt.chain);
      if (!pt) return { status: "failed", lat: 0, stall: 0, sync: "SYNCED" };
      this.skipped.delete(i);
      return { status: "recovered", pt, kn, lat: 0, stall: 0, sync: "SYNCED", note: "late packet, used stored skipped key" };
    }
    if (i - this.n > this.max) return { status: "failed", lat: 0, stall: 0, sync: "DESYNCED" };
    const gap = i - this.n;
    const r0 = counter.rounds;
    // Derive forward into temporaries; commit skipped keys and the chain position only once the
    // tag verifies, so a forged index cannot burn chain state or flood the skipped-key store.
    const pending = [];
    let s = this.s;
    for (let n = this.n; n < i; n++) { pending.push([n, chainKN(s)]); s = chainStep(s); }
    const extra = counter.rounds - r0;
    const kn = chainKN(s);
    const pt = tryDec(kn, pkt.chain);
    if (!pt) return { status: "failed", lat: 0, stall: extra, sync: "SYNCED", note: "tag check failed; state unchanged" };
    for (const [n, k] of pending) {
      this.skipped.set(n, k);
      if (this.skipped.size > this.max) this.skipped.delete(this.skipped.keys().next().value);
    }
    this.s = chainStep(s); this.n = i + 1;
    return { status: gap ? "recovered" : "decrypted", pt, kn, lat: extra, stall: extra, sync: gap ? "RESYNCING" : "SYNCED" };
  }
  memory() { return this.skipped.size + 1; }
  leak(history) {
    const idx = [];
    for (const [i, kn] of this.skipped) {
      const p = history.get(i);
      if (p && tryDec(kn, p.chain)) idx.push(i);
    }
    return { idx, note: "Keys for skipped packets wait in memory for packets UDP never resends. Sniffed copies of those packets are exposed." };
  }
}

// Grace window: after moving to epoch e+1 the receiver keeps epoch e's base and Δ (not its ratchet
// key E) until it has received this many packets' worth of offsets in the new epoch, so a packet
// that was merely reordered across the boundary is not lost. Then they are erased. Capped at half
// an epoch so the grace never outlives the epoch it serves.
export const GRACE_PKTS = 4;
export const graceFor = (L) => Math.max(1, Math.min(GRACE_PKTS, L >> 1));

class SeekLane {
  constructor(seed, L) {
    this.E = epochInit(seed); this.e = 0; this.p = epochParams(this.E);
    this.s = this.p.base; this.next = 0; this.L = L; this.mul = mulCycles(L); this.seen = new Set();
    this.grace = graceFor(L);
    this.prev = null; // { p, seen } of epoch e-1 while its grace window is open
  }
  // Every path computes candidate state in temporaries, checks the AEAD tag, and only then
  // commits. A forged header therefore cannot ratchet epochs forward (erasing keys the honest
  // stream still needs), move the counter, or mark replay bits.
  process(pkt) {
    const e = r32(pkt.seek.hdr, 0), j = r32(pkt.seek.hdr, 4);
    const reject = (note) => ({ status: "rejected", lat: 0, stall: 0, sync: "SYNCED", note });
    if (j >= this.L) return reject("counter outside epoch range");
    if (e < this.e) {
      if (e !== this.e - 1 || !this.prev) return reject("epoch key already erased (forward secrecy)");
      if (this.prev.seen.has(j)) return reject("replay bitmap hit (previous epoch)");
      const kn = { key: seekKey(seekState(this.prev.p, j)), nonce: seekNonce(e, j) };
      const pt = tryDec(kn, pkt.seek);
      if (!pt) return { status: "failed", lat: 0, stall: 0, sync: "SYNCED", note: "tag check failed; state unchanged" };
      this.prev.seen.add(j);
      return { status: "recovered", pt, kn, lat: this.mul, stall: 0, sync: "SEEK_DIRECT", seek: true, note: "late packet from the previous epoch, accepted inside the grace window" };
    }
    const ahead = e - this.e;
    if (ahead > MAX_EPOCH_SKIP) return reject(`epoch more than ${MAX_EPOCH_SKIP} ahead; refused without ratcheting`);

    if (ahead === 0 && j < this.next) {
      if (this.seen.has(j)) return reject("replay bitmap hit");
      const kn = { key: seekKey(seekState(this.p, j)), nonce: seekNonce(e, j) };
      const pt = tryDec(kn, pkt.seek);
      if (!pt) return { status: "failed", lat: 0, stall: 0, sync: "SYNCED", note: "tag check failed; state unchanged" };
      this.seen.add(j);
      return { status: "recovered", pt, kn, lat: this.mul, stall: 0, sync: "SEEK_DIRECT", seek: true, note: "late packet, seek lane computed state from counter" };
    }

    // The ratchet and epoch derivation run on the shared Ascon core, so they block the main
    // pipeline. One ratchet per epoch boundary is normal operation; every extra ratchet forced by
    // skipping whole epochs is recovery work and counts as stall. Only the seek itself (adder +
    // shift-add multiplier) runs in the side lane without stalling.
    let E = this.E, p = this.p, extraRatchet = 0;
    if (ahead > 0) {
      for (let k = 0; k < ahead; k++) { const r = counter.rounds; E = ratchet(E); if (k > 0) extraRatchet += counter.rounds - r; }
      p = epochParams(E);
    }
    const inOrder = (ahead === 0 && j === this.next) || (ahead === 1 && j === 0 && this.next === this.L);
    const s = ahead === 0 && j === this.next ? this.s : seekState(p, j);
    const extra = inOrder ? 0 : extraRatchet + this.mul;
    const kn = { key: seekKey(s), nonce: seekNonce(e, j) };
    const pt = tryDec(kn, pkt.seek);
    if (!pt) return { status: "failed", lat: 0, stall: 0, sync: "SYNCED", note: "tag check failed; state unchanged" };

    if (ahead > 0) {
      // Only the epoch just left gets a grace window; epochs skipped over entirely are never held.
      this.prev = ahead === 1 ? { p: this.p, seen: this.seen } : null;
      this.E = E; this.e = e; this.p = p; this.seen = new Set();
    }
    this.s = (s + p.delta) % MOD; this.next = j + 1;
    this.seen.add(j);
    if (this.prev && this.next > this.grace) this.prev = null; // grace over: erase epoch e-1
    if (inOrder) return { status: "decrypted", pt, kn, lat: 0, stall: 0, sync: "SYNCED" };
    return {
      status: "recovered", pt, kn, lat: extra, stall: extraRatchet, sync: "SEEK_DIRECT", seek: true,
      note: extraRatchet ? `gap: ratcheted ${ahead - 1} extra epoch(s) on the Ascon core, then seeked` : "gap: seek lane computed state from counter",
    };
  }
  // E, base, Δ and the current state s; plus the previous epoch's base and Δ during a grace window.
  memory() { return this.prev ? 6 : 4; }
  leak(history) {
    const idx = [];
    const epochs = this.prev ? [[this.e - 1, this.prev.p], [this.e, this.p]] : [[this.e, this.p]];
    for (const [e, p] of epochs) {
      for (let j = 0; j < this.L; j++) {
        const i = e * this.L + j;
        const pk = history.get(i);
        if (pk && tryDec({ key: seekKey(seekState(p, j)), nonce: seekNonce(e, j) }, pk.seek)) idx.push(i);
      }
    }
    const grace = this.prev ? ` A grace window is open, so the previous epoch's base and Δ are still held and that epoch is exposed too.` : "";
    return { idx, note: `The whole current epoch (up to ${this.L} packets, including ones not sent yet) is exposed, because base and Δ give every state in it.${grace} Older epochs were erased by the one-way ratchet; later epochs are exposed too, as in every lane, since nothing here gives post-compromise security.` };
  }
}

export const LANES = [
  { id: "none", tag: "L1", name: "No recovery", sub: "Sequential chain, no resync. One loss breaks every later packet.", color: "#0f172a", print: "#0f172a" },
  { id: "cache", tag: "L2", name: "Caching past states", sub: `Keeps a window of ${CACHE_WINDOW} past states and trial-decrypts ahead to catch up.`, color: "#64748b", print: "#64748b", dash: "6 3" },
  { id: "skip", tag: "L3", name: "Skipped-message keys", sub: "Packet carries its chain position. Receiver derives and stores keys for skipped packets (as in Signal's Double Ratchet).", color: "#94a3b8", print: "#94a3b8", dash: "2 3" },
  { id: "seek", tag: "L4", name: "Proposed: seekable counter lane", sub: "A side lane computes the missing state from the counter in O(log L) multiplier steps. No stall for gaps inside an epoch; skipping whole epochs costs extra ratchets. The previous epoch stays readable for a short grace window, then is erased.", color: "#1d4ed8", print: "#1d4ed8", proposed: true },
];

const newStats = () => ({ dec: 0, rec: 0, fail: 0, drop: 0, lastLat: 0, sumLat: 0, nLat: 0, maxLat: 0, stall: 0, mem: 1, maxMem: 1, sync: "SYNCED", rej: 0, acc: 0, late: 0, lateLost: 0 });

export class Sim {
  constructor(L) {
    const seed = crypto.getRandomValues(new Uint8Array(16));
    this.L = L;
    this.sender = new Sender(seed, L);
    this.lanes = [new NoRecovery(seed), new CacheLane(seed, CACHE_WINDOW), new SkipLane(seed, MAX_SKIP), new SeekLane(seed, L)];
    this.stats = this.lanes.map(newStats);
    this.stats[3].mem = this.stats[3].maxMem = 4;
    this.reuse = this.lanes.map(() => new ReuseTracker());
    this.history = new Map();
    // Per lane: packet index -> outcome of its first delivery ("ok" | "fail" | "lateFail"), so a
    // later duplicate/replay can be told apart from a packet's first successful decryption.
    this.outcome = this.lanes.map(() => new Map());
    this.order = [];
    this.points = [];
    this.sent = 0; this.dropped = 0; this.burstLeft = 0; this.outageLeft = 0; this.outages = 0;
    this.env = { t: 22.5, h: 48, p: 1012.5 };
    this.events = []; this.evMap = new Map(); this.evSeq = 0; this.held = null; this.delivered = 0;
  }
  reading() {
    const v = this.env, r = () => Math.random() - 0.5;
    v.t += r() * 0.3; v.h = Math.min(95, Math.max(10, v.h + r())); v.p += r() * 0.4;
    return `S09|T=${v.t.toFixed(2)}C|H=${v.h.toFixed(1)}%|P=${v.p.toFixed(1)}hPa`;
  }
  step({ loss, burst, disorder = 0, outages = false, force = {} }) {
    if (force.outage) {
      const n = force.outage === true ? OUTAGE_PKTS : force.outage;
      for (let k = 0; k < n; k++) this.step({ loss: 0, burst: false, force: { drop: true } });
      force = { ...force, outage: false };
    }
    const pkt = this.sender.emit(this.reading());
    this.history.set(pkt.i, pkt);
    this.order.push(pkt.i);
    if (this.order.length > HISTORY) {
      const expired = this.order.shift();
      this.history.delete(expired);
      this.outcome.forEach((m) => m.delete(expired));
    }
    let drop = !!force.drop;
    if (!drop && this.outageLeft > 0) { drop = true; this.outageLeft--; }
    else if (!drop && outages && Math.random() < OUTAGE_RATE) { drop = true; this.outageLeft = OUTAGE_PKTS - 1; this.outages++; }
    if (!drop && this.burstLeft > 0) { drop = true; this.burstLeft--; }
    else if (!drop && Math.random() < loss) { drop = true; if (burst) this.burstLeft = 2 + Math.floor(Math.random() * 4); }
    pkt.dropped = drop;
    this.sent++;
    const out = [];
    if (drop) { this.dropped++; out.push(["dropped", pkt]); }
    else {
      const rnd = Math.random() < disorder ? (Math.random() < 0.5 ? "reorder" : "dup") : null;
      // Random disorder holds at most one packet at a time; an explicit "reorder next" releases the
      // packet already held (it arrives late now) so the request is never silently ignored.
      const reorder = force.reorder || (!this.held && rnd === "reorder");
      if (reorder) {
        if (this.held) out.push(["late", this.held]);
        out.push(["held", pkt]); this.held = pkt;
      }
      else {
        out.push(["normal", pkt]);
        if (this.held) { out.push(["late", this.held]); this.held = null; }
        if (force.dup || rnd === "dup") out.push(["dup", pkt]);
      }
    }
    if (force.replay) { const old = this.pickReplay(pkt.i); if (old) out.push(["replay", old]); }
    out.forEach(([kind, p]) => this.deliver(kind, p));
    this.point();
  }
  pickReplay(cur) {
    const c = [];
    for (let i = Math.max(0, cur - 40); i < cur - 2; i++) {
      const p = this.history.get(i);
      if (p && !p.dropped && p !== this.held) c.push(p);
    }
    return c.length ? c[Math.floor(Math.random() * c.length)] : null;
  }
  deliver(kind, pkt) {
    const first = kind === "normal" || kind === "late";
    if (first) this.delivered++;
    const res = this.lanes.map((lane, k) => {
      const st = this.stats[k];
      if (kind === "dropped" || kind === "held") {
        if (kind === "dropped") st.drop++;
        return { status: kind, lat: 0, stall: 0, sync: st.sync, pt: null, mem: st.mem, seek: false, note: "" };
      }
      const r = lane.process(pkt);
      let status = r.status;
      const seen = this.outcome[k];
      const recLat = () => { st.lastLat = r.lat; st.sumLat += r.lat; st.nLat++; st.maxLat = Math.max(st.maxLat, r.lat); };
      if (first) {
        if (status === "decrypted") st.dec++;
        else if (status === "recovered") st.rec++;
        else { status = "failed"; st.fail++; if (kind === "late") st.lateLost++; }
        if (kind === "late" && r.pt) st.late++;
        if (status === "recovered") recLat();
        seen.set(pkt.i, r.pt ? "ok" : kind === "late" ? "lateFail" : "fail");
      } else if (r.pt && seen.has(pkt.i) && seen.get(pkt.i) !== "ok") {
        // The lane rejected the first copy (e.g. its chain was waiting for a reordered packet) and
        // now decrypts a duplicate/replayed copy. This is the packet's first acceptance, not a
        // replay: move it from failed to recovered.
        const was = seen.get(pkt.i);
        status = "recovered"; st.fail--; st.rec++; if (was === "lateFail") st.lateLost--;
        recLat();
        seen.set(pkt.i, "ok");
      } else if (r.pt) { status = "replayed"; st.acc++; } // accepted a second time (or unknown): a real replay
      else { status = "rejected"; st.rej++; }
      st.stall += r.stall;
      // An injected duplicate/replay that the lane rejects leaves its state untouched, so it must not
      // flip the sync badge either (e.g. a replay older than L2's window used to show DESYNCED).
      if (first || r.pt) st.sync = r.sync;
      if (r.kn) this.reuse[k].add(r.kn, pkt.i);
      st.mem = lane.memory(); st.maxMem = Math.max(st.maxMem, st.mem);
      return { status, lat: r.lat, stall: r.stall, sync: st.sync, pt: r.pt || null, mem: st.mem, seek: !!r.seek, note: r.note || "" };
    });
    const ev = { id: this.evSeq++, kind, pkt, res };
    this.events.push(ev);
    this.evMap.set(ev.id, ev);
    if (this.events.length > HISTORY) this.evMap.delete(this.events.shift().id);
  }
  point() {
    const pt = { i: this.sent - 1 };
    this.stats.forEach((s, k) => {
      const delivered = this.delivered;
      pt[`sr${k}`] = delivered ? +(((s.dec + s.rec) / delivered) * 100).toFixed(1) : 100;
      pt[`mem${k}`] = s.mem;
      pt[`lat${k}`] = s.nLat ? Math.round(s.sumLat / s.nLat) : 0;
      pt[`stall${k}`] = s.stall;
    });
    this.points.push(pt);
    if (this.points.length > 160) this.points.shift();
  }
  recent(n) { return this.events.slice(-n); }
  leak() { return this.lanes.map((l) => l.leak(this.history)); }
  csv() {
    const rows = ["event,seq,epoch,epoch_offset,channel,lane,status,sync_state,recovery_cycles,stall_cycles,stored_secrets,note,reading"];
    for (const ev of this.events) {
      const p = ev.pkt;
      ev.res.forEach((r, k) => {
        const fields = [ev.id, p.i, p.e, p.j, ev.kind, LANES[k].id, r.status, r.sync, r.lat, r.stall, r.mem, r.note, p.reading];
        // Quote every field and double embedded quotes (RFC 4180), so notes or readings with
        // commas, quotes or newlines cannot break or shift columns.
        rows.push(fields.map((v) => `"${String(v ?? "").replaceAll('"', '""')}"`).join(","));
      });
    }
    return rows.join("\n");
  }
}

// Exported for unit tests.
export { Sender, NoRecovery, CacheLane, SkipLane, SeekLane };
