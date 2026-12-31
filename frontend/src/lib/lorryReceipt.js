import { escapeHtml as esc } from "./escapeHtml";
import { stateName } from "./gst";

const COPIES = ["Consignor copy", "Consignee copy", "Driver copy"];
const TERMS = { paid: "Paid", to_pay: "To pay", to_be_billed: "To be billed" };
const rs = (n) => `₹${Number(n ?? 0).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const date = (d) => (d ? new Date(d).toLocaleDateString("en-IN") : "—");

/** LR / bilty in three copies, one per page. Every value is escaped: names and addresses are typed by users. */
export function lorryReceiptHTML(c) {
  const t = c.transporter ?? {};
  const party = (title, p) => `<td><b>${title}</b><br>${esc(p.name)}<br>
    ${esc([p.address, p.place, p.pincode, stateName(p.stateCode)].filter(Boolean).join(", "))}<br>
    GSTIN: ${esc(p.gstin || "Unregistered")}<br>Phone: ${esc(p.phone || "—")}</td>`;
  const row = (l, v) => `<tr><td>${l}</td><td class="r">${v}</td></tr>`;
  const copy = (label) => `<section>
  <header><div><h1>${esc(t.name ?? "")}</h1>${esc(t.address ?? "")}<br>GSTIN: ${esc(t.gstNumber || "—")} &nbsp; Phone: ${esc(t.phone || "—")}</div>
  <div class="r"><b>LORRY RECEIPT</b><br>${label}<h2>${esc(c.lrNumber)}</h2>Date: ${date(c.date)}</div></header>
  <table><tr>${party("Consignor", c.consignor)}${party("Consignee", c.consignee)}</tr>
  <tr><td>Vehicle: <b>${esc(c.vehicle?.registrationNumber ?? "—")}</b><br>Driver: ${esc(c.driver ? `${c.driver.name}, ${c.driver.phone}` : "—")}</td>
  <td>Invoice: ${esc(c.invoice?.number || "—")} dated ${date(c.invoice?.date)}<br>E-way bill: <b>${esc(c.eway?.status === "active" ? c.eway.number : "—")}</b></td></tr></table>
  <table><tr><th>Goods</th><th>HSN</th><th>Quantity</th><th class="r">Value</th></tr>
  ${c.items.map((i) => `<tr><td>${esc(i.name)}</td><td>${esc(i.hsn || "—")}</td><td>${i.quantity != null ? esc(`${i.quantity} ${i.unit}`) : "—"}</td><td class="r">${rs(i.taxableAmount)}</td></tr>`).join("")}
  </table>
  <div class="two"><table>${row("Packages", esc(String(c.packages ?? "—")))}${row("Weight", c.weightKg ? `${Number(c.weightKg)} kg` : "—")}${row("Invoice value with tax", rs(c.totals?.total))}</table>
  <table>${row("Freight", rs(c.freight?.amount))}${row("Advance", rs(c.freight?.advance))}${row("Payment", TERMS[c.freight?.terms] ?? "—")}</table></div>
  ${c.notes ? `<p>Notes: ${esc(c.notes)}</p>` : ""}
  <footer><span>Received in good condition<br><br>Consignee's signature and stamp</span><span class="r">For ${esc(t.name ?? "")}<br><br>Authorised signatory</span></footer></section>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(c.lrNumber)}</title><style>
  body{font:13px/1.45 Arial,sans-serif;margin:0;color:#000}section{padding:24px;page-break-after:always}section:last-child{page-break-after:auto}
  header,footer,.two{display:flex;justify-content:space-between;gap:16px}h1{font-size:20px;margin:0}h2{margin:4px 0;font-size:18px}
  table{width:100%;border-collapse:collapse;margin-top:12px}td,th{border:1px solid #000;padding:6px;text-align:left;vertical-align:top}
  .r{text-align:right}footer{margin-top:48px}</style></head><body>${COPIES.map(copy).join("")}</body></html>`;
}
