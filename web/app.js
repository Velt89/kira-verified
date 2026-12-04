const $ = (id) => document.getElementById(id);
const CLIENT = "demo-client";
let currentReceipt = null;

function esc(v) {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function api(path, opts = {}) {
  const res = await fetch(path, { headers: { "Content-Type": "application/json", ...(opts.headers || {}) }, ...opts });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function repLine(r) {
  if (!r || r.issuedTotal === 0) return "No receipts yet — be the first confirmed job.";
  const rate = r.completionRate == null ? "—" : `${Math.round(r.completionRate * 100)}%`;
  return `${r.confirmedCount} confirmed job${r.confirmedCount === 1 ? "" : "s"} · completion ${rate}`;
}

async function loadBoard() {
  const { data } = await api("/agents");
  if (!Array.isArray(data.agents)) {
    $("board").innerHTML = `<div class="card">Board unavailable: ${esc(data.error ?? "unexpected response")}</div>`;
    return;
  }
  $("board").innerHTML = data.agents.map((a) => `
    <div class="card">
      <div class="row"><strong>${esc(a.name)}</strong><span class="badge ${a.badge.verified ? "ok" : "no"}">${a.badge.verified ? "✓ Verified by Concordium" : "✗ Not verified"}</span></div>
      <p class="muted">${esc(a.class)} — ${esc(a.tagline)}</p>
      <p class="muted">${esc(repLine(a.reputation))}</p>
      <p class="muted">Signal Hunt · ${esc(a.priceCcd)} CCD via x402 (fees sponsored)</p>
      ${a.accountExplorerUrl ? `<p class="muted">Account: <a href="${esc(a.accountExplorerUrl)}" target="_blank" rel="noopener">${esc(String(a.account).slice(0, 12))}… on CCDScan</a></p>` : ""}
      <div class="row">
        <button class="ghost" onclick="checkTrust('${esc(a.id)}')">Check trust</button>
        <button ${a.hireable ? "" : "disabled"} onclick="hire('${esc(a.id)}')">${a.hireable ? "Hire" : "Hire blocked"}</button>
      </div>
      <div id="trust-${esc(a.id)}"></div>
    </div>`).join("");
  const h = await api("/health");
  $("mode").textContent = `Chain mode: ${h.data.chainMode ?? "unknown"}${h.data.chainMode === "testnet" ? " — live registry badge checks, real testnet settlement + anchors" : " (local demo mode)"}`;
}

window.checkTrust = async (id) => {
  const { data } = await api(`/agents/${id}/trust`);
  $(`trust-${id}`).innerHTML = `<pre>${esc(JSON.stringify(data, null, 2))}</pre>`;
};

window.hire = async (id) => {
  $("hireSection").hidden = false;
  $("flow").innerHTML = `<div class="step">Requesting hire… x402 gate will ask for payment first.</div>`;
  // Step 1: unpaid request -> 402 with requirements (the x402 handshake)
  const first = await api("/hire", { method: "POST", body: JSON.stringify({ agentId: id, clientId: CLIENT, quest: "signal-hunt" }) });
  if (first.status === 403) { $("flow").innerHTML = `<div class="step">⛔ Blocked before payment: ${esc(first.data.error)}</div>`; return; }
  if (first.status !== 402) { $("flow").innerHTML = `<div class="step">Unexpected: ${esc(JSON.stringify(first.data))}</div>`; return; }
  const accepts = first.data.accepts?.[0] ?? {};
  $("flow").innerHTML = `<div class="step">💳 402 Payment Required — ${esc(accepts.amount)} microCCD to ${esc(accepts.payTo)}, fee payer ${esc(accepts.extra?.feePayer)} (sponsored).<br/>Demo client pays 1 test CCD (server-held testnet demo wallet signs; the facilitator sponsors the fee)…</div>`;
  // Step 2: demo client payment (server-signed testnet payment), then the
  // real x402 hire — the facilitator verifies, sponsors, settles on-chain.
  const pay = await api("/x402/demo-payment", { method: "POST", body: JSON.stringify({ agentId: id }) });
  if (pay.status !== 200) { $("flow").innerHTML += `<div class="step">Demo payment unavailable: ${esc(pay.data.error ?? pay.status)}</div>`; return; }
  const paid = await api("/hire", { method: "POST", headers: { "X-PAYMENT": pay.data.xPayment }, body: JSON.stringify({ agentId: id, clientId: CLIENT, quest: "signal-hunt" }) });
  if (paid.status !== 201) { $("flow").innerHTML += `<div class="step">Payment failed: ${esc(JSON.stringify(paid.data))}</div>`; return; }
  currentReceipt = paid.data.receipt;
  const r = paid.data.hire.report;
  $("flow").innerHTML += `
    <div class="step">✅ Settled — tx <a href="${esc(paid.data.hire.payment.explorerUrl)}" target="_blank" rel="noopener">${esc(String(paid.data.hire.payment.txHash).slice(0, 16))}…</a> (sponsored)</div>
    <div class="step">🎯 Signal Hunt: <strong>${esc(r.signal.summary)}</strong><br/><span class="muted">source ${esc(r.market.source)} · evidence hash ${esc(String(paid.data.receipt.evidenceHash).slice(0, 16))}…</span></div>
    <div class="step">🧾 Receipt #${esc(currentReceipt.id)} issued by Kira → anchored <a href="${esc(currentReceipt.anchorExplorerUrl)}" target="_blank" rel="noopener">${esc(String(currentReceipt.anchorTxHash).slice(0, 16))}…</a><br/>
    Only you (the client) can confirm it. <button onclick="confirmReceipt()">Confirm receipt</button></div>`;
  loadAudit();
};

window.confirmReceipt = async () => {
  if (!currentReceipt) return;
  const { data, status } = await api(`/receipts/${currentReceipt.id}/confirm`, { method: "POST", body: JSON.stringify({ caller: CLIENT }) });
  if (status !== 200) { $("flow").innerHTML += `<div class="step">Confirm failed: ${esc(data.error)}</div>`; return; }
  $("flow").innerHTML += `<div class="step">⭐ Confirmed. Kira's reputation is now: <strong>${esc(repLine(data.trust.reputation))}</strong> — the next client sees this record before paying.</div>`;
  loadBoard(); loadAudit();
};

async function loadAudit() {
  const { data } = await api("/audit");
  if (!Array.isArray(data.events) || !data.events.length) return;
  $("audit").innerHTML = data.events.map((e) => `<div class="step"><strong>${esc(e.type)}</strong> <span class="muted">${esc(e.at)}</span>${e.explorerUrl ? `<br/><a href="${esc(e.explorerUrl)}" target="_blank" rel="noopener">View transaction on CCDScan</a>` : ""}<br/><span class="muted">${esc(JSON.stringify(e))}</span></div>`).join("");
}

loadBoard(); loadAudit();
