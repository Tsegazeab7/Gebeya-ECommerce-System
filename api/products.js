const db = require("./db");
const { sendJson, getBody, requireAdmin } = require("./helpers");

async function categoryExists(categoryId) {
  const [rows] = await db.query("SELECT category_id FROM categories WHERE category_id = ?", [categoryId]);
  return rows.length > 0;
}

async function listProducts(req, res, query) {
  let where = "WHERE 1=1";
  const params = [];

  if (query.name) {
    where += " AND product_name LIKE ?";
    params.push("%" + query.name + "%");
  }
  if (query.category) {
    where += " AND category_name = ?";
    params.push(query.category);
  }
  if (query.min_price) {
    where += " AND price >= ?";
    params.push(query.min_price);
  }
  if (query.max_price) {
    where += " AND price <= ?";
    params.push(query.max_price);
  }

  let page = parseInt(query.page, 10) || 1;
  let limit = parseInt(query.limit, 10) || 10;
  if (page < 1) page = 1;
  if (limit < 1) limit = 10;
  const offset = (page - 1) * limit;

  // Only two safe sort options — avoids building ORDER BY from raw user input
  let sortColumn = "product_name";
  if (query.sort_by === "price") {
    sortColumn = "price";
  }

  const [countRows] = await db.query(
    `SELECT COUNT(*) AS total FROM products JOIN categories ON products.category_id = categories.category_id ${where}`,
    params
  );
  const total = countRows[0].total;

  const sql = `SELECT products.*, categories.category_name FROM products
               JOIN categories ON products.category_id = categories.category_id
               ${where}
               ORDER BY ${sortColumn} ASC
               LIMIT ${limit} OFFSET ${offset}`;
  const [rows] = await db.query(sql, params);

  sendJson(res, 200, { data: rows, page, limit, total });
}

async function getProduct(req, res, id) {
  const [rows] = await db.query(
    `SELECT products.*, categories.category_name FROM products
     JOIN categories ON products.category_id = categories.category_id
     WHERE products.product_id = ?`,
    [id]
  );
  if (!rows[0]) {
    return sendJson(res, 404, { error: "Product not found" });
  }
  sendJson(res, 200, rows[0]);
}

function validateProductBody(data) {
  if (!data || !data.product_name || data.price === undefined || data.stock_quantity === undefined || !data.category_id) {
    return "product_name, price, stock_quantity, and category_id are required";
  }
  if (Number(data.price) < 0) {
    return "price must not be negative";
  }
  if (Number(data.stock_quantity) < 0) {
    return "stock_quantity must not be negative";
  }
  return null;
}

async function createProduct(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const data = await getBody(req);
  const error = validateProductBody(data);
  if (error) {
    return sendJson(res, 400, { error });
  }
  if (!(await categoryExists(data.category_id))) {
    return sendJson(res, 400, { error: "category_id does not reference an existing category" });
  }

  const [result] = await db.query(
    "INSERT INTO products (product_name, description, price, stock_quantity, category_id) VALUES (?, ?, ?, ?, ?)",
    [data.product_name, data.description || null, data.price, data.stock_quantity, data.category_id]
  );
  sendJson(res, 201, { id: result.insertId, message: "Product created" });
}

async function updateProduct(req, res, id) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  const data = await getBody(req);
  const error = validateProductBody(data);
  if (error) {
    return sendJson(res, 400, { error });
  }
  if (!(await categoryExists(data.category_id))) {
    return sendJson(res, 400, { error: "category_id does not reference an existing category" });
  }

  await db.query(
    "UPDATE products SET product_name = ?, description = ?, price = ?, stock_quantity = ?, category_id = ? WHERE product_id = ?",
    [data.product_name, data.description || null, data.price, data.stock_quantity, data.category_id, id]
  );
  sendJson(res, 200, { message: "Product updated" });
}

async function deleteProduct(req, res, id) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;

  await db.query("DELETE FROM products WHERE product_id = ?", [id]);
  sendJson(res, 200, { message: "Product deleted" });
}

// ---- Dispatcher ----
async function handleProducts(req, res, query) {
  const method = req.method;
  const id = query.id;

  if (method === "GET" && id) {
    await getProduct(req, res, id);
  } else if (method === "GET") {
    await listProducts(req, res, query);
  } else if (method === "POST") {
    await createProduct(req, res);
  } else if (method === "PUT" && id) {
    await updateProduct(req, res, id);
  } else if (method === "DELETE" && id) {
    await deleteProduct(req, res, id);
  } else if (method === "PUT" || method === "DELETE") {
    sendJson(res, 400, { error: "id parameter is required, e.g. ?id=1" });
  } else {
    sendJson(res, 405, { error: "Method not allowed" });
  }
}

module.exports = { handleProducts, categoryExists };
