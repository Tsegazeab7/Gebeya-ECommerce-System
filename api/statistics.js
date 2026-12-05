const db = require("./db");
const { sendJson, requireAdmin } = require("./helpers");

async function getStatistics(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const [[{ total: totalCustomers }]] = await db.query("SELECT COUNT(*) AS total FROM users WHERE role = 'customer'");
  const [[{ total: totalProducts }]] = await db.query("SELECT COUNT(*) AS total FROM products");
  const [[{ total: totalOrders }]] = await db.query("SELECT COUNT(*) AS total FROM orders");
  // Revenue counts every non-cancelled order's total_amount — pending orders are included
  // since stock is already committed for them. Change the WHERE clause below if you'd
  // rather count only 'delivered' orders as realized revenue.
  const [[{ revenue }]] = await db.query(
    "SELECT COALESCE(SUM(total_amount), 0) AS revenue FROM orders WHERE status != 'cancelled'"
  );

  sendJson(res, 200, {
    total_customers: totalCustomers,
    total_products: totalProducts,
    total_orders: totalOrders,
    total_revenue: Number(revenue),
  });
}

// ---- Dispatcher ----
async function handleStatistics(req, res) {
  if (req.method === "GET") {
    await getStatistics(req, res);
  } else {
    sendJson(res, 405, { error: "Method not allowed" });
  }
}

module.exports = { handleStatistics };
