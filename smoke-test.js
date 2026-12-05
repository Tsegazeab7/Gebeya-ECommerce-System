// Smoke test for the E-Commerce Order Management API.
//
// Checks every endpoint and the main business rules against a RUNNING server
// (start it first with `npm start`, in another terminal). It creates its own test
// accounts and data, so run it against a freshly imported database; to reset
// afterwards, re-import database.sql and run `npm run seed-admin` again.
//
//   npm run smoke-test

const BASE = process.env.API_BASE || "http://localhost:3000/api";
const ADMIN = { username: "admin", password: "Admin@12345" };
const run = Date.now().toString(36); // keeps test usernames unique between runs

let passed = 0;
let failed = 0;
const samples = {};

async function call(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

function check(label, condition, detail) {
  if (condition) {
    passed++;
    console.log("  PASS  " + label);
  } else {
    failed++;
    console.log("  FAIL  " + label + (detail ? "  ->  " + detail : ""));
  }
}

function expectStatus(label, res, status) {
  check(label, res.status === status, "expected " + status + ", got " + res.status + " " + JSON.stringify(res.data));
}

// Remembers a real response so the documentation can show genuine sample output.
function sample(name, res) {
  samples[name] = { status: res.status, body: res.data };
}

function login(username, password) {
  return call("POST", "/auth?action=login", { body: { username, password } });
}

// Registers a fresh account and logs it in; returns { token, user, username }.
async function newAccount(prefix) {
  const username = prefix + "_" + run;
  const reg = await call("POST", "/auth?action=register", {
    body: { username, email: username + "@test.com", password: "password123" },
  });
  expectStatus("register " + username, reg, 201);
  const res = await login(username, "password123");
  return { token: res.data.token, user: res.data.user, username };
}

// ---- Checks shared by every project: accounts, admin user management, password, logout ----

async function checkAuthBasics(expectedRole) {
  const acct = await newAccount("viewer");
  expectStatus("duplicate username rejected", await call("POST", "/auth?action=register", { body: { username: acct.username, email: "dup" + run + "@test.com", password: "password123" } }), 409);
  expectStatus("duplicate email rejected", await call("POST", "/auth?action=register", { body: { username: "other" + run, email: acct.username + "@test.com", password: "password123" } }), 409);
  expectStatus("short password rejected", await call("POST", "/auth?action=register", { body: { username: "s" + run, email: "s" + run + "@t.com", password: "short" } }), 400);
  expectStatus("bad email rejected", await call("POST", "/auth?action=register", { body: { username: "b" + run, email: "nope", password: "password123" } }), 400);
  expectStatus("missing fields rejected", await call("POST", "/auth?action=register", { body: { username: "m" + run } }), 400);
  expectStatus("wrong password is 401", await login(acct.username, "wrongpass"), 401);
  const lg = await login(acct.username, "password123");
  sample("login", lg);
  check("login returns a token and the user's role (" + expectedRole + ")", lg.status === 200 && typeof lg.data.token === "string" && lg.data.user.role === expectedRole, JSON.stringify(lg.data));
  const prof = await call("GET", "/auth?action=profile", { token: acct.token });
  expectStatus("profile with token", prof, 200);
  sample("profile", prof);
  expectStatus("profile without token is 401", await call("GET", "/auth?action=profile"), 401);
  expectStatus("a made-up token is 401", await call("GET", "/auth?action=profile", { token: "not-a-real-token" }), 401);
  return acct;
}

// users list/detail/suspend/activate — and the admin account staying out of reach
async function checkAdminUsers(adminToken, adminId, acct) {
  const users = await call("GET", "/users", { token: adminToken });
  expectStatus("GET /users", users, 200);
  sample("users_list", users);
  check("admin account is not in the user list", Array.isArray(users.data) && users.data.every((u) => u.role !== "admin"));
  check("list contains the test account", users.data.some((u) => u.username === acct.username));
  expectStatus("non-admin cannot list users (403)", await call("GET", "/users", { token: acct.token }), 403);
  expectStatus("no token cannot list users (401)", await call("GET", "/users"), 401);
  expectStatus("GET /users?id=", await call("GET", "/users?id=" + acct.user.id, { token: adminToken }), 200);
  expectStatus("viewing the admin through /users is 404", await call("GET", "/users?id=" + adminId, { token: adminToken }), 404);
  expectStatus("suspending the admin is 404", await call("PUT", "/users?id=" + adminId + "&action=suspend", { token: adminToken }), 404);
  expectStatus("suspend user", await call("PUT", "/users?id=" + acct.user.id + "&action=suspend", { token: adminToken }), 200);
  expectStatus("suspended user cannot log in (403)", await login(acct.username, "password123"), 403);
  expectStatus("suspended user's existing token is rejected (403)", await call("GET", "/auth?action=profile", { token: acct.token }), 403);
  expectStatus("activate user", await call("PUT", "/users?id=" + acct.user.id + "&action=activate", { token: adminToken }), 200);
  const back = await login(acct.username, "password123");
  expectStatus("activated user can log in again", back, 200);
  acct.token = back.data.token;
  expectStatus("suspending a missing user is 404", await call("PUT", "/users?id=999999&action=suspend", { token: adminToken }), 404);
}

async function checkPasswordAndLogout() {
  const fresh = await newAccount("pw");
  expectStatus("wrong current password is 401", await call("PUT", "/auth?action=change-password", { token: fresh.token, body: { current_password: "nope", new_password: "newpassword1" } }), 401);
  expectStatus("short new password is 400", await call("PUT", "/auth?action=change-password", { token: fresh.token, body: { current_password: "password123", new_password: "short" } }), 400);
  expectStatus("change password", await call("PUT", "/auth?action=change-password", { token: fresh.token, body: { current_password: "password123", new_password: "newpassword1" } }), 200);
  expectStatus("login with the new password", await login(fresh.username, "newpassword1"), 200);
  expectStatus("the old password no longer works", await login(fresh.username, "password123"), 401);
  expectStatus("logout", await call("POST", "/auth?action=logout", { token: fresh.token }), 200);
  expectStatus("the token is dead after logout (401)", await call("GET", "/auth?action=profile", { token: fresh.token }), 401);
}

async function adminLoginToken() {
  const res = await login(ADMIN.username, ADMIN.password);
  expectStatus("admin login", res, 200);
  return { token: res.data.token, id: res.data.user.id };
}

async function main() {
  console.log("E-Commerce Order Management API smoke test\n");
  const admin = await adminLoginToken();
  const at = admin.token;

  console.log("Public endpoints");
  const cats = await call("GET", "/categories");
  expectStatus("GET /categories", cats, 200);
  sample("categories", cats);
  const list = await call("GET", "/products");
  expectStatus("GET /products", list, 200);
  check("list has data/page/limit/total", Array.isArray(list.data.data) && list.data.total > 0 && list.data.limit === 10);
  check("price and stock_quantity are numbers; category_name is included", typeof list.data.data[0].price === "number" && typeof list.data.data[0].stock_quantity === "number" && list.data.data[0].category_name);
  sample("products_list", list);
  const p0 = list.data.data[0];
  const detail = await call("GET", "/products?id=" + p0.product_id);
  expectStatus("GET /products?id=", detail, 200);
  sample("product_detail", detail);
  expectStatus("missing product is 404", await call("GET", "/products?id=999999"), 404);
  const found = await call("GET", "/products?name=" + encodeURIComponent(p0.product_name.split(" ")[0]));
  check("name search finds the product", found.status === 200 && found.data.data.some((p) => p.product_id === p0.product_id));
  const byCat = await call("GET", "/products?category=" + encodeURIComponent(p0.category_name));
  check("category filter works", byCat.status === 200 && byCat.data.data.length > 0 && byCat.data.data.every((p) => p.category_name === p0.category_name));
  const range = await call("GET", "/products?min_price=15&max_price=30");
  check("price range filter works", range.status === 200 && range.data.data.length > 0 && range.data.data.every((p) => p.price >= 15 && p.price <= 30));
  const byPrice = await call("GET", "/products?sort_by=price");
  check("sort_by=price is ascending", byPrice.status === 200 && byPrice.data.data.every((p, i, a) => i === 0 || a[i - 1].price <= p.price));
  check("pagination limit respected", (await call("GET", "/products?page=1&limit=2")).data.data.length <= 2);

  console.log("\nAccounts");
  const c1 = await checkAuthBasics("customer");
  const c2 = await newAccount("cust2");

  console.log("\nAdmin: categories and products");
  expectStatus("customer cannot add a category (403)", await call("POST", "/categories", { token: c1.token, body: { category_name: "X" } }), 403);
  const cat = await call("POST", "/categories", { token: at, body: { category_name: "Smoke Cat " + run } });
  expectStatus("POST /categories", cat, 201);
  expectStatus("duplicate category is 409", await call("POST", "/categories", { token: at, body: { category_name: "Smoke Cat " + run } }), 409);
  const pb = (name, price, stock) => ({ product_name: name, description: "Smoke", price, stock_quantity: stock, category_id: cat.data.id });
  expectStatus("customer cannot create a product (403)", await call("POST", "/products", { token: c1.token, body: pb("X", 1, 1) }), 403);
  expectStatus("missing fields is 400", await call("POST", "/products", { token: at, body: { product_name: "X" } }), 400);
  expectStatus("negative price is 400", await call("POST", "/products", { token: at, body: pb("X", -1, 1) }), 400);
  expectStatus("negative stock is 400", await call("POST", "/products", { token: at, body: pb("X", 1, -1) }), 400);
  expectStatus("bad category_id is 400", await call("POST", "/products", { token: at, body: { ...pb("X", 1, 1), category_id: 99999 } }), 400);
  const A = await call("POST", "/products", { token: at, body: pb("Prod A " + run, 10, 5) });
  const B = await call("POST", "/products", { token: at, body: pb("Prod B " + run, 20, 2) });
  const P = await call("POST", "/products", { token: at, body: pb("Prod P " + run, 15.99, 10) });
  expectStatus("POST /products (A)", A, 201);
  expectStatus("POST /products (B)", B, 201);
  expectStatus("POST /products (P, price 15.99)", P, 201);
  sample("product_create", A);
  const stock = async (id) => (await call("GET", "/products?id=" + id)).data.stock_quantity;
  expectStatus("PUT /products?id=", await call("PUT", "/products?id=" + P.data.id, { token: at, body: pb("Prod P " + run, 15.99, 10) }), 200);

  console.log("\nPlacing orders (A: price 10 stock 5, B: price 20 stock 2)");
  const items = (...pairs) => ({ items: pairs.map(([product_id, quantity]) => ({ product_id, quantity })) });
  expectStatus("ordering without login is 401", await call("POST", "/orders", { body: items([A.data.id, 1]) }), 401);
  expectStatus("empty items is 400", await call("POST", "/orders", { token: c1.token, body: { items: [] } }), 400);
  expectStatus("no items key is 400", await call("POST", "/orders", { token: c1.token, body: {} }), 400);
  expectStatus("quantity 0 is 400", await call("POST", "/orders", { token: c1.token, body: items([A.data.id, 0]) }), 400);
  expectStatus("a missing product is 404", await call("POST", "/orders", { token: c1.token, body: items([999999, 1]) }), 404);
  const o1 = await call("POST", "/orders", { token: c1.token, body: items([A.data.id, 2], [B.data.id, 1]) });
  expectStatus("customer 1 orders 2xA + 1xB", o1, 201);
  sample("order_create", o1);
  check("total_amount is the NUMBER 40", o1.data.total_amount === 40, JSON.stringify(o1.data));
  check("stock dropped: A 5->3, B 2->1", (await stock(A.data.id)) === 3 && (await stock(B.data.id)) === 1);
  const priced = await call("POST", "/orders", { token: c2.token, body: items([P.data.id, 3]) });
  check("3 x 15.99 is exactly the number 47.97", priced.status === 201 && priced.data.total_amount === 47.97, JSON.stringify(priced.data));

  console.log("\nAtomic rollback (real transaction)");
  const bad = await call("POST", "/orders", { token: c1.token, body: items([A.data.id, 1], [B.data.id, 5]) });
  expectStatus("an order where the 2nd item lacks stock is rejected (400)", bad, 400);
  check("...and the 1st item's stock was NOT deducted (A still 3, B still 1)", (await stock(A.data.id)) === 3 && (await stock(B.data.id)) === 1);
  const bad2 = await call("POST", "/orders", { token: c1.token, body: items([A.data.id, 1], [999999, 1]) });
  expectStatus("an order containing a missing product is rejected (404)", bad2, 404);
  check("...and A's stock is still 3", (await stock(A.data.id)) === 3);
  const countBefore = (await call("GET", "/orders", { token: c1.token })).data.length;
  check("failed orders left no order rows behind", countBefore === 1, "customer 1 has " + countBefore + " orders");

  console.log("\nOverselling protection");
  const dupItems = await call("POST", "/products", { token: at, body: pb("Prod D " + run, 5, 1) });
  const dupOrder = await call("POST", "/orders", { token: c1.token, body: items([dupItems.data.id, 1], [dupItems.data.id, 1]) });
  expectStatus("the same product listed twice (1+1) against stock 1 is rejected (400)", dupOrder, 400);
  check("...and stock never goes negative", (await stock(dupItems.data.id)) >= 0, "stock is " + (await stock(dupItems.data.id)));

  const last = await call("POST", "/products", { token: at, body: pb("Prod LAST " + run, 7, 1) });
  const racers = await Promise.all([c1, c2, { token: at }].map((u) => call("POST", "/orders", { token: u.token, body: items([last.data.id, 1]) })));
  const wins = racers.filter((r) => r.status === 201).length;
  check("3 customers racing for the last unit: exactly ONE order succeeds", wins === 1, racers.map((r) => r.status).join(","));
  check("...the others get 400, none get a server error", racers.filter((r) => r.status === 400).length === 2, racers.map((r) => r.status).join(","));
  check("...and stock is exactly 0", (await stock(last.data.id)) === 0);

  const X = await call("POST", "/products", { token: at, body: pb("Prod X " + run, 3, 1000) });
  const Y = await call("POST", "/products", { token: at, body: pb("Prod Y " + run, 4, 1000) });
  const tasks = [];
  for (let i = 0; i < 12; i++) {
    const order = i % 2 === 0 ? items([X.data.id, 1], [Y.data.id, 1]) : items([Y.data.id, 1], [X.data.id, 1]);
    tasks.push(call("POST", "/orders", { token: i % 3 === 0 ? c1.token : i % 3 === 1 ? c2.token : at, body: order }));
  }
  const results = await Promise.all(tasks);
  const codes = results.map((r) => r.status);
  check("12 concurrent orders locking X and Y in opposite orders: none fail (no deadlocks)", codes.every((c) => c === 201), codes.join(","));
  check("...and stock for X and Y both dropped by exactly the number of successful orders", (await stock(X.data.id)) === 1000 - codes.filter((c) => c === 201).length && (await stock(Y.data.id)) === 1000 - codes.filter((c) => c === 201).length);

  console.log("\nOrder history and detail");
  const mine = await call("GET", "/orders", { token: c1.token });
  expectStatus("GET /orders as customer", mine, 200);
  sample("orders_list", mine);
  check("customer sees only their own", mine.data.every((o) => o.user_id === c1.user.id));
  check("total_amount is a number and order_date a string", typeof mine.data[0].total_amount === "number" && typeof mine.data[0].order_date === "string");
  const one = await call("GET", "/orders?id=" + o1.data.id, { token: c1.token });
  expectStatus("GET /orders?id=", one, 200);
  sample("order_detail", one);
  check("detail has status pending and 2 line items with product_name, quantity, numeric unit_price", one.data.status === "pending" && one.data.items.length === 2 && one.data.items.every((i) => i.product_name && typeof i.quantity === "number" && typeof i.unit_price === "number"), JSON.stringify(one.data));
  expectStatus("another customer cannot view it (403)", await call("GET", "/orders?id=" + o1.data.id, { token: c2.token }), 403);
  expectStatus("a missing order is 404", await call("GET", "/orders?id=999999", { token: c1.token }), 404);
  check("admin sees all orders", (await call("GET", "/orders", { token: at })).data.length > mine.data.length);

  console.log("\nHistorical prices");
  expectStatus("admin raises product A's price to 99", await call("PUT", "/products?id=" + A.data.id, { token: at, body: pb("Prod A " + run, 99, 3) }), 200);
  const still = await call("GET", "/orders?id=" + o1.data.id, { token: c1.token });
  check("the existing order still shows unit_price 10 and total 40", still.data.total_amount === 40 && still.data.items.find((i) => i.product_id === A.data.id).unit_price === 10);
  expectStatus("restore A's price to 10", await call("PUT", "/products?id=" + A.data.id, { token: at, body: pb("Prod A " + run, 10, 3) }), 200);

  console.log("\nCancelling and status changes");
  expectStatus("another customer cannot cancel it (403)", await call("PUT", "/orders?id=" + o1.data.id + "&action=cancel", { token: c2.token }), 403);
  expectStatus("owner cancels the pending order", await call("PUT", "/orders?id=" + o1.data.id + "&action=cancel", { token: c1.token }), 200);
  check("stock restored: A 3->5, B 1->2", (await stock(A.data.id)) === 5 && (await stock(B.data.id)) === 2);
  expectStatus("cancelling twice is 400", await call("PUT", "/orders?id=" + o1.data.id + "&action=cancel", { token: c1.token }), 400);
  check("stock was not restored a second time", (await stock(A.data.id)) === 5);
  const o2 = await call("POST", "/orders", { token: c1.token, body: items([A.data.id, 2]) });
  expectStatus("a second order for 2xA", o2, 201);
  expectStatus("customer cannot update status (403)", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: c1.token, body: { status: "shipped" } }), 403);
  expectStatus("an invalid status is 400", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: at, body: { status: "teleported" } }), 400);
  expectStatus("'pending' is not an allowed admin status (400)", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: at, body: { status: "pending" } }), 400);
  expectStatus("a missing order is 404", await call("PUT", "/orders?id=999999&action=update-status", { token: at, body: { status: "shipped" } }), 404);
  expectStatus("admin marks it processing", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: at, body: { status: "processing" } }), 200);
  expectStatus("admin marks it shipped", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: at, body: { status: "shipped" } }), 200);
  check("a non-cancel status change leaves stock alone (A is 3)", (await stock(A.data.id)) === 3);
  expectStatus("the customer can no longer cancel a shipped order (400)", await call("PUT", "/orders?id=" + o2.data.id + "&action=cancel", { token: c1.token }), 400);
  expectStatus("admin can still cancel it through update-status", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: at, body: { status: "cancelled" } }), 200);
  check("...which restores stock (A back to 5)", (await stock(A.data.id)) === 5);
  expectStatus("a cancelled order can't be cancelled again by admin (400)", await call("PUT", "/orders?id=" + o2.data.id + "&action=update-status", { token: at, body: { status: "cancelled" } }), 400);
  check("...and stock is not restored twice", (await stock(A.data.id)) === 5);

  console.log("\nAdmin: users and statistics");
  await checkAdminUsers(at, admin.id, c1);
  const stats = await call("GET", "/statistics", { token: at });
  expectStatus("GET /statistics", stats, 200);
  sample("statistics", stats);
  check("statistics counts are numbers", ["total_customers", "total_products", "total_orders", "total_revenue"].every((k) => typeof stats.data[k] === "number"), JSON.stringify(stats.data));
  expectStatus("customer cannot read statistics (403)", await call("GET", "/statistics", { token: c1.token }), 403);

  console.log("\nPassword change and logout");
  await checkPasswordAndLogout();
}

main()
  .then(() => {
    console.log("\n" + passed + " passed, " + failed + " failed");
    if (process.env.SAVE_SAMPLES) require("fs").writeFileSync(process.env.SAVE_SAMPLES, JSON.stringify(samples, null, 2));
    process.exit(failed ? 1 : 0);
  })
  .catch((err) => {
    console.error("Test run crashed:", err.message);
    process.exit(1);
  });
