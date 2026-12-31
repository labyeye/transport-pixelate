// E-way bill rules and the NIC bulk-upload JSON (docs.ewaybillgst.gov.in, EWB JSON attributes 1.0.0621).
// This module never invents an e-way bill number: only the government portal issues one.
export const EWB_JSON_VERSION = "1.0.0621";
export const EWAY_LIMIT = 50_000; // invoice value above which an e-way bill is normally required
export const SUB_SUPPLY = {
  1: "Supply",
  2: "Import",
  3: "Export",
  4: "Job Work",
  5: "For Own Use",
  6: "Job Work Returns",
  7: "Sales Return",
  8: "Others",
  9: "SKD/CKD/Lots",
  10: "Line Sales",
  11: "Recipient Not Known",
  12: "Exhibition or Fairs",
};
export const DOC_KINDS = ["INV", "BIL", "BOE", "CHL", "OTH"];
export const UNITS =
  "BAG BAL BDL BKL BOU BOX BTL BUN CAN CBM CCM CMS CTN DOZ DRM GGK GMS GRS GYD KGS KLR KME LTR MLT MTR MTS NOS OTH PAC PCS PRS QTL ROL SET SQF SQM SQY TBS TGM THD TON TUB UGS UNT YDS".split(
    " ",
  );
export const STATE_CODES = [
  ...Array.from({ length: 37 }, (_, i) => i + 1).filter((c) => c !== 28),
  97,
  99,
];

const CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
/** Format plus the GSTIN check character, so a mistyped number is caught before it reaches the portal. */
export function validGstin(g) {
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][A-Z\d]Z[A-Z\d]$/.test(g ?? "")) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const x = CHARS.indexOf(g[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(x / 36) + (x % 36);
  }
  return CHARS[(36 - (sum % 36)) % 36] === g[14];
}

const r2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Same state: CGST + SGST, otherwise IGST. All amounts in rupees. */
export function taxTotals(c) {
  const intra = c.consignor?.stateCode === c.consignee?.stateCode;
  let taxable = 0,
    gst = 0,
    cess = 0;
  for (const i of c.items ?? []) {
    taxable += i.taxableAmount ?? 0;
    gst += ((i.taxableAmount ?? 0) * (i.gstRate ?? 0)) / 100;
    cess += ((i.taxableAmount ?? 0) * (i.cessRate ?? 0)) / 100;
  }
  const half = r2(gst / 2);
  const t = {
    taxable: r2(taxable),
    cgst: intra ? half : 0,
    sgst: intra ? half : 0,
    igst: intra ? 0 : r2(gst),
    cess: r2(cess),
    other: r2(c.otherCharges ?? 0),
  };
  return {
    ...t,
    total: r2(t.taxable + t.cgst + t.sgst + t.igst + t.cess + t.other),
  };
}

const IST_MS = 330 * 60_000;
const DAY_MS = 86_400_000;
export const validityDays = (km, odc) =>
  Math.max(1, Math.ceil((km || 0) / (odc ? 20 : 200)));

/**
 * Estimate only; the portal's own date always wins. One day per 200 km (20 km for over-dimensional cargo).
 * The first day runs to midnight (IST) of the day after generation.
 */
export function estimateValidUpto(generatedAt, km, odc = false) {
  const ist = +new Date(generatedAt) + IST_MS;
  const midnight = Math.floor(ist / DAY_MS) * DAY_MS;
  return new Date(midnight + (validityDays(km, odc) + 1) * DAY_MS - IST_MS - 60_000);
}

const ddmmyyyy = (d) => {
  const [y, m, day] = new Date(+new Date(d) + IST_MS)
    .toISOString()
    .slice(0, 10)
    .split("-");
  return `${day}/${m}/${y}`;
};
// The portal rejects anything beyond these characters in names and addresses.
const clean = (s, max) =>
  String(s ?? "")
    .replace(/[^\w\s@#\-/,&.]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** What still has to be filled in before the portal will accept this consignment. */
export function ewayIssues(c, orgGstin, now = Date.now()) {
  const out = [];
  if (!validGstin(orgGstin))
    out.push("Add your company's valid GSTIN in Settings");
  if (!c.invoice?.number) out.push("Invoice / document number is missing");
  if (!c.invoice?.date) out.push("Invoice / document date is missing");
  else {
    if (+new Date(c.invoice.date) > now) out.push("Invoice date is in the future");
    if (now - +new Date(c.invoice.date) > 180 * DAY_MS)
      out.push("Invoice is older than 180 days; the portal will refuse it");
  }
  if (c.invoice?.subSupplyType === 8 && !c.invoice?.subSupplyDesc)
    out.push("Describe the supply when the type is “Others”");
  for (const [who, p] of [
    ["Consignor", c.consignor],
    ["Consignee", c.consignee],
  ]) {
    if (!/^[1-9]\d{5}$/.test(p?.pincode ?? ""))
      out.push(`${who} PIN code is missing`);
    if (!p?.stateCode) out.push(`${who} state is missing`);
  }
  if (!(c.distanceKm >= 1 && c.distanceKm <= 4000))
    out.push("Distance must be between 1 and 4000 km");
  if (!c.items?.length) out.push("Add at least one item");
  c.items?.forEach((i, n) => {
    if (!/^(\d{4}|\d{6}|\d{8})$/.test(i.hsn ?? ""))
      out.push(`Item ${n + 1}: HSN code must have 4, 6 or 8 digits`);
    if (!(i.taxableAmount > 0)) out.push(`Item ${n + 1}: taxable value is missing`);
  });
  return out;
}

const party = (prefix, p) => ({
  [`${prefix}Gstin`]: p.gstin || "URP",
  [`${prefix}TrdName`]: clean(p.name, 100),
  [`${prefix}Addr1`]: clean(p.address, 120),
  [`${prefix}Addr2`]: "",
  [`${prefix}Place`]: clean(p.place, 50),
  [`${prefix}Pincode`]: Number(p.pincode),
  [`${prefix}StateCode`]: p.stateCode,
});

/** One entry of `billLists`. The transporter (this organization) is the one generating it. */
export function toNicBill(c, { gstin, name, vehicleNo }) {
  const t = taxTotals(c);
  const intra = c.consignor.stateCode === c.consignee.stateCode;
  return {
    userGstin: gstin,
    supplyType: c.invoice.supplyType ?? "O",
    subSupplyType: c.invoice.subSupplyType ?? 1,
    subSupplyDesc:
      c.invoice.subSupplyType === 8 ? clean(c.invoice.subSupplyDesc, 100) : "",
    docType: c.invoice.type ?? "INV",
    docNo: c.invoice.number,
    docDate: ddmmyyyy(c.invoice.date),
    transType: 1,
    ...party("from", c.consignor),
    actualFromStateCode: c.consignor.stateCode,
    ...party("to", c.consignee),
    actualToStateCode: c.consignee.stateCode,
    totalValue: t.taxable,
    cgstValue: t.cgst,
    sgstValue: t.sgst,
    igstValue: t.igst,
    cessValue: t.cess,
    TotNonAdvolVal: 0,
    OthValue: t.other,
    totInvValue: t.total,
    transMode: 1,
    transDistance: Math.round(c.distanceKm),
    transporterName: clean(name, 25),
    transporterId: gstin,
    transDocNo: c.lrNumber,
    transDocDate: ddmmyyyy(c.date),
    vehicleNo: vehicleNo ?? "",
    vehicleType: vehicleNo ? (c.overDimensional ? "O" : "R") : "",
    mainHsnCode: c.items[0].hsn,
    itemList: c.items.map((i, n) => ({
      itemNo: n + 1,
      productName: clean(i.name, 100),
      productDesc: clean(i.name, 100),
      hsnCode: i.hsn,
      quantity: i.quantity ?? 0,
      qtyUnit: i.unit ?? "NOS",
      taxableAmount: r2(i.taxableAmount),
      sgstRate: intra ? (i.gstRate ?? 0) / 2 : 0,
      cgstRate: intra ? (i.gstRate ?? 0) / 2 : 0,
      igstRate: intra ? 0 : (i.gstRate ?? 0),
      cessRate: i.cessRate ?? 0,
      cessNonAdvol: 0,
    })),
  };
}

/** NIC "vehicle update" (Part B) file. reason: 1 breakdown, 2 transshipment, 3 others, 4 first time. */
export const toNicVehicleUpdate = ({ gstin, ewbNo, vehicleNo, odc, place, stateCode, reason, remark }) => ({
  version: EWB_JSON_VERSION,
  userGstin: gstin,
  vehicleUpdts: [
    {
      ewbno: Number(ewbNo),
      transMode: 1,
      vehicleType: odc ? "O" : "R",
      vehicleNo,
      docNo: "",
      docDate: "",
      fromPlace: clean(place, 50),
      fromState: stateCode,
      reason,
      remark: clean(remark, 25),
    },
  ],
});
