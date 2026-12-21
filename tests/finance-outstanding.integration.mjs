import assert from "node:assert/strict";
import test from "node:test";
import cookieParser from "cookie-parser";
import express from "express";
import mongoose from "mongoose";
import { errorHandler } from "../middleware/errorMiddleware.js";
import Invoice from "../models/invoiceModel.js";
import User from "../models/userModel.js";
import invoiceRoutes from "../routes/invoiceRoutes.js";
import paymentRoutes from "../routes/paymentRoutes.js";
import { testSessionCookies } from "./helpers/sessionCookie.mjs";

const uri = process.env.FINANCE_OUTSTANDING_TEST_URI;

test("finance outstanding client balances on a disposable replica set", { skip: !uri, timeout: 60000 }, async (t) => {
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/megadie_finance_outstanding_test(?:\?|$)/);
  process.env.NODE_ENV = "production";
  process.env.JWT_SECRET = "isolated-finance-outstanding-test";
  await mongoose.connect(uri, { autoCreate: false, autoIndex: false });
  let server;
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  await mongoose.connection.dropDatabase();

  const makeUser = (name, extra = {}) => User.create({
    name, email: `${name}@test.invalid`, phoneNumber: name,
    password: "test-password", approvalStatus: "Approved", ...extra,
  });
  const [admin, alpha, beta, paidClient, unapproved, worker] = await Promise.all([
    makeUser("Admin", { isAdmin: true }),
    makeUser("Alpha"),
    makeUser("Beta"),
    makeUser("Paid"),
    makeUser("Unapproved", { approvalStatus: "Rejected" }),
    makeUser("Worker", { isWorker: true }),
  ]);
  const cookies = testSessionCookies();
  const adminCookie = await cookies(admin);
  const app = express();
  app.use(express.json(), cookieParser());
  app.use("/invoices", invoiceRoutes, errorHandler);
  app.use("/payments", paymentRoutes, errorHandler);
  server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });

  async function request(path, { cookie = adminCookie, method = "GET", body } = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { ...(cookie && { Cookie: cookie }), "Content-Type": "application/json" },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  async function read(path) {
    const result = await request(path);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  }
  async function pay(invoice, amount) {
    const result = await request(`/payments/from-invoice/${invoice._id}`, {
      method: "POST", body: { amount, paymentMethod: "Cash", receivedBy: "Company Account" },
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.data;
  }
  const overdue = (days) => new Date(Date.now() - days * 86400000);
  const future = new Date(Date.now() + 30 * 86400000);
  const makeInvoice = (customer, amountMinor, dueDate, extra = {}) => Invoice.create({
    user: customer._id, source: "Manual", amountMinor, dueDate,
    invoiceItems: [{ description: "Test goods", qty: 1, unitPriceMinor: amountMinor, lineTotalMinor: amountMinor }],
    ...extra,
  });
  const overviewPath = "/invoices/outstanding-clients";
  const rowFor = (overview, customer) => overview.rows.find((row) => row.userId === String(customer._id));

  const older = await makeInvoice(alpha, 10005, overdue(30));
  await makeInvoice(alpha, 4000, future, { source: "Order", order: new mongoose.Types.ObjectId(), invoiceItems: [] });
  const later = await makeInvoice(beta, 2500, overdue(5));
  await makeInvoice(alpha, 1500, overdue(50), { status: "Cancelled" });
  const paidInvoice = await makeInvoice(paidClient, 1000, overdue(3));
  await pay(paidInvoice, 10);
  await makeInvoice(paidClient, 0, overdue(20));
  await makeInvoice(admin, 16200, future);
  await makeInvoice(unapproved, 200, overdue(10));
  const firstPayment = await pay(older, 25);

  await t.test("access and grouping match the financial summary and invoice filter", async () => {
    assert.equal((await request(overviewPath, { cookie: "" })).status, 401);
    assert.equal((await request(overviewPath, { cookie: await cookies(alpha) })).status, 403);
    assert.equal((await request(overviewPath, { cookie: await cookies(worker) })).status, 403);
    const overview = await read(overviewPath);
    const summary = await read("/invoices/summary");
    for (const key of ["unpaidTotalMinor", "overdueTotalMinor", "unpaidCount", "overdueCount", "currency", "minorUnitFactor"]) {
      assert.equal(overview[key], summary[key], key);
    }
    assert.equal(overview.clientCount, 3);
    assert.equal(overview.otherAccountCount, 1);
    assert.equal(overview.rows.length, 4);
    assert.equal(overview.unpaidTotalMinor, 30405);
    assert.equal(overview.overdueTotalMinor, 10205);
    const row = rowFor(overview, alpha);
    assert.equal(row.unpaidTotalMinor, 11505);
    assert.equal(row.overdueTotalMinor, 7505);
    assert.equal(row.unpaidCount, 2);
    assert.equal(row.overdueCount, 1);
    assert.equal(row.oldestOverdueDate, older.dueDate.toISOString());
    assert.equal(rowFor(overview, admin).customer.isAdmin, true);
    assert.equal(rowFor(overview, admin).oldestOverdueDate, null);
    assert.equal(rowFor(overview, unapproved).customer.approvalStatus, "Rejected");
    assert.equal(rowFor(overview, paidClient), undefined);
    assert.equal(Object.hasOwn(row.customer, "password"), false);
    const invoices = await read(`/invoices?user=${alpha._id}&unpaid=true`);
    assert.equal(invoices.data.length, 2);
    assert.equal(invoices.data.reduce((total, invoice) => total + invoice.balanceDueMinor, 0), row.unpaidTotalMinor);
  });

  await t.test("payment, reversal, cancellation and reissue follow the recorded balances", async () => {
    await pay(later, 25);
    assert.equal(rowFor(await read(overviewPath), beta), undefined);
    const reversal = await request(`/payments/${firstPayment._id}`, { method: "DELETE" });
    assert.equal(reversal.status, 200);
    assert.equal(rowFor(await read(overviewPath), alpha).unpaidTotalMinor, 14005);
    const cancel = await request(`/invoices/${older._id}`, { method: "PUT", body: { status: "Cancelled" } });
    assert.equal(cancel.status, 200);
    const cancelled = rowFor(await read(overviewPath), alpha);
    assert.equal(cancelled.unpaidTotalMinor, 4000);
    assert.equal(cancelled.oldestOverdueDate, null);
    const reissue = await request(`/invoices/${older._id}`, { method: "PUT", body: { status: "Issued", dueDate: future } });
    assert.equal(reissue.status, 200);
    const reissued = rowFor(await read(overviewPath), alpha);
    assert.equal(reissued.unpaidTotalMinor, 14005);
    assert.equal(reissued.overdueTotalMinor, 0);
  });

  await t.test("missing accounts stay visible and incompatible monetary formats fail clearly", async () => {
    const missingId = new mongoose.Types.ObjectId();
    await makeInvoice({ _id: missingId }, 50, future);
    const overview = await read(overviewPath);
    const missing = rowFor(overview, { _id: missingId });
    assert.equal(missing.customer, null);
    assert.equal(missing.unpaidTotalMinor, 50);
    assert.equal(overview.otherAccountCount, 2);
    await makeInvoice(alpha, 1000, future, { currency: "USD" });
    const incompatible = await request(overviewPath);
    assert.equal(incompatible.status, 409);
    assert.match(incompatible.body.message, /incompatible with the AED Finance summary/);
  });
});
