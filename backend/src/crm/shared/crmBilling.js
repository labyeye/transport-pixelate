// WhatsApp-credit bills (and, where cfg.invoices exists, plan invoices) for the CRM dashboard. One identical file per
// product backend; the product's side is utils/crmReportConfig. Every route takes the x-api-key guard:
//   app.use("/api/crm", require("./utils/crmBilling")(require("./utils/crmReportConfig"), tele.guard));
const express = require("express");
const { creditBillHtml } = require("./creditBillHtml");

module.exports = (cfg, guard) => {
  const router = express.Router();
  const h = (fn) => async (req, res) => {
    try {
      res.json({ success: true, ...(await fn(req)) });
    } catch (e) {
      const code = e.name === "CastError" ? 404 : e.statusCode || 500;
      res.status(code).json({ success: false, message: code === 404 ? "Not found" : e.message });
    }
  };
  router.get("/credit-bills", guard, h(async () => {
    const bills = await cfg.CreditTopup.find({ status: "paid" }).sort({ paidAt: -1 }).limit(500).lean();
    const to = await cfg.billTo(bills.map((b) => b[cfg.orgField]));
    return { bills: bills.map((b) => ({ ...b, company: to.get(String(b[cfg.orgField])) })) };
  }));
  router.get("/credit-bills/:id/html", guard, h(async (req) => {
    const t = await cfg.CreditTopup.findOne({ _id: req.params.id, status: "paid" }).lean();
    if (!t) throw Object.assign(new Error("Not found"), { statusCode: 404 });
    return { html: creditBillHtml(t, (await cfg.billTo([t[cfg.orgField]])).get(String(t[cfg.orgField])), cfg.product) };
  }));
  if (cfg.invoices)
    router.get("/invoices", guard, h(async (req) => ({
      invoices: (await cfg.invoices())
        .filter((i) => typeof req.query.status !== "string" || i.status === req.query.status)
        .sort((a, b) => new Date(b.issuedDate) - new Date(a.issuedDate)),
    })));
  return router;
};
