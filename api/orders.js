const pool = require("./db");
const { sendJson, getBody, requireAuth, requireAdmin } = require("./helpers");

const ADMIN_SETTABLE_STATUSES = ["processing", "shipped", "delivered", "cancelled"];

// GET orders — a customer sees only their own; an admin sees every order.
async function listOrders(req, res) {
  const user = await requireAuth(req, res);
  if (!user) return;

  let sql = `SELECT orders.*, users.username AS customer_username FROM orders
             JOIN users ON orders.user_id = users.user_id`;
  const params = [];

  if (user.role !== "admin") {
    sql += " WHERE orders.user_id = ?";
    params.push(user.user_id);
  }
  sql += " ORDER BY orders.order_date DESC";

  const [rows] = await pool.query(sql, params);
  sendJson(res, 200, rows);
}

// GET orders?id=1 — a customer may only view their own; an admin may view any.
// Includes the order's line items, since FR-U12/FR-A08 both ask for "items and total".
async function getOrder(req, res, id) {
  const user = await requireAuth(req, res);
  if (!user) return;

  const [orderRows] = await pool.query(
    `SELECT orders.*, users.username AS customer_username FROM orders
     JOIN users ON orders.user_id = users.user_id
     WHERE orders.order_id = ?`,
    [id]
  );
  const order = orderRows[0];
  if (!order) {
    return sendJson(res, 404, { error: "Order not found" });
  }
  if (user.role !== "admin" && order.user_id !== user.user_id) {
    return sendJson(res, 403, { error: "You can only view your own orders" });
  }

  const [items] = await pool.query(
    `SELECT order_items.product_id, products.product_name, order_items.quantity, order_items.unit_price
     FROM order_items
     JOIN products ON order_items.product_id = products.product_id
     WHERE order_items.order_id = ?`,
    [id]
  );
  order.items = items;

  sendJson(res, 200, order);
}

// POST orders — body: { items: [{ product_id, quantity }, ...] }
//
// This is the one place in this project (and the only place in this course's
// backends so far) that genuinely needs a database transaction: placing an order
// touches multiple products' stock at once, and if item 3 of 5 turns out to be
// out of stock, items 1 and 2 must not have already decremented their stock.
// Everything here either commits together or rolls back together.
async function createOrder(req, res) {
  const user = await requireAuth(req, res);
  if (!user) return;

  const data = await getBody(req);
  if (!data || !Array.isArray(data.items) || data.items.length === 0) {
    return sendJson(res, 400, { error: "items is required and must be a non-empty array of { product_id, quantity }" });
  }
  for (const item of data.items) {
    if (!item.product_id || !Number.isInteger(Number(item.quantity)) || Number(item.quantity) < 1) {
      return sendJson(res, 400, { error: "Each item needs a product_id and a whole-number quantity of at least 1" });
    }
  }

  // Merge a product listed more than once into a single line, so stock is checked
  // against the COMBINED quantity (otherwise two lines of 1 against stock 1 would both
  // pass and stock would go negative). Lines are also sorted by id so every order locks
  // rows in the same order — two orders that listed the same products in opposite orders
  // could otherwise each hold one row and wait on the other (a deadlock).
  const merged = new Map();
  for (const item of data.items) {
    const id = Number(item.product_id);
    merged.set(id, (merged.get(id) || 0) + Number(item.quantity));
  }
  const lines = [...merged.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([product_id, quantity]) => ({ product_id, quantity }));

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    // FOR UPDATE locks each product row for the rest of this transaction, so two
    // customers placing orders for the same product at the same moment can't both
    // read the same stock_quantity and both believe there's enough left.
    const lineItems = [];
    let totalAmount = 0;

    for (const item of lines) {
      const [productRows] = await connection.query(
        "SELECT product_id, price, stock_quantity FROM products WHERE product_id = ? FOR UPDATE",
        [item.product_id]
      );
      const product = productRows[0];
      if (!product) {
        await connection.rollback();
        return sendJson(res, 404, { error: `Product ${item.product_id} not found` });
      }
      if (product.stock_quantity < item.quantity) {
        await connection.rollback();
        return sendJson(res, 400, { error: `Not enough stock for product ${item.product_id}` });
      }

      // unit_price is captured now, not looked up again later — business rule 10.
      const unitPrice = Number(product.price);
      lineItems.push({ product_id: product.product_id, quantity: item.quantity, unit_price: unitPrice });
      totalAmount += unitPrice * item.quantity;
    }

    const [orderResult] = await connection.query(
      "INSERT INTO orders (user_id, status, total_amount) VALUES (?, 'pending', ?)",
      [user.user_id, totalAmount.toFixed(2)]
    );
    const orderId = orderResult.insertId;

    for (const line of lineItems) {
      await connection.query(
        "INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES (?, ?, ?, ?)",
        [orderId, line.product_id, line.quantity, line.unit_price]
      );
      await connection.query(
        "UPDATE products SET stock_quantity = stock_quantity - ? WHERE product_id = ?",
        [line.quantity, line.product_id]
      );
    }

    await connection.commit();
    sendJson(res, 201, { id: orderId, total_amount: Number(totalAmount.toFixed(2)), message: "Order placed" });
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

// Shared by both cancellation paths below — restores stock for every item on the
// order (business rule 12). Runs inside its own transaction for the same reason
// createOrder does: several products' stock changing together, all or nothing.
async function restoreStockAndCancel(orderId) {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();

    const [items] = await connection.query(
      "SELECT product_id, quantity FROM order_items WHERE order_id = ? ORDER BY product_id",
      [orderId]
    );
    for (const item of items) {
      await connection.query(
        "UPDATE products SET stock_quantity = stock_quantity + ? WHERE product_id = ?",
        [item.quantity, item.product_id]
      );
    }
    await connection.query("UPDATE orders SET status = 'cancelled' WHERE order_id = ?", [orderId]);

    await connection.commit();
  } catch (err) {
    await connection.rollback();
    throw err;
  } finally {
    connection.release();
  }
}

// PUT orders?id=1&action=cancel — customer cancels their own, only while still "pending"
async function cancelOrder(req, res, id) {
  const user = await requireAuth(req, res);
  if (!user) return;

  const [rows] = await pool.query("SELECT order_id, user_id, status FROM orders WHERE order_id = ?", [id]);
  const order = rows[0];
  if (!order) {
    return sendJson(res, 404, { error: "Order not found" });
  }
  if (user.role !== "admin" && order.user_id !== user.user_id) {
    return sendJson(res, 403, { error: "You can only cancel your own order" });
  }
  if (order.status !== "pending") {
    return sendJson(res, 400, { error: "Only a 'pending' order can be cancelled this way" });
  }

  await restoreStockAndCancel(id);
  sendJson(res, 200, { message: "Order cancelled" });
}

// PUT orders?id=1&action=update-status — admin only. Body: { status }
async function updateOrderStatus(req, res, id) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const data = await getBody(req);
  if (!data || !ADMIN_SETTABLE_STATUSES.includes(data.status)) {
    return sendJson(res, 400, { error: "status must be one of: " + ADMIN_SETTABLE_STATUSES.join(", ") });
  }

  const [rows] = await pool.query("SELECT order_id, status FROM orders WHERE order_id = ?", [id]);
  const order = rows[0];
  if (!order) {
    return sendJson(res, 404, { error: "Order not found" });
  }
  if (order.status === "cancelled") {
    return sendJson(res, 400, { error: "This order is already cancelled" });
  }

  if (data.status === "cancelled") {
    // Reuses the same stock-restoring path a customer's own cancellation uses.
    await restoreStockAndCancel(id);
  } else {
    await pool.query("UPDATE orders SET status = ? WHERE order_id = ?", [data.status, id]);
  }

  sendJson(res, 200, { message: "Order status updated" });
}

// ---- Dispatcher ----
async function handleOrders(req, res, query) {
  const method = req.method;
  const id = query.id;
  const action = query.action;

  if (method === "GET" && id) {
    await getOrder(req, res, id);
  } else if (method === "GET") {
    await listOrders(req, res);
  } else if (method === "POST") {
    await createOrder(req, res);
  } else if (method === "PUT" && id && action === "cancel") {
    await cancelOrder(req, res, id);
  } else if (method === "PUT" && id && action === "update-status") {
    await updateOrderStatus(req, res, id);
  } else {
    sendJson(res, 400, { error: "Invalid request" });
  }
}

module.exports = { handleOrders };
