import { describe, test, expect } from "bun:test";
import { ReceiptStore, hashEvidence, STATUS } from "../src/receipts.js";
import { signalFrom } from "../src/quest.js";

const base = { issuer: "kira", recipient: "demo-client", title: "Signal Hunt delivered", evidenceHash: hashEvidence({ x: 1 }) };

describe("receipts (AgentProof semantics)", () => {
  test("issue -> recipient confirm -> reputation increments", () => {
    const s = new ReceiptStore();
    const r = s.issue(base);
    expect(r.status).toBe(STATUS.PENDING);
    expect(s.reputationOf("kira").confirmedCount).toBe(0);
    s.confirm(r.id, "demo-client");
    expect(s.reputationOf("kira").confirmedCount).toBe(1);
    expect(s.reputationOf("kira").completionRate).toBe(1);
  });

  test("non-recipient cannot confirm", () => {
    const s = new ReceiptStore();
    const r = s.issue(base);
    expect(() => s.confirm(r.id, "kira")).toThrow("only the recipient");
    expect(() => s.confirm(r.id, "stranger")).toThrow("only the recipient");
  });

  test("double-confirm rejected", () => {
    const s = new ReceiptStore();
    const r = s.issue(base);
    s.confirm(r.id, "demo-client");
    expect(() => s.confirm(r.id, "demo-client")).toThrow("not pending");
    expect(s.reputationOf("kira").confirmedCount).toBe(1);
  });

  test("self-issue rejected", () => {
    const s = new ReceiptStore();
    expect(() => s.issue({ ...base, recipient: "kira" })).toThrow("yourself");
  });

  test("issuer cancels only while pending; cancel lowers completion rate", () => {
    const s = new ReceiptStore();
    const a = s.issue(base);
    const b = s.issue(base);
    s.confirm(a.id, "demo-client");
    expect(() => s.cancel(a.id, "kira")).toThrow("not pending");
    s.cancel(b.id, "kira");
    expect(s.reputationOf("kira").completionRate).toBe(0.5);
  });

  test("validation: bad category and empty title rejected", () => {
    const s = new ReceiptStore();
    expect(() => s.issue({ ...base, category: 9 })).toThrow("invalid category");
    expect(() => s.issue({ ...base, title: "" })).toThrow("1-140");
  });
});

describe("signal hunt", () => {
  test("signal direction from 24h change", () => {
    expect(signalFrom({ price: 100000, change24hPct: 2.5, high24h: 102000, low24h: 98000 }).direction).toBe("bullish");
    expect(signalFrom({ price: 100000, change24hPct: -3, high24h: null, low24h: null }).direction).toBe("bearish");
    expect(signalFrom({ price: 100000, change24hPct: 0.2, high24h: null, low24h: null }).direction).toBe("neutral");
  });

  test("evidence hash is deterministic for same report", () => {
    const report = { quest: "signal-hunt", price: 100000 };
    expect(hashEvidence(report)).toBe(hashEvidence({ ...report }));
  });
});
