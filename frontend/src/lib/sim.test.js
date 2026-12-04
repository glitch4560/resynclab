/**
 * @jest-environment node
 */
import { aeadEncrypt, aeadDecrypt, xof } from "./ascon";
// Web Crypto / TextEncoder globals for Jest come from src/setupTests.js.
import { Sim, Sender, NoRecovery, CacheLane, SkipLane, SeekLane, MAX_EPOCH_SKIP, CACHE_WINDOW, graceFor, hex } from "./sim";

const seq = (n, start = 0) => Uint8Array.from({ length: n }, (_, i) => (start + i) & 255);
const le32 = (h, o, v) => { for (let k = 0; k < 4; k++) h[o + k] = (v >>> (8 * k)) & 255; };
const seekHdr = (e, j) => { const h = new Uint8Array(8); le32(h, 0, e); le32(h, 4, j); return h; };
const chainHdr = (i) => { const h = new Uint8Array(4); le32(h, 0, i); return h; };
const junk = () => seq(48, 0xa0);

const L = 16;
const setup = () => {
  const seed = seq(16, 7);
  return { tx: new Sender(seed, L), seek: new SeekLane(seed, L), skip: new SkipLane(seed, 256) };
};
const emitN = (tx, n) => Array.from({ length: n }, (_, k) => tx.emit(`reading-${k}`));

describe("Ascon (NIST SP 800-232) known-answer tests", () => {
  test("Ascon-AEAD128, empty PT/AD (KAT count 1)", () => {
    const ct = aeadEncrypt(seq(16), seq(16, 0x10), new Uint8Array(0), new Uint8Array(0));
    expect(hex(ct).toUpperCase()).toBe("4F9C278211BEC9316BF68F46EE8B2EC6");
  });

  // Vectors from LWC_AEAD_KAT_128_128.txt in the ascon/ascon-c reference repository (key 00..0F,
  // nonce 10..1F, PT from 0x20, AD from 0x30). They cover partial, exact and multi-block PT/AD.
  // The full file (1,089 vectors) was also checked once outside the test suite: all pass.
  test.each([
    [17, 0, 16, "E4230CDB8330EE9DC0CFD7C7B346E6DC"],
    [241, 7, 9, "BF79D7476D6FB085D5803AD41635387C8C97A2094FF8CA"],
    [529, 16, 0, "E8C3DEEE246CC5EAE3E872313897A2BB9EAA915C9DD3245D77048F24D46D27A7"],
    [577, 17, 15, "20FD19DABC1A5CC449A621D34DAC6013EF182D0B63844365AA804F51124F8F8B8D"],
    [1089, 32, 32, "CB34D04660A66DBFBE9C856601F5B8AA51A499B55AC8F7FBEFBC331A613EE9CDFD191750A47F211C0A15ED28173D7CAA"],
  ])("Ascon-AEAD128 KAT count %i (PT %i B, AD %i B)", (_, ptLen, adLen, want) => {
    const k = seq(16), n = seq(16, 0x10), pt = seq(ptLen, 0x20), ad = seq(adLen, 0x30);
    const ct = aeadEncrypt(k, n, ad, pt);
    expect(hex(ct).toUpperCase()).toBe(want);
    expect(Array.from(aeadDecrypt(k, n, ad, ct))).toEqual(Array.from(pt));
  });

  // Vectors from LWC_XOF_KAT_128_512.txt (ascon-c); all 1,025 were checked once outside the suite.
  test.each([
    [0, "473D5E6164F58B39DFD84AACDB8AE42EC2D91FED33388EE0D960D9B3993295C6AD77855A5D3B13FE6AD9E6098988373AF7D0956D05A8F1665D2C67D1A3AD10FF"],
    [8, "8D1886F5D3EC4AF8D15B44BC62B74DA6EA91BC28FB82F9C34079B5ED6E38B6C951803D7DFB3C5E512A0EF5E4060062A6FD067F9C73EF9BEE527411BDA67FC896"],
    [17, "233AF64F97CA9BD97BAE06270571E57215C5CB5BA4038536C5C128DA1D3A379AE13DA3E54546A1499014CA03F2EEE10B7AA930FAA58A3994FD4BCC71F6CB1927"],
  ])("Ascon-XOF128 KAT, %i-byte message, 64-byte output", (len, want) => {
    expect(hex(xof(seq(len), 64)).toUpperCase()).toBe(want);
  });

  test("AEAD round-trips and rejects a tampered tag or AD", () => {
    const k = seq(16), n = seq(16, 0x10), ad = seq(5), pt = seq(37, 3);
    const ct = aeadEncrypt(k, n, ad, pt);
    expect(Array.from(aeadDecrypt(k, n, ad, ct))).toEqual(Array.from(pt));
    const bad = ct.slice(); bad[bad.length - 1] ^= 1;
    expect(aeadDecrypt(k, n, ad, bad)).toBeNull();
    expect(aeadDecrypt(k, n, seq(5, 1), ct)).toBeNull();
  });
});

describe("L4 seekable counter lane", () => {
  test("recovers every delivered packet across drops and epoch boundaries", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, 5 * L);
    pkts.forEach((p, i) => {
      if (i % 7 === 3 || (i >= 20 && i < 40)) return; // scattered drops + a burst spanning an epoch
      const r = seek.process(p);
      expect(r.pt).toBe(p.reading);
    });
  });

  test("forged far-future epoch is refused without ratcheting", () => {
    const { tx, seek } = setup();
    const [p0, p1] = emitN(tx, 2);
    expect(seek.process(p0).status).toBe("decrypted");
    const E = seek.E;
    const r = seek.process({ seek: { hdr: seekHdr(1000, 0), ct: junk() } });
    expect(r.status).toBe("rejected");
    expect(seek.e).toBe(0);
    expect(seek.E).toBe(E);
    expect(seek.process(p1).status).toBe("decrypted");
  });

  test("forged near-future epoch (within cap) fails the tag and commits nothing", () => {
    const { tx, seek } = setup();
    const [p0, p1] = emitN(tx, 2);
    seek.process(p0);
    const r = seek.process({ seek: { hdr: seekHdr(MAX_EPOCH_SKIP, 3), ct: junk() } });
    expect(r.status).toBe("failed");
    expect(seek.e).toBe(0);
    expect(seek.next).toBe(1);
    expect(seek.process(p1).status).toBe("decrypted");
  });

  test("forged counter in the current epoch does not move the pointer", () => {
    const { tx, seek } = setup();
    const [p0, p1] = emitN(tx, 2);
    seek.process(p0);
    expect(seek.process({ seek: { hdr: seekHdr(0, 9), ct: junk() } }).status).toBe("failed");
    expect(seek.next).toBe(1);
    expect(seek.process(p1).status).toBe("decrypted");
  });

  test("counter outside the epoch range is rejected", () => {
    const { seek } = setup();
    expect(seek.process({ seek: { hdr: seekHdr(0, L), ct: junk() } }).status).toBe("rejected");
  });

  test("late packet is recovered once, then rejected as a replay", () => {
    const { tx, seek } = setup();
    const [p0, p1, p2] = emitN(tx, 3);
    seek.process(p0);
    seek.process(p2);
    expect(seek.process(p1).status).toBe("recovered");
    expect(seek.process(p1).status).toBe("rejected");
    expect(seek.process(p2).status).toBe("rejected");
  });

  test("gap inside an epoch costs no stall; skipping whole epochs stalls on extra ratchets", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, 4 * L);
    seek.process(pkts[0]);
    const inEpoch = seek.process(pkts[5]);
    expect(inEpoch.status).toBe("recovered");
    expect(inEpoch.stall).toBe(0);
    const oneEpoch = seek.process(pkts[L + 2]); // next epoch: its one ratchet is normal work
    expect(oneEpoch.stall).toBe(0);
    const threeEpochs = seek.process(pkts[3 * L + 1]); // skips epoch 2 entirely
    expect(threeEpochs.status).toBe("recovered");
    expect(threeEpochs.stall).toBeGreaterThan(0);
    expect(threeEpochs.lat).toBeGreaterThan(threeEpochs.stall);
  });

  test("late packet from the previous epoch is accepted once inside the grace window", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, L + 2);
    pkts.slice(0, L - 1).forEach((p) => seek.process(p)); // last packet of epoch 0 is held back
    expect(seek.process(pkts[L]).status).toBe("recovered"); // epoch 1 starts (gap: L-1 missing)
    expect(seek.memory()).toBe(6);
    // A forgery aimed at the missing offset fails and does not burn its replay bit.
    expect(seek.process({ seek: { hdr: seekHdr(0, L - 1), ct: junk() } }).status).toBe("failed");
    const late = seek.process(pkts[L - 1]);
    expect(late.status).toBe("recovered");
    expect(late.pt).toBe(pkts[L - 1].reading);
    expect(seek.process(pkts[L - 1]).status).toBe("rejected"); // replay in grace
    expect(seek.process(pkts[3]).status).toBe("rejected"); // already accepted in epoch 0
    expect(seek.process(pkts[L + 1]).status).toBe("decrypted");
  });

  test("previous epoch is erased once the grace window closes (forward secrecy)", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, 2 * L);
    pkts.slice(0, L - 1).forEach((p) => seek.process(p));
    const g = graceFor(L);
    pkts.slice(L, L + g + 1).forEach((p) => seek.process(p)); // past the grace offset
    expect(seek.prev).toBeNull();
    expect(seek.memory()).toBe(4);
    expect(seek.process(pkts[L - 1]).status).toBe("rejected");
  });

  test("a jump into the new epoch past the grace offset erases the old epoch at once", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, 2 * L);
    seek.process(pkts[0]);
    seek.process(pkts[L + graceFor(L)]);
    expect(seek.prev).toBeNull();
    expect(seek.process(pkts[1]).status).toBe("rejected");
  });

  test("epochs skipped over entirely get no grace window", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, 3 * L);
    seek.process(pkts[0]);
    seek.process(pkts[2 * L]); // epoch 0 -> 2, epoch 1 never seen
    expect(seek.prev).toBeNull();
    expect(seek.process(pkts[L + 1]).status).toBe("rejected");
    expect(seek.process(pkts[1]).status).toBe("rejected");
  });

  test("leak during grace exposes both the previous and the current epoch", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, L + 1);
    pkts.slice(0, L).forEach((p) => seek.process(p));
    seek.process(pkts[L]);
    const history = new Map(pkts.map((p) => [p.i, p]));
    expect(seek.leak(history).idx).toHaveLength(L + 1);
  });
});

describe("L1 no-recovery baseline", () => {
  test("a duplicate or forged packet does not desync it", () => {
    const seed = seq(16, 7);
    const tx = new Sender(seed, L), l1 = new NoRecovery(seed);
    const [p0, p1, p2] = emitN(tx, 3);
    expect(l1.process(p0).status).toBe("decrypted");
    expect(l1.process(p0).status).toBe("failed");
    expect(l1.process({ chain: { hdr: chainHdr(1), ct: junk() } }).status).toBe("failed");
    expect(l1.process(p1).status).toBe("decrypted");
    expect(l1.process(p2).status).toBe("decrypted");
  });

  test("a genuine loss still desyncs it for good", () => {
    const seed = seq(16, 7);
    const tx = new Sender(seed, L), l1 = new NoRecovery(seed);
    const [p0, , p2, p3] = emitN(tx, 4);
    l1.process(p0);
    expect(l1.process(p2).status).toBe("failed");
    expect(l1.process(p3).status).toBe("failed");
  });
});

describe("L2 cache lane", () => {
  test("a forged packet does not evict the past states late packets need", () => {
    const seed = seq(16, 7);
    const tx = new Sender(seed, L), l2 = new CacheLane(seed, CACHE_WINDOW);
    const [p0, p1, p2] = emitN(tx, 3);
    l2.process(p0);
    expect(l2.process(p2).status).toBe("recovered");
    const before = [...l2.cache.keys()];
    expect(l2.process({ chain: { hdr: chainHdr(5), ct: junk() } }).status).toBe("failed");
    expect([...l2.cache.keys()]).toEqual(before);
    expect(l2.process(p1).status).toBe("recovered");
  });
});

describe("L3 skipped-key lane", () => {
  test("forged index does not store skipped keys or advance the chain", () => {
    const { tx, skip } = setup();
    const [p0, p1] = emitN(tx, 2);
    skip.process(p0);
    const r = skip.process({ chain: { hdr: chainHdr(200), ct: junk() } });
    expect(r.status).toBe("failed");
    expect(skip.skipped.size).toBe(0);
    expect(skip.n).toBe(1);
    expect(skip.process(p1).status).toBe("decrypted");
  });

  test("genuine gap stores keys and the late packet decrypts", () => {
    const { tx, skip } = setup();
    const [p0, p1, p2] = emitN(tx, 3);
    skip.process(p0);
    expect(skip.process(p2).status).toBe("recovered");
    expect(skip.skipped.size).toBe(1);
    expect(skip.process(p1).status).toBe("recovered");
    expect(skip.skipped.size).toBe(0);
  });
});

describe("Sim channel and bookkeeping", () => {
  const run = (sim, forces, cfg = {}) => forces.forEach((force) => sim.step({ loss: 0, burst: false, disorder: 0, ...cfg, force }));

  test("rejected replays and duplicates never flip a lane's sync badge", () => {
    const sim = new Sim(32);
    run(sim, Array.from({ length: 30 }, (_, i) => (i > 20 ? { replay: true } : i === 15 ? { dup: true } : {})));
    const injected = sim.events.filter((e) => e.kind === "replay" || e.kind === "dup");
    expect(injected.length).toBeGreaterThan(0);
    injected.forEach((e) => e.res.forEach((r) => expect(r.sync).toBe("SYNCED")));
    sim.stats.forEach((s) => { expect(s.acc).toBe(0); expect(s.fail).toBe(0); });
  });

  test("'reorder next' while a packet is already held releases it instead of being ignored", () => {
    const sim = new Sim(32);
    run(sim, [{}, { reorder: true }, { reorder: true }, {}]);
    expect(sim.events.map((e) => `${e.kind}${e.pkt.i}`)).toEqual(["normal0", "held1", "late1", "held2", "normal3", "late2"]);
    sim.stats.slice(1).forEach((s) => expect(s.dec + s.rec).toBe(4));
  });

  test("a duplicate that decrypts after the first copy failed counts as recovered, not as a replay", () => {
    const sim = new Sim(8);
    // pkt1 is held, so L1 fails pkt2, catches up on late pkt1, then decrypts the dup of pkt2.
    run(sim, [{}, { reorder: true }, { dup: true }]);
    const dup = sim.events.find((e) => e.kind === "dup");
    expect(dup.res[0].status).toBe("recovered");
    expect(sim.stats[0]).toMatchObject({ acc: 0, fail: 0 });
    expect(sim.stats[0].dec + sim.stats[0].rec).toBe(sim.delivered);
    run(sim, [{ replay: true }, { replay: true }, { replay: true }]);
    sim.stats.forEach((s) => expect(s.acc).toBe(0));
  });

  test("a 300-packet link outage desyncs L1-L3 for good, while L4 ratchets ahead and keeps decrypting", () => {
    const sim = new Sim(32);
    run(sim, [{}, {}, {}, { outage: true }, ...Array(20).fill({})]);
    expect(sim.sent).toBe(3 + 300 + 1 + 20);
    expect(sim.delivered).toBe(24);
    const ok = sim.stats.map((s) => s.dec + s.rec);
    expect(ok.slice(0, 3)).toEqual([3, 3, 3]); // L1, L2 (window 8), L3 (skip limit 256) fail after the gap
    expect(ok[3]).toBe(24); // L4: ~10 epochs ahead, inside its 64-epoch lookahead
  });

  test("random link outages make L3 lose packets while L4 keeps 100%", () => {
    const sim = new Sim(32);
    for (let i = 0; i < 4000; i++) sim.step({ loss: 0.1, burst: true, outages: true });
    expect(sim.outages).toBeGreaterThan(0);
    const sr = sim.stats.map((s) => (s.dec + s.rec) / sim.delivered);
    expect(sr[2]).toBeLessThan(1);
    expect(sr[3]).toBe(1);
  });

  test("no lane ever accepts the same packet twice under a harsh channel", () => {
    for (let run = 0; run < 20; run++) {
      const sim = new Sim(8);
      for (let i = 0; i < 400; i++) sim.step({ loss: 0.4, burst: true, disorder: 0.3, force: i % 25 === 24 ? { replay: true, dup: true } : {} });
      sim.lanes.forEach((_, k) => {
        const ok = sim.events.filter((e) => e.res[k].pt).map((e) => e.pkt.i);
        expect(new Set(ok).size).toBe(ok.length);
        const s = sim.stats[k];
        expect(s.dec + s.rec + s.fail).toBe(sim.delivered);
      });
    }
  });

  test("no key/nonce reuse and no accepted replays under a harsh channel", () => {
    const sim = new Sim(8);
    for (let i = 0; i < 600; i++) sim.step({ loss: 0.4, burst: true, disorder: 0.3, force: i % 25 === 24 ? { replay: true, dup: true } : {} });
    expect(sim.sender.reuse.count).toBe(0);
    sim.reuse.forEach((r) => expect(r.count).toBe(0));
    sim.stats.forEach((s) => expect(s.acc).toBe(0));
    expect(sim.csv()).not.toMatch(/NaN|undefined/);
  });

  test("CSV export quotes every field so each row keeps exactly 13 columns", () => {
    const sim = new Sim(8);
    run(sim, [{}, { drop: true }, { reorder: true }, {}, { dup: true }, { replay: true }, {}]);
    sim.events[0].res[0].note = 'tricky, "quoted"\nnote'; // worst case for a naive join
    const field = /"(?:[^"]|"")*"/g;
    const [head, ...rows] = sim.csv().split(/\n(?=")/);
    expect(head.split(",")).toHaveLength(13);
    rows.forEach((row) => expect(row.match(field)).toHaveLength(13));
  });
});
