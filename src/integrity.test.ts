/**
 * Regression tests for 2.0.1: things an outside review found in 2.0.0.
 *
 *  - verifying with an older anchor skipped the head-file check, so it could
 *    report "intact" for a chain truncated after that anchor;
 *  - a refusal could be appended outside the ledger lock, so two processes
 *    could fork the chain;
 *  - redeliver checked "already delivered" outside the lock, and resent the
 *    stored body without checking it still matched its hashes.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { Charter, Edge } from "./charter";
import { Ledger } from "./ledger";
import { Embassy, LedgerUntrusted } from "./relay";
import { Transform } from "./transforms";
import { Adapter, DeliveryRef, InboundMessage, requireEdge } from "./adapters/types";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "embassy-integrity-"));

function seeded(n = 3): { ledger: Ledger; file: string } {
  const file = path.join(tmp(), "ledger.jsonl");
  const ledger = new Ledger(file, null);
  for (let i = 1; i <= n; i++) {
    ledger.recordRefusal({ from: ["a"], to: "b", sources: [`s${i}`], reason: `r${i}` });
  }
  return { ledger, file };
}

const truncateTo = (file: string, lines: number) =>
  fs.writeFileSync(file, fs.readFileSync(file, "utf-8").trim().split("\n").slice(0, lines).join("\n") + "\n");

// ---------------------------------------------------------------------------
// Anchor verification
// ---------------------------------------------------------------------------

test("an older anchor does not hide truncation that the head file can see", () => {
  const { ledger, file } = seeded(3);
  const second = ledger.all()[1];
  truncateTo(file, 2); // entry 3 is gone; the head file still says #3

  const r = ledger.verifyChain({ expect: { seq: second.seq, hash: second.hash.slice(0, 12) } });
  assert.equal(r.ok, false, "the anchor is in the chain, but the head file shows entries are missing after it");
  assert.match(r.reason!, /truncated or rolled back/);
  assert.equal(r.comparedTo, "anchor+head-file");
  assert.equal(r.anchoredThrough, 2);
});

test("an older anchor on an untouched chain verifies, and says how far the anchor reaches", () => {
  const { ledger } = seeded(3);
  const second = ledger.all()[1];
  const r = ledger.verifyChain({ expect: { seq: second.seq, hash: second.hash.slice(0, 12) } });
  assert.equal(r.ok, true);
  assert.equal(r.assurance, "anchored");
  assert.equal(r.anchoredThrough, 2, "the anchor vouches for entries 1-2");
  assert.equal(r.head.seq, 3);
  assert.equal(r.afterAnchor, "sidecar-unsigned", "entry 3 rests on the unsigned head file, and the report says so");
});

test("an anchor that is the head covers the whole chain", () => {
  const { ledger } = seeded(3);
  const head = ledger.head();
  const r = ledger.verifyChain({ expect: { seq: head.seq, hash: head.hash.slice(0, 12) } });
  assert.equal(r.ok, true);
  assert.equal(r.anchoredThrough, 3);
  assert.equal(r.afterAnchor, "nothing");
});

test("with an anchor and no head file, entries after the anchor are reported as uncovered, not as verified", () => {
  const { ledger } = seeded(3);
  const second = ledger.all()[1];
  fs.rmSync(ledger.headFile);
  const r = ledger.verifyChain({ expect: { seq: second.seq, hash: second.hash.slice(0, 12) } });
  assert.equal(r.ok, true, "nothing contradicts the anchor");
  assert.equal(r.comparedTo, "anchor");
  assert.equal(r.afterAnchor, "uncovered");
});

test("a forged head file is not accepted just because an anchor was supplied", () => {
  const file = path.join(tmp(), "ledger.jsonl");
  const signed = new Ledger(file, "key");
  for (let i = 1; i <= 3; i++) signed.recordRefusal({ from: ["a"], to: "b", sources: [`s${i}`], reason: `r${i}` });
  const second = signed.all()[1];
  truncateTo(file, 2);
  // The attacker rewrites the head file to match the truncated chain, but cannot sign it.
  fs.writeFileSync(signed.headFile, JSON.stringify({ seq: second.seq, hash: second.hash, sig: "0".repeat(64) }));
  const r = signed.verifyChain({ expect: { seq: second.seq, hash: second.hash.slice(0, 12) } });
  assert.equal(r.ok, false);
  assert.match(r.reason!, /head file signature invalid/);
});

// ---------------------------------------------------------------------------
// Appends from more than one process
// ---------------------------------------------------------------------------

function appendFromChildProcess(file: string, tag: string, count: number): Promise<number> {
  const ledgerModule = path.join(__dirname, "ledger");
  const code = `
    const { Ledger } = require(${JSON.stringify(ledgerModule)});
    const ledger = new Ledger(${JSON.stringify(file)}, null);
    for (let i = 0; i < ${count}; i++) ledger.recordRefusal({ from: ["a"], to: "b", sources: ["${tag}-" + i], reason: "x" });
  `;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-r", "ts-node/register", "-e", code], { stdio: "ignore" });
    child.on("exit", (status) => resolve(status ?? 1));
  });
}

test("two processes appending at the same time leave one unbroken chain", async () => {
  const file = path.join(tmp(), "ledger.jsonl");
  const exits = await Promise.all([appendFromChildProcess(file, "A", 60), appendFromChildProcess(file, "B", 60)]);
  assert.deepEqual(exits, [0, 0], "neither process crashed");

  const ledger = new Ledger(file, null);
  const seqs = ledger.all().map((e) => e.seq);
  assert.equal(seqs.length, 120);
  assert.equal(new Set(seqs).size, 120, "no sequence number was used twice");
  const r = ledger.verifyChain();
  assert.equal(r.ok, true, r.reason ?? "");
});

// ---------------------------------------------------------------------------
// Redeliver
// ---------------------------------------------------------------------------

const CHARTER = `---
embassy: t
version: 2.0
scope: t
default: deny
provenance: required
model: fake-model
---
## Platforms
| platform | adapter | base |
|----------|---------|------|
| fake     | discord | https://discord.com/api/v10 |

## Channels
| id    | platform | channel | role   | direction | transform | rate |
|-------|----------|---------|--------|-----------|-----------|------|
| src.a | fake     | a       | listen | in        | verbatim  | —    |
| dst.v | fake     | v       | report | out       | verbatim  | —    |
`;

class FakeAdapter implements Adapter {
  readonly platform = "fake";
  readonly kind = "console";
  readonly capabilities = new Set<"read" | "write" | "reply">(["read", "write"]);
  writes: { edge: string; title: string; body: string }[] = [];
  failNext = false;
  async check() { return { ok: true, detail: "fake" }; }
  async read(edge: Edge): Promise<InboundMessage[]> { requireEdge(edge, this.platform); return []; }
  async write(edge: Edge, title: string, body: string): Promise<DeliveryRef> {
    requireEdge(edge, this.platform);
    if (this.failNext) { this.failNext = false; throw new Error("500 from platform"); }
    // A real platform call takes time; this is what lets two redelivers overlap.
    await new Promise((r) => setTimeout(r, 20));
    this.writes.push({ edge: edge.id, title, body });
    return { id: `w${this.writes.length}`, url: `fake://${edge.id}/${this.writes.length}` };
  }
}

async function undelivered() {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, "CHARTER.md"), CHARTER);
  const transforms: Record<string, Transform> = { verbatim: async (s) => s };
  const adapter = new FakeAdapter();
  const ledger = new Ledger(path.join(dir, "ledger.jsonl"), null);
  const embassy = new Embassy(Charter.load(path.join(dir, "CHARTER.md")), [adapter], {
    ledger, transforms, soul: "test soul", anthropic: {} as any,
  });
  adapter.failNext = true;
  let caught: any;
  try { await embassy.relay(["src.a"], "dst.v", "the original words", { sources: ["p1"] }); } catch (e) { caught = e; }
  return { embassy, adapter, ledger, id: caught.crossing.id as string };
}

test("two redelivers of the same crossing deliver it once", async () => {
  const { embassy, adapter, ledger, id } = await undelivered();
  const results = await Promise.allSettled([embassy.redeliver(id), embassy.redeliver(id)]);
  assert.equal(adapter.writes.length, 1, "the destination received the message once");
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.match(refused.reason.message, /already delivered/);
  assert.equal(ledger.deliveries().filter((d) => d.ok).length, 1);
});

test("redeliver refuses to send a body that was edited on disk", async () => {
  const { embassy, adapter, ledger, id } = await undelivered();
  const edited = fs.readFileSync(ledger.file, "utf-8").split("the original words").join("words nobody approved");
  fs.writeFileSync(ledger.file, edited);

  await assert.rejects(() => embassy.redeliver(id), (err: Error) => err instanceof LedgerUntrusted);
  assert.equal(adapter.writes.length, 0, "nothing was sent");
});

test("redeliver refuses when the ledger was truncated since the crossing was recorded", async () => {
  const { embassy, adapter, ledger, id } = await undelivered();
  // Drop the failed-delivery record that followed the crossing; the head file still points past it.
  truncateTo(ledger.file, ledger.all().length - 1);
  await assert.rejects(() => embassy.redeliver(id), (err: Error) => err instanceof LedgerUntrusted);
  assert.equal(adapter.writes.length, 0);
});
