/**
 * @jest-environment node
 */
import { aeadEncrypt, aeadDecrypt, xof } from "./ascon";
import { Sender, SkipLane, SeekLane, MAX_EPOCH_SKIP, hex } from "./sim";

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

  test("Ascon-XOF128, empty message, 32-byte output", () => {
    expect(hex(xof(new Uint8Array(0), 32)).toUpperCase()).toBe(
      "473D5E6164F58B39DFD84AACDB8AE42EC2D91FED33388EE0D960D9B3993295C6",
    );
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

  test("packets from an erased epoch are rejected (forward secrecy)", () => {
    const { tx, seek } = setup();
    const pkts = emitN(tx, L + 1);
    seek.process(pkts[L]); // jump into epoch 1
    expect(seek.e).toBe(1);
    expect(seek.process(pkts[3]).status).toBe("rejected");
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
