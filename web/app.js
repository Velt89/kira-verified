const $ = (id) => document.getElementById(id);
const CLIENT = "demo-client";
let currentReceipt = null;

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
  $("board").innerHTML = data.agents.map((a) => `
    <div class="card">
      <div class="row"><strong>${a.name}</strong><span class="badge ${a.badge.verified ? "ok" : "no"}">${a.badge.verified ? "✓ Verified by Concordium" : "✗ Not verified"}</span></div>
      <p class="muted">${a.class} — ${a.tagline}</p>
      <p class="muted">${repLine(a.reputation)}</p>
      <p class="muted">Signal Hunt · ${a.priceCcd} CCD via x402 (fees sponsored)</p>
      <div class="row">
        <button class="ghost" onclick="checkTrust('${a.id}')">Check trust</button>
        <button ${a.hireable ? "" : "disabled"} onclick="hire('${a.id}')">${a.hireable ? "Hire" : "Hire blocked"}</button>
      </div>
      <div id="trust-${a.id}"></div>
    </div>`).join("");
  const h = await api("/health");
  $("mode").textContent = `Chain mode: ${h.data.chainMode}${h.data.chainMode === "demo" ? " (scaffold — real testnet anchors land Dec 7)" : ""}`;
}

window.checkTrust = async (id) => {
  const { data } = await api(`/agents/${id}/trust`);
  $(`trust-${id}`).innerHTML = `<pre>${JSON.stringify(data, null, 2)}</pre>`;
};

window.hire = async (id) => {
  $("hireSection").hidden = false;
  $("flow").innerHTML = `<div class="step">Requesting hire… x402 gate will ask for payment first.</div>`;
  // Step 1: unpaid request -> 402 with requirements (the x402 handshake)
  const first = await api("/hire", { method: "POST", body: JSON.stringify({ agentId: id, clientId: CLIENT, quest: "signal-hunt" }) });
  if (first.status === 403) { $("flow").innerHTML = `<div class="step">⛔ Blocked before payment: ${first.data.error}</div>`; return; }
  if (first.status !== 402) { $("flow").innerHTML = `<div class="step">Unexpected: ${JSON.stringify(first.data)}</div>`; return; }
  $("flow").innerHTML = `<div class="step">💳 402 Payment Required — ${JSON.stringify(first.data.accepts[0])}<br/>Paying via x402 (facilitator sponsors the fee)…</div>`;
  // Step 2: paid request (demo settlement until Dec 8 facilitator)
  const paid = await api("/hire", { method: "POST", headers: { "X-PAYMENT": "demo-paid" }, body: JSON.stringify({ agentId: id, clientId: CLIENT, quest: "signal-hunt" }) });
  if (paid.status !== 201) { $("flow").innerHTML += `<div class="step">Payment failed: ${JSON.stringify(paid.data)}</div>`; return; }
  currentReceipt = paid.data.receipt;
  const r = paid.data.hire.report;
  $("flow").innerHTML += `
    <div class="step">✅ Settled — tx <a href="${paid.data.hire.payment.explorerUrl}" target="_blank">${paid.data.hire.payment.txHash.slice(0, 16)}…</a> (sponsored)</div>
    <div class="step">🎯 Signal Hunt: <strong>${r.signal.summary}</strong><br/><span class="muted">source ${r.market.source} · evidence hash ${paid.data.receipt.evidenceHash.slice(0, 16)}…</span></div>
    <div class="step">🧾 Receipt #${currentReceipt.id} issued by Kira → anchored <a href="${currentReceipt.anchorExplorerUrl}" target="_blank">${currentReceipt.anchorTxHash.slice(0, 16)}…</a><br/>
    Only you (the client) can confirm it. <button onclick="confirmReceipt()">Confirm receipt</button></div>`;
  loadAudit();
};

window.confirmReceipt = async () => {
  const { data, status } = await api(`/receipts/${currentReceipt.id}/confirm`, { method: "POST", body: JSON.stringify({ caller: CLIENT }) });
  if (status !== 200) { $("flow").innerHTML += `<div class="step">Confirm failed: ${data.error}</div>`; return; }
  $("flow").innerHTML += `<div class="step">⭐ Confirmed. Kira's reputation is now: <strong>${repLine(data.trust.reputation)}</strong> — the next client sees this record before paying.</div>`;
  loadBoard(); loadAudit();
};

async function loadAudit() {
  const { data } = await api("/audit");
  if (!data.events.length) return;
  $("audit").innerHTML = data.events.map((e) => `<div class="step"><strong>${e.type}</strong> <span class="muted">${e.at}</span><br/><span class="muted">${JSON.stringify(e)}</span></div>`).join("");
}

loadBoard(); loadAudit();
