const mysql = require('mysql2/promise');
// Disabled: loading sqlite3 at startup crashes on Render (GLIBC_2.38 not found).
// It is now loaded only inside ensureDatabase() when the local SQLite fallback is used.
// const sqlite3 = require('sqlite3').verbose();
const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const { hashPassword, isDefaultAdminPasswordHash } = require('./passwords');

const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT) || 3306,
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'food_ordering_db',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
};

const sqliteDbPath = process.env.SQLITE_DB_PATH
  ? path.resolve(process.env.SQLITE_DB_PATH)
  : path.join(__dirname, 'data', 'food-ordering-app.db');
fs.mkdirSync(path.dirname(sqliteDbPath), { recursive: true });

let pool = null;
let sqliteDb = null;
let postgresPool = null;

// SQLite uses one shared connection, so two requests must never have a
// transaction open at the same time. Every SQLite call waits its turn in this
// queue. Calls made inside a transaction (which already holds the queue) run
// straight away, so a transaction can still use the plain run/get/all helpers.
const sqliteLockContext = new AsyncLocalStorage();
let sqliteQueue = Promise.resolve();
function withSqliteLock(task) {
  if (sqliteLockContext.getStore()) return task();
  const result = sqliteQueue.then(() => sqliteLockContext.run(true, task));
  sqliteQueue = result.catch(() => {});
  return result;
}

function postgresSql(sql) {
  let parameterIndex = 0;
  return sql.replace(/\?/g, () => `$${++parameterIndex}`);
}

function postgresRun(client, sql, params = []) {
  const isInsertWithId = /^\s*INSERT\s+INTO\s+(?!"?(?:menu_schedule|monthly_invoice_orders|client_feedback_photos|diet_profiles|fitbit_connections|diet_health_keys|reminder_settings|app_settings)\b)/i.test(sql);
  const statement = isInsertWithId && !/\bRETURNING\b/i.test(sql)
    ? `${sql.trim().replace(/;$/, '')} RETURNING id`
    : sql;
  return client.query(postgresSql(statement), params).then((result) => ({
    id: result.rows[0] ? result.rows[0].id : null,
    changes: result.rowCount
  }));
}

async function ensureDatabase() {
  if (process.env.DATABASE_URL) {
    postgresPool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: true },
      max: 10
    });
    try {
      await postgresPool.query('SELECT 1');
      return 'postgres';
    } catch (error) {
      await postgresPool.end();
      postgresPool = null;
      throw new Error(`Unable to connect to Neon PostgreSQL: ${error.message}`);
    }
  }

  try {
    const connection = await mysql.createConnection({
      host: dbConfig.host,
      port: dbConfig.port,
      user: dbConfig.user,
      password: dbConfig.password,
    });

    await connection.query(`CREATE DATABASE IF NOT EXISTS \`${dbConfig.database}\``);
    await connection.end();

    pool = mysql.createPool(dbConfig);
    return 'mysql';
  } catch (error) {
    console.warn('MySQL not available; using local SQLite database instead.', error.message);
    const sqlite3 = require('sqlite3').verbose(); // loaded only for local SQLite fallback
    sqliteDb = new sqlite3.Database(sqliteDbPath);
    return 'sqlite';
  }
}

function sqliteRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    sqliteDb.run(sql, params, function (err) {
      if (err) {
        reject(err);
        return;
      }

      resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

function sqliteAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    sqliteDb.all(sql, params, (err, rows) => {
      if (err) {
        reject(err);
        return;
      }

      resolve(rows);
    });
  });
}

function sqliteGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    sqliteDb.get(sql, params, (err, row) => {
      if (err) {
        reject(err);
        return;
      }

      resolve(row || null);
    });
  });
}

async function run(sql, params = []) {
  if (postgresPool) {
    return postgresRun(postgresPool, sql, params);
  }
  if (sqliteDb) {
    return withSqliteLock(() => sqliteRun(sql, params));
  }

  const [result] = await pool.execute(sql, params);
  return { id: result.insertId, changes: result.affectedRows };
}

async function all(sql, params = []) {
  if (postgresPool) {
    const result = await postgresPool.query(postgresSql(sql), params);
    return result.rows;
  }
  if (sqliteDb) {
    return withSqliteLock(() => sqliteAll(sql, params));
  }

  const [rows] = await pool.execute(sql, params);
  return rows;
}

async function get(sql, params = []) {
  if (postgresPool) {
    const result = await postgresPool.query(postgresSql(sql), params);
    return result.rows[0] || null;
  }
  if (sqliteDb) {
    return withSqliteLock(() => sqliteGet(sql, params));
  }

  const rows = await all(sql, params);
  return rows[0] || null;
}

async function withTransaction(callback) {
  if (postgresPool) {
    const client = await postgresPool.connect();
    try {
      await client.query('BEGIN');
      const transaction = {
        run: (sql, params = []) => postgresRun(client, sql, params),
        all: async (sql, params = []) => (await client.query(postgresSql(sql), params)).rows,
        get: async (sql, params = []) => {
          const result = await client.query(postgresSql(sql), params);
          return result.rows[0] || null;
        }
      };
      const result = await callback(transaction);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
  if (sqliteDb) {
    return withSqliteLock(async () => {
      await sqliteRun('BEGIN IMMEDIATE');
      try {
        const result = await callback({ run: sqliteRun, get: sqliteGet, all: sqliteAll });
        await sqliteRun('COMMIT');
        return result;
      } catch (error) {
        await sqliteRun('ROLLBACK').catch(() => {});
        throw error;
      }
    });
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const transaction = {
      run: async (sql, params = []) => {
        const [result] = await connection.execute(sql, params);
        return { id: result.insertId, changes: result.affectedRows };
      },
      all: async (sql, params = []) => {
        const [rows] = await connection.execute(sql, params);
        return rows;
      },
      get: async (sql, params = []) => {
        const [rows] = await connection.execute(sql, params);
        return rows[0] || null;
      }
    };
    const result = await callback(transaction);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function initializeDatabase({ seedData = true, requireEmpty = false } = {}) {
  const mode = await ensureDatabase();

  if (mode === 'sqlite') {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        description TEXT,
        price DECIMAL(10,2) NOT NULL,
        category TEXT,
        image TEXT
      )
    `);

    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS menu_schedule (
        day_of_week INTEGER NOT NULL,
        menu_item_id INTEGER NOT NULL,
        PRIMARY KEY (day_of_week, menu_item_id),
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE
      )
    `);

    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_name TEXT NOT NULL,
        phone TEXT NOT NULL,
        address TEXT NOT NULL,
        note TEXT,
        status TEXT DEFAULT 'Pending',
        total DECIMAL(10,2) NOT NULL,
        payment_method TEXT NOT NULL DEFAULT 'cash',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        collected_at DATETIME
      )
    `);

    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS order_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        order_id INTEGER NOT NULL,
        menu_item_id INTEGER NOT NULL,
        quantity INTEGER NOT NULL,
        unit_price DECIMAL(10,2) NOT NULL,
        FOREIGN KEY (order_id) REFERENCES orders(id),
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
      )
    `);

    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        full_name TEXT NOT NULL,
        username TEXT NOT NULL UNIQUE,
        password TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'staff',
        email TEXT,
        session_version INTEGER NOT NULL DEFAULT 0,
        age INTEGER,
        weight DECIMAL(5,2),
        height DECIMAL(5,2),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else if (mode === 'postgres') {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        price DECIMAL(10,2) NOT NULL,
        category VARCHAR(100),
        image TEXT,
        stock_quantity INTEGER NOT NULL DEFAULT 0
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS menu_schedule (
        day_of_week INTEGER NOT NULL,
        menu_item_id BIGINT NOT NULL REFERENCES menu_items(id) ON DELETE CASCADE,
        PRIMARY KEY (day_of_week, menu_item_id)
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id BIGSERIAL PRIMARY KEY,
        customer_name VARCHAR(255) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        address TEXT NOT NULL,
        note TEXT,
        status VARCHAR(100) DEFAULT 'Pending',
        total DECIMAL(10,2) NOT NULL,
        payment_method VARCHAR(16) NOT NULL DEFAULT 'cash',
        user_id BIGINT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        collected_at TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS order_items (
        id BIGSERIAL PRIMARY KEY,
        order_id BIGINT NOT NULL REFERENCES orders(id),
        menu_item_id BIGINT NOT NULL REFERENCES menu_items(id),
        quantity INTEGER NOT NULL,
        unit_price DECIMAL(10,2) NOT NULL
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        full_name VARCHAR(255) NOT NULL,
        username VARCHAR(100) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        role VARCHAR(50) NOT NULL DEFAULT 'staff',
        email VARCHAR(255),
        session_version INTEGER NOT NULL DEFAULT 0,
        age INTEGER,
        weight DECIMAL(5,2),
        height DECIMAL(5,2),
        wallet_balance_cents BIGINT NOT NULL DEFAULT 0,
        monthly_account_enabled BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id BIGSERIAL PRIMARY KEY,
        menu_item_id BIGINT NOT NULL,
        quantity_change INTEGER NOT NULL,
        type VARCHAR(16) NOT NULL,
        order_id BIGINT,
        created_by BIGINT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE INDEX IF NOT EXISTS idx_stock_movements_item_created
      ON stock_movements (menu_item_id, created_at)
    `);
    await postgresPool.query(`
      CREATE INDEX IF NOT EXISTS idx_stock_movements_order ON stock_movements (order_id)
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS account_transactions (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL,
        amount_cents BIGINT NOT NULL,
        type VARCHAR(32) NOT NULL,
        order_id BIGINT,
        created_by BIGINT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE INDEX IF NOT EXISTS idx_account_transactions_user_created
      ON account_transactions (user_id, created_at)
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        description TEXT,
        price DECIMAL(10,2) NOT NULL,
        category VARCHAR(100),
        image TEXT
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS menu_schedule (
        day_of_week INT NOT NULL,
        menu_item_id INT NOT NULL,
        PRIMARY KEY (day_of_week, menu_item_id),
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id) ON DELETE CASCADE
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id INT AUTO_INCREMENT PRIMARY KEY,
        customer_name VARCHAR(255) NOT NULL,
        phone VARCHAR(50) NOT NULL,
        address TEXT NOT NULL,
        note TEXT,
        status VARCHAR(100) DEFAULT 'Pending',
        total DECIMAL(10,2) NOT NULL,
        payment_method VARCHAR(16) NOT NULL DEFAULT 'cash',
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        collected_at DATETIME NULL
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS order_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        order_id INT NOT NULL,
        menu_item_id INT NOT NULL,
        quantity INT NOT NULL,
        unit_price DECIMAL(10,2) NOT NULL,
        FOREIGN KEY (order_id) REFERENCES orders(id),
        FOREIGN KEY (menu_item_id) REFERENCES menu_items(id)
      )
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id INT AUTO_INCREMENT PRIMARY KEY,
        full_name VARCHAR(255) NOT NULL,
        username VARCHAR(100) NOT NULL UNIQUE,
        password VARCHAR(255) NOT NULL,
        role VARCHAR(50) NOT NULL DEFAULT 'staff',
        email VARCHAR(255),
        session_version INT NOT NULL DEFAULT 0,
        age INT,
        weight DECIMAL(5,2),
        height DECIMAL(5,2),
        wallet_balance_cents BIGINT NOT NULL DEFAULT 0,
        monthly_account_enabled TINYINT(1) NOT NULL DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS collected_at TIMESTAMP');
  } else if (sqliteDb) {
    const columns = await sqliteAll('PRAGMA table_info(orders)');
    if (!columns.some((column) => column.name === 'collected_at')) {
      await sqliteRun('ALTER TABLE orders ADD COLUMN collected_at DATETIME');
    }
  } else {
    const [columns] = await pool.query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'`,
      [dbConfig.database]
    );
    if (!columns.some((column) => column.COLUMN_NAME === 'collected_at')) {
      await pool.query('ALTER TABLE orders ADD COLUMN collected_at DATETIME NULL');
    }
  }
  if (!requireEmpty) {
    await run(
      `UPDATE orders
       SET collected_at = created_at
       WHERE status = 'Collected' AND collected_at IS NULL`
    );
  }

  if (postgresPool) {
    await postgresPool.query('ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS stock_quantity INTEGER NOT NULL DEFAULT 0');
  } else if (sqliteDb) {
    const columns = await sqliteAll('PRAGMA table_info(menu_items)');
    if (!columns.some((column) => column.name === 'stock_quantity')) {
      await sqliteRun('ALTER TABLE menu_items ADD COLUMN stock_quantity INTEGER NOT NULL DEFAULT 0');
    }
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        menu_item_id INTEGER NOT NULL,
        quantity_change INTEGER NOT NULL,
        type TEXT NOT NULL,
        order_id INTEGER,
        created_by INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else {
    const [rows] = await pool.query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'menu_items'`,
      [dbConfig.database]
    );
    if (!rows.some((column) => column.COLUMN_NAME === 'stock_quantity')) {
      await pool.query('ALTER TABLE menu_items ADD COLUMN stock_quantity INT NOT NULL DEFAULT 0');
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS stock_movements (
        id INT AUTO_INCREMENT PRIMARY KEY,
        menu_item_id INT NOT NULL,
        quantity_change INT NOT NULL,
        type VARCHAR(16) NOT NULL,
        order_id INT NULL,
        created_by INT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_stock_movements_item_created (menu_item_id, created_at),
        INDEX idx_stock_movements_order (order_id)
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS inventory_items (
        id BIGSERIAL PRIMARY KEY,
        name VARCHAR(100) NOT NULL UNIQUE,
        unit VARCHAR(20) NOT NULL,
        current_quantity DECIMAL(12,3) NOT NULL DEFAULT 0
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS inventory_movements (
        id BIGSERIAL PRIMARY KEY,
        inventory_item_id BIGINT NOT NULL REFERENCES inventory_items(id),
        movement_date DATE NOT NULL,
        quantity DECIMAL(12,3) NOT NULL,
        type VARCHAR(16) NOT NULL,
        created_by BIGINT,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_date
      ON inventory_movements (inventory_item_id, movement_date, id)
    `);
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS inventory_items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        unit TEXT NOT NULL,
        current_quantity DECIMAL(12,3) NOT NULL DEFAULT 0
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS inventory_movements (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        inventory_item_id INTEGER NOT NULL REFERENCES inventory_items(id),
        movement_date DATE NOT NULL,
        quantity DECIMAL(12,3) NOT NULL,
        type TEXT NOT NULL,
        created_by INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun(`
      CREATE INDEX IF NOT EXISTS idx_inventory_movements_item_date
      ON inventory_movements (inventory_item_id, movement_date, id)
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inventory_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(100) NOT NULL UNIQUE,
        unit VARCHAR(20) NOT NULL,
        current_quantity DECIMAL(12,3) NOT NULL DEFAULT 0
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS inventory_movements (
        id INT AUTO_INCREMENT PRIMARY KEY,
        inventory_item_id INT NOT NULL,
        movement_date DATE NOT NULL,
        quantity DECIMAL(12,3) NOT NULL,
        type VARCHAR(16) NOT NULL,
        created_by INT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_inventory_movements_item_date (inventory_item_id, movement_date, id),
        FOREIGN KEY (inventory_item_id) REFERENCES inventory_items(id)
      )
    `);
  }

  // Low-stock warning: the item shows "Running low" at or below this amount.
  // Empty until set; startup fills in a default for the item's unit.
  if (postgresPool) {
    await postgresPool.query('ALTER TABLE inventory_items ADD COLUMN IF NOT EXISTS reorder_level DECIMAL(12,3)');
  } else if (sqliteDb) {
    const inventoryColumns = new Set((await sqliteAll('PRAGMA table_info(inventory_items)')).map((column) => column.name));
    if (!inventoryColumns.has('reorder_level')) await sqliteRun('ALTER TABLE inventory_items ADD COLUMN reorder_level DECIMAL(12,3)');
  } else {
    const [inventoryRows] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'inventory_items'`,
      [dbConfig.database]
    );
    if (!inventoryRows.some((row) => row.COLUMN_NAME === 'reorder_level')) {
      await pool.query('ALTER TABLE inventory_items ADD COLUMN reorder_level DECIMAL(12,3) NULL');
    }
  }

  if (postgresPool) {
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS age INTEGER');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(255)');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS recovery_whatsapp VARCHAR(20)');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS session_version INTEGER NOT NULL DEFAULT 0');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS weight DECIMAL(5,2)');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS height DECIMAL(5,2)');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS wallet_balance_cents BIGINT NOT NULL DEFAULT 0');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS monthly_account_enabled BOOLEAN NOT NULL DEFAULT FALSE');
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS privacy_accepted_at TIMESTAMP');
  } else if (sqliteDb) {
    const columns = await sqliteAll('PRAGMA table_info(users)');
    const existingColumns = new Set(columns.map((column) => column.name));
    const columnDefinitions = [
      { name: 'age', sql: 'ALTER TABLE users ADD COLUMN age INTEGER' },
      { name: 'email', sql: 'ALTER TABLE users ADD COLUMN email TEXT' },
      { name: 'recovery_whatsapp', sql: 'ALTER TABLE users ADD COLUMN recovery_whatsapp TEXT' },
      { name: 'session_version', sql: 'ALTER TABLE users ADD COLUMN session_version INTEGER NOT NULL DEFAULT 0' },
      { name: 'weight', sql: 'ALTER TABLE users ADD COLUMN weight DECIMAL(5,2)' },
      { name: 'height', sql: 'ALTER TABLE users ADD COLUMN height DECIMAL(5,2)' },
      { name: 'wallet_balance_cents', sql: 'ALTER TABLE users ADD COLUMN wallet_balance_cents INTEGER NOT NULL DEFAULT 0' },
      { name: 'monthly_account_enabled', sql: 'ALTER TABLE users ADD COLUMN monthly_account_enabled INTEGER NOT NULL DEFAULT 0' },
      { name: 'privacy_accepted_at', sql: 'ALTER TABLE users ADD COLUMN privacy_accepted_at DATETIME' }
    ];

    for (const column of columnDefinitions) {
      if (!existingColumns.has(column.name)) {
        await sqliteRun(column.sql);
      }
    }
  } else {
    const [rows] = await pool.query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users'`,
      [dbConfig.database]
    );
    const existingColumns = new Set(rows.map((row) => row.COLUMN_NAME));
    const columnDefinitions = [
      { name: 'age', sql: 'ALTER TABLE users ADD COLUMN age INT' },
      { name: 'email', sql: 'ALTER TABLE users ADD COLUMN email VARCHAR(255)' },
      { name: 'recovery_whatsapp', sql: 'ALTER TABLE users ADD COLUMN recovery_whatsapp VARCHAR(20)' },
      { name: 'session_version', sql: 'ALTER TABLE users ADD COLUMN session_version INT NOT NULL DEFAULT 0' },
      { name: 'weight', sql: 'ALTER TABLE users ADD COLUMN weight DECIMAL(5,2)' },
      { name: 'height', sql: 'ALTER TABLE users ADD COLUMN height DECIMAL(5,2)' },
      { name: 'wallet_balance_cents', sql: 'ALTER TABLE users ADD COLUMN wallet_balance_cents BIGINT NOT NULL DEFAULT 0' },
      { name: 'monthly_account_enabled', sql: 'ALTER TABLE users ADD COLUMN monthly_account_enabled TINYINT(1) NOT NULL DEFAULT 0' },
      { name: 'privacy_accepted_at', sql: 'ALTER TABLE users ADD COLUMN privacy_accepted_at DATETIME NULL' }
    ];

    for (const column of columnDefinitions) {
      if (!existingColumns.has(column.name)) {
        await pool.query(column.sql);
      }
    }
  }

  if (postgresPool) {
    await postgresPool.query(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users (email) WHERE email IS NOT NULL'
    );
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash CHAR(64) NOT NULL UNIQUE,
        expires_at_ms BIGINT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(
      'CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens (user_id)'
    );
  } else if (sqliteDb) {
    await sqliteRun(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_unique ON users (email) WHERE email IS NOT NULL'
    );
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at_ms INTEGER NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun(
      'CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user ON password_reset_tokens (user_id)'
    );
  } else {
    const [indexes] = await pool.query(
      `SELECT INDEX_NAME
       FROM INFORMATION_SCHEMA.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users' AND INDEX_NAME = 'idx_users_email_unique'`,
      [dbConfig.database]
    );
    if (!indexes.length) {
      await pool.query('CREATE UNIQUE INDEX idx_users_email_unique ON users (email)');
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        token_hash CHAR(64) NOT NULL UNIQUE,
        expires_at_ms BIGINT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_password_reset_tokens_user (user_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id BIGINT');
    await postgresPool.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_method VARCHAR(16) NOT NULL DEFAULT 'cash'");
  } else if (sqliteDb) {
    const columns = await sqliteAll('PRAGMA table_info(orders)');
    if (!columns.some((column) => column.name === 'user_id')) {
      await sqliteRun('ALTER TABLE orders ADD COLUMN user_id INTEGER');
    }
    if (!columns.some((column) => column.name === 'payment_method')) {
      await sqliteRun("ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'cash'");
    }
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS account_transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL,
        type TEXT NOT NULL,
        order_id INTEGER,
        created_by INTEGER,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else {
    const [orderColumns] = await pool.query(
      `SELECT COLUMN_NAME
       FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'`,
      [dbConfig.database]
    );
    if (!orderColumns.some((column) => column.COLUMN_NAME === 'user_id')) {
      await pool.query('ALTER TABLE orders ADD COLUMN user_id INT NULL');
    }
    if (!orderColumns.some((column) => column.COLUMN_NAME === 'payment_method')) {
      await pool.query("ALTER TABLE orders ADD COLUMN payment_method VARCHAR(16) NOT NULL DEFAULT 'cash'");
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS account_transactions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        amount_cents BIGINT NOT NULL,
        type VARCHAR(32) NOT NULL,
        order_id INT NULL,
        created_by INT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_account_transactions_user_created (user_id, created_at)
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS monthly_invoices (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id),
        billing_period CHAR(7) NOT NULL,
        total_cents BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(16) NOT NULL DEFAULT 'unpaid',
        created_by BIGINT,
        paid_by BIGINT,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        paid_at TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS monthly_invoice_orders (
        invoice_id BIGINT NOT NULL REFERENCES monthly_invoices(id),
        order_id BIGINT NOT NULL UNIQUE REFERENCES orders(id),
        PRIMARY KEY (invoice_id, order_id)
      )
    `);
    await postgresPool.query(
      'CREATE INDEX IF NOT EXISTS idx_monthly_invoices_period ON monthly_invoices (billing_period, status, user_id)'
    );
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS monthly_invoices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id),
        billing_period TEXT NOT NULL,
        total_cents INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'unpaid',
        created_by INTEGER,
        paid_by INTEGER,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        paid_at DATETIME
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS monthly_invoice_orders (
        invoice_id INTEGER NOT NULL REFERENCES monthly_invoices(id),
        order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
        PRIMARY KEY (invoice_id, order_id)
      )
    `);
    await sqliteRun(
      'CREATE INDEX IF NOT EXISTS idx_monthly_invoices_period ON monthly_invoices (billing_period, status, user_id)'
    );
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS monthly_invoices (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        billing_period CHAR(7) NOT NULL,
        total_cents BIGINT NOT NULL DEFAULT 0,
        status VARCHAR(16) NOT NULL DEFAULT 'unpaid',
        created_by INT NULL,
        paid_by INT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        paid_at DATETIME NULL,
        INDEX idx_monthly_invoices_period (billing_period, status, user_id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS monthly_invoice_orders (
        invoice_id INT NOT NULL,
        order_id INT NOT NULL UNIQUE,
        PRIMARY KEY (invoice_id, order_id),
        FOREIGN KEY (invoice_id) REFERENCES monthly_invoices(id),
        FOREIGN KEY (order_id) REFERENCES orders(id)
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS diet_profiles (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        goal VARCHAR(32) NOT NULL DEFAULT 'balanced',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS diet_meal_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        menu_item_id BIGINT NOT NULL,
        food_name VARCHAR(255) NOT NULL,
        servings DECIMAL(4,1) NOT NULL,
        calories DECIMAL(8,1) NOT NULL,
        protein DECIMAL(8,1) NOT NULL,
        carbohydrates DECIMAL(8,1) NOT NULL,
        fat DECIMAL(8,1) NOT NULL,
        fiber DECIMAL(8,1) NOT NULL,
        eaten_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS diet_feedback (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        menu_item_id BIGINT NOT NULL,
        rating SMALLINT NOT NULL,
        calories DECIMAL(8,1) NOT NULL,
        protein DECIMAL(8,1) NOT NULL,
        carbohydrates DECIMAL(8,1) NOT NULL,
        fat DECIMAL(8,1) NOT NULL,
        fiber DECIMAL(8,1) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query('CREATE INDEX IF NOT EXISTS idx_diet_meal_logs_user_date ON diet_meal_logs (user_id, eaten_at)');
    await postgresPool.query('CREATE INDEX IF NOT EXISTS idx_diet_feedback_user_item ON diet_feedback (user_id, menu_item_id)');
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS diet_profiles (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        goal TEXT NOT NULL DEFAULT 'balanced',
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS diet_meal_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        menu_item_id INTEGER NOT NULL,
        food_name TEXT NOT NULL,
        servings DECIMAL(4,1) NOT NULL,
        calories DECIMAL(8,1) NOT NULL,
        protein DECIMAL(8,1) NOT NULL,
        carbohydrates DECIMAL(8,1) NOT NULL,
        fat DECIMAL(8,1) NOT NULL,
        fiber DECIMAL(8,1) NOT NULL,
        eaten_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS diet_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        menu_item_id INTEGER NOT NULL,
        rating INTEGER NOT NULL,
        calories DECIMAL(8,1) NOT NULL,
        protein DECIMAL(8,1) NOT NULL,
        carbohydrates DECIMAL(8,1) NOT NULL,
        fat DECIMAL(8,1) NOT NULL,
        fiber DECIMAL(8,1) NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun('CREATE INDEX IF NOT EXISTS idx_diet_meal_logs_user_date ON diet_meal_logs (user_id, eaten_at)');
    await sqliteRun('CREATE INDEX IF NOT EXISTS idx_diet_feedback_user_item ON diet_feedback (user_id, menu_item_id)');
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diet_profiles (
        user_id INT PRIMARY KEY,
        goal VARCHAR(32) NOT NULL DEFAULT 'balanced',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diet_meal_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        menu_item_id INT NOT NULL,
        food_name VARCHAR(255) NOT NULL,
        servings DECIMAL(4,1) NOT NULL,
        calories DECIMAL(8,1) NOT NULL,
        protein DECIMAL(8,1) NOT NULL,
        carbohydrates DECIMAL(8,1) NOT NULL,
        fat DECIMAL(8,1) NOT NULL,
        fiber DECIMAL(8,1) NOT NULL,
        eaten_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_diet_meal_logs_user_date (user_id, eaten_at),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diet_feedback (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        menu_item_id INT NOT NULL,
        rating SMALLINT NOT NULL,
        calories DECIMAL(8,1) NOT NULL,
        protein DECIMAL(8,1) NOT NULL,
        carbohydrates DECIMAL(8,1) NOT NULL,
        fat DECIMAL(8,1) NOT NULL,
        fiber DECIMAL(8,1) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_diet_feedback_user_item (user_id, menu_item_id),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  }

  // Diet monitoring v2: sex for energy targets, richer meal logs, activity logs.
  if (postgresPool) {
    await postgresPool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS sex VARCHAR(8)');
    await postgresPool.query("ALTER TABLE diet_profiles ADD COLUMN IF NOT EXISTS body_goal VARCHAR(16) NOT NULL DEFAULT 'maintain'");
    await postgresPool.query('ALTER TABLE diet_meal_logs ADD COLUMN IF NOT EXISTS sugar DECIMAL(8,1) NOT NULL DEFAULT 0');
    await postgresPool.query('ALTER TABLE diet_meal_logs ADD COLUMN IF NOT EXISTS meal_slot VARCHAR(16)');
    await postgresPool.query("ALTER TABLE diet_meal_logs ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'manual'");
    await postgresPool.query('ALTER TABLE diet_meal_logs ADD COLUMN IF NOT EXISTS order_id BIGINT');
    await postgresPool.query('ALTER TABLE diet_meal_logs ADD COLUMN IF NOT EXISTS is_drink BOOLEAN NOT NULL DEFAULT FALSE');
    await postgresPool.query('CREATE INDEX IF NOT EXISTS idx_diet_meal_logs_order ON diet_meal_logs (order_id)');
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS diet_activity_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        minutes INTEGER NOT NULL,
        intensity VARCHAR(16) NOT NULL,
        activity_type VARCHAR(40) NOT NULL DEFAULT 'other',
        logged_at TIMESTAMP NOT NULL
      )
    `);
    await postgresPool.query('CREATE INDEX IF NOT EXISTS idx_diet_activity_user_date ON diet_activity_logs (user_id, logged_at)');
  } else if (sqliteDb) {
    const userColumns = new Set((await sqliteAll('PRAGMA table_info(users)')).map((column) => column.name));
    if (!userColumns.has('sex')) await sqliteRun('ALTER TABLE users ADD COLUMN sex TEXT');
    const profileColumns = new Set((await sqliteAll('PRAGMA table_info(diet_profiles)')).map((column) => column.name));
    if (!profileColumns.has('body_goal')) await sqliteRun("ALTER TABLE diet_profiles ADD COLUMN body_goal TEXT NOT NULL DEFAULT 'maintain'");
    const mealColumns = new Set((await sqliteAll('PRAGMA table_info(diet_meal_logs)')).map((column) => column.name));
    const mealColumnDefinitions = [
      ['sugar', 'ALTER TABLE diet_meal_logs ADD COLUMN sugar DECIMAL(8,1) NOT NULL DEFAULT 0'],
      ['meal_slot', 'ALTER TABLE diet_meal_logs ADD COLUMN meal_slot TEXT'],
      ['source', "ALTER TABLE diet_meal_logs ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'"],
      ['order_id', 'ALTER TABLE diet_meal_logs ADD COLUMN order_id INTEGER'],
      ['is_drink', 'ALTER TABLE diet_meal_logs ADD COLUMN is_drink INTEGER NOT NULL DEFAULT 0']
    ];
    for (const [name, sql] of mealColumnDefinitions) {
      if (!mealColumns.has(name)) await sqliteRun(sql);
    }
    await sqliteRun('CREATE INDEX IF NOT EXISTS idx_diet_meal_logs_order ON diet_meal_logs (order_id)');
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS diet_activity_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        minutes INTEGER NOT NULL,
        intensity TEXT NOT NULL,
        activity_type TEXT NOT NULL DEFAULT 'other',
        logged_at DATETIME NOT NULL
      )
    `);
    await sqliteRun('CREATE INDEX IF NOT EXISTS idx_diet_activity_user_date ON diet_activity_logs (user_id, logged_at)');
  } else {
    const [userRows] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'users'`,
      [dbConfig.database]
    );
    if (!userRows.some((row) => row.COLUMN_NAME === 'sex')) {
      await pool.query('ALTER TABLE users ADD COLUMN sex VARCHAR(8) NULL');
    }
    const [profileRows] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'diet_profiles'`,
      [dbConfig.database]
    );
    if (!profileRows.some((row) => row.COLUMN_NAME === 'body_goal')) {
      await pool.query("ALTER TABLE diet_profiles ADD COLUMN body_goal VARCHAR(16) NOT NULL DEFAULT 'maintain'");
    }
    const [mealRows] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'diet_meal_logs'`,
      [dbConfig.database]
    );
    const mealColumns = new Set(mealRows.map((row) => row.COLUMN_NAME));
    const mealColumnDefinitions = [
      ['sugar', 'ALTER TABLE diet_meal_logs ADD COLUMN sugar DECIMAL(8,1) NOT NULL DEFAULT 0'],
      ['meal_slot', 'ALTER TABLE diet_meal_logs ADD COLUMN meal_slot VARCHAR(16) NULL'],
      ['source', "ALTER TABLE diet_meal_logs ADD COLUMN source VARCHAR(16) NOT NULL DEFAULT 'manual'"],
      ['order_id', 'ALTER TABLE diet_meal_logs ADD COLUMN order_id INT NULL, ADD INDEX idx_diet_meal_logs_order (order_id)'],
      ['is_drink', 'ALTER TABLE diet_meal_logs ADD COLUMN is_drink TINYINT(1) NOT NULL DEFAULT 0']
    ];
    for (const [name, sql] of mealColumnDefinitions) {
      if (!mealColumns.has(name)) await pool.query(sql);
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diet_activity_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        minutes INT NOT NULL,
        intensity VARCHAR(16) NOT NULL,
        activity_type VARCHAR(40) NOT NULL DEFAULT 'other',
        logged_at DATETIME NOT NULL,
        INDEX idx_diet_activity_user_date (user_id, logged_at),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  }

  // Apple Health / phone step sync: a personal key per student and one row of steps per day.
  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS diet_health_keys (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        key_hash VARCHAR(64) NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_sync_at TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS diet_step_logs (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day VARCHAR(10) NOT NULL,
        steps INTEGER NOT NULL,
        active_kcal DECIMAL(8,1) NOT NULL DEFAULT 0,
        source VARCHAR(20) NOT NULL DEFAULT 'apple-health',
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, day)
      )
    `);
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS diet_health_keys (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        key_hash TEXT NOT NULL UNIQUE,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_sync_at DATETIME
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS diet_step_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        day TEXT NOT NULL,
        steps INTEGER NOT NULL,
        active_kcal DECIMAL(8,1) NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'apple-health',
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, day)
      )
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diet_health_keys (
        user_id INT PRIMARY KEY,
        key_hash VARCHAR(64) NOT NULL UNIQUE,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_sync_at TIMESTAMP NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS diet_step_logs (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        day VARCHAR(10) NOT NULL,
        steps INT NOT NULL,
        active_kcal DECIMAL(8,1) NOT NULL DEFAULT 0,
        source VARCHAR(20) NOT NULL DEFAULT 'apple-health',
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_diet_step_user_day (user_id, day),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  }

  // Delivery: order type, fee, a 4-digit hand-over code, the rider and their
  // live position (for the student's tracking map).
  const deliveryColumns = [
    ['order_type', "VARCHAR(10) NOT NULL DEFAULT 'pickup'", "TEXT NOT NULL DEFAULT 'pickup'"],
    ['delivery_fee', 'DECIMAL(10,2) NOT NULL DEFAULT 0', 'DECIMAL(10,2) NOT NULL DEFAULT 0'],
    ['delivery_code', 'VARCHAR(6)', 'TEXT'],
    ['delivery_lat', 'DECIMAL(10,6)', 'REAL'],
    ['delivery_lng', 'DECIMAL(10,6)', 'REAL'],
    ['rider_id', postgresPool ? 'BIGINT' : 'INT', 'INTEGER'],
    ['rider_lat', 'DECIMAL(10,6)', 'REAL'],
    ['rider_lng', 'DECIMAL(10,6)', 'REAL'],
    ['rider_location_at', 'TIMESTAMP', 'DATETIME'],
    ['dispatched_at', 'TIMESTAMP', 'DATETIME'],
    ['delivered_at', 'TIMESTAMP', 'DATETIME'],
    ['delivery_code_failures', 'INT NOT NULL DEFAULT 0', 'INTEGER NOT NULL DEFAULT 0'],
    // 'kiosk' for orders placed on the self-order tablet in the kitchen
    ['order_source', "VARCHAR(10) NOT NULL DEFAULT 'app'", "TEXT NOT NULL DEFAULT 'app'"],
    // EcoCash through Paynow: the number charged, our reference, Paynow's
    // status link and when the payment was confirmed.
    ['payment_phone', 'VARCHAR(20)', 'TEXT'],
    ['payment_reference', 'VARCHAR(40)', 'TEXT'],
    ['payment_poll_url', 'VARCHAR(500)', 'TEXT'],
    ['payment_checked_at', 'TIMESTAMP', 'DATETIME'],
    ['paid_at', 'TIMESTAMP', 'DATETIME']
  ];
  if (postgresPool) {
    for (const [name, type] of deliveryColumns) {
      await postgresPool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS ${name} ${type}`);
    }
    await postgresPool.query("UPDATE orders SET order_type = 'delivery' WHERE order_type = 'pickup' AND LOWER(address) <> 'pickup'");
  } else if (sqliteDb) {
    const orderColumns = new Set((await sqliteAll('PRAGMA table_info(orders)')).map((column) => column.name));
    for (const [name, , sqliteType] of deliveryColumns) {
      if (!orderColumns.has(name)) await sqliteRun(`ALTER TABLE orders ADD COLUMN ${name} ${sqliteType}`);
    }
    await sqliteRun("UPDATE orders SET order_type = 'delivery' WHERE order_type = 'pickup' AND LOWER(address) <> 'pickup'");
  } else {
    const [orderRows] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'orders'`,
      [dbConfig.database]
    );
    const orderColumns = new Set(orderRows.map((row) => row.COLUMN_NAME));
    for (const [name, type] of deliveryColumns) {
      if (!orderColumns.has(name)) await pool.query(`ALTER TABLE orders ADD COLUMN ${name} ${type.replace('TIMESTAMP', 'TIMESTAMP NULL')}`);
    }
    await pool.query("UPDATE orders SET order_type = 'delivery' WHERE order_type = 'pickup' AND LOWER(address) <> 'pickup'");
  }

  // Free phone notifications (Web Push): a student's phones, their reminder
  // times, a log so each reminder is sent once a day, and the server's push keys.
  const reminderDefaults = `
        meals_enabled SMALLINT NOT NULL DEFAULT 1,
        breakfast_time VARCHAR(5) NOT NULL DEFAULT '07:30',
        lunch_time VARCHAR(5) NOT NULL DEFAULT '13:00',
        supper_time VARCHAR(5) NOT NULL DEFAULT '18:30',
        exercise_enabled SMALLINT NOT NULL DEFAULT 1,
        exercise_time VARCHAR(5) NOT NULL DEFAULT '17:00',
        water_enabled SMALLINT NOT NULL DEFAULT 1,
        weekly_enabled SMALLINT NOT NULL DEFAULT 1,`;
  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint VARCHAR(600) NOT NULL UNIQUE,
        p256dh VARCHAR(200) NOT NULL,
        auth VARCHAR(100) NOT NULL,
        device VARCHAR(80),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_sent_at TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS reminder_settings (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,${reminderDefaults}
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS reminder_log (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind VARCHAR(20) NOT NULL,
        day VARCHAR(10) NOT NULL,
        sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, kind, day)
      )
    `);
    await postgresPool.query('ALTER TABLE reminder_settings ADD COLUMN IF NOT EXISTS weekly_enabled SMALLINT NOT NULL DEFAULT 1');
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key VARCHAR(60) PRIMARY KEY,
        setting_value TEXT NOT NULL
      )
    `);
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        device TEXT,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_sent_at DATETIME
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS reminder_settings (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,${reminderDefaults}
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS reminder_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,
        day TEXT NOT NULL,
        sent_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (user_id, kind, day)
      )
    `);
    const reminderColumns = await sqliteAll('PRAGMA table_info(reminder_settings)');
    if (!reminderColumns.some((column) => column.name === 'weekly_enabled')) {
      await sqliteRun('ALTER TABLE reminder_settings ADD COLUMN weekly_enabled INTEGER NOT NULL DEFAULT 1');
    }
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key TEXT PRIMARY KEY,
        setting_value TEXT NOT NULL
      )
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        endpoint VARCHAR(600) NOT NULL,
        p256dh VARCHAR(200) NOT NULL,
        auth VARCHAR(100) NOT NULL,
        device VARCHAR(80),
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_sent_at TIMESTAMP NULL,
        UNIQUE KEY uniq_push_endpoint (endpoint(255)),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reminder_settings (
        user_id INT PRIMARY KEY,${reminderDefaults}
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS reminder_log (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        kind VARCHAR(20) NOT NULL,
        day VARCHAR(10) NOT NULL,
        sent_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE KEY uniq_reminder_once (user_id, kind, day),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
    const [reminderColumns] = await pool.query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'reminder_settings' AND COLUMN_NAME = 'weekly_enabled'`,
      [dbConfig.database]
    );
    if (!reminderColumns.length) {
      await pool.query('ALTER TABLE reminder_settings ADD COLUMN weekly_enabled SMALLINT NOT NULL DEFAULT 1');
    }
    await pool.query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        setting_key VARCHAR(60) PRIMARY KEY,
        setting_value TEXT NOT NULL
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS fitbit_connections (
        user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        fitbit_user_id VARCHAR(128) NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        token_expires_at BIGINT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS fitbit_connections (
        user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        fitbit_user_id TEXT NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        token_expires_at INTEGER NOT NULL,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS fitbit_connections (
        user_id INT PRIMARY KEY,
        fitbit_user_id VARCHAR(128) NOT NULL,
        access_token TEXT NOT NULL,
        refresh_token TEXT NOT NULL,
        token_expires_at BIGINT NOT NULL,
        updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS client_feedback (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category VARCHAR(32) NOT NULL,
        message TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'new',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await postgresPool.query('CREATE INDEX IF NOT EXISTS idx_client_feedback_created ON client_feedback (status, created_at)');
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS client_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        category TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'new',
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await sqliteRun('CREATE INDEX IF NOT EXISTS idx_client_feedback_created ON client_feedback (status, created_at)');
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_feedback (
        id INT AUTO_INCREMENT PRIMARY KEY,
        user_id INT NOT NULL,
        category VARCHAR(32) NOT NULL,
        message TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'new',
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_client_feedback_created (status, created_at),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      )
    `);
  }

  if (postgresPool) {
    await postgresPool.query(`
      CREATE TABLE IF NOT EXISTS client_feedback_photos (
        feedback_id BIGINT PRIMARY KEY REFERENCES client_feedback(id) ON DELETE CASCADE,
        mime_type VARCHAR(32) NOT NULL,
        photo_data BYTEA NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else if (sqliteDb) {
    await sqliteRun(`
      CREATE TABLE IF NOT EXISTS client_feedback_photos (
        feedback_id INTEGER PRIMARY KEY REFERENCES client_feedback(id) ON DELETE CASCADE,
        mime_type TEXT NOT NULL,
        photo_data BLOB NOT NULL,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
  } else {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS client_feedback_photos (
        feedback_id INT PRIMARY KEY,
        mime_type VARCHAR(32) NOT NULL,
        photo_data LONGBLOB NOT NULL,
        created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (feedback_id) REFERENCES client_feedback(id) ON DELETE CASCADE
      )
    `);
  }

  if (requireEmpty) {
    const tables = [
      'menu_items',
      'menu_schedule',
      'orders',
      'order_items',
      'monthly_invoices',
      'monthly_invoice_orders',
      'users',
      'stock_movements',
      'inventory_items',
      'inventory_movements',
      'account_transactions',
      'password_reset_tokens',
      'diet_profiles',
      'diet_meal_logs',
      'diet_feedback',
      'diet_activity_logs',
      'diet_health_keys',
      'diet_step_logs',
      'push_subscriptions',
      'reminder_settings',
      'reminder_log',
      'fitbit_connections',
      'client_feedback',
      'client_feedback_photos'
    ];
    for (const table of tables) {
      const rows = await all(`SELECT COUNT(*) AS count FROM ${table}`);
      if (Number(rows[0].count) !== 0) {
        throw new Error(`Neon table "${table}" is not empty. Migration stopped without importing data.`);
      }
    }
  }

  if (!seedData) return;

  const starterInventoryItems = [
    ['Rice', 'kg'],
    ['Mealie meal', 'kg'],
    ['Potatoes', 'packets'],
    ['Cooking oil', 'L'],
    ['Sausages', 'kg'],
    ['Burgers', 'pieces'],
    ['Burger patties', 'pieces'],
    ['Russian sausages', 'pieces'],
    ['Hotdogs', 'pieces'],
    ['Pepsi', 'bottles'],
    ['Coca-Cola', 'bottles'],
    ['Fanta', 'bottles'],
    ['Sprite', 'bottles'],
    ['Cream soda', 'bottles'],
    ['Bottled water', 'bottles'],
    ['Schweppes Lemon', 'bottles'],
    ['Stoney', 'bottles'],
    ['Sparletta cherry', 'bottles'],
    ['Juice 2Go', 'units']
  ];

  const existingPotatoes = await get(
    'SELECT id, unit, current_quantity FROM inventory_items WHERE name = ? LIMIT 1',
    ['Potatoes']
  );
  if (existingPotatoes && existingPotatoes.unit !== 'packets') {
    const movementCount = await get(
      'SELECT COUNT(*) AS count FROM inventory_movements WHERE inventory_item_id = ?',
      [existingPotatoes.id]
    );
    if (Number(existingPotatoes.current_quantity) > 0 || Number(movementCount.count) > 0) {
      await run(
        'UPDATE inventory_items SET name = ? WHERE id = ?',
        [`Potatoes (${existingPotatoes.unit} - previous stock #${existingPotatoes.id})`, existingPotatoes.id]
      );
    } else {
      await run(
        'UPDATE inventory_items SET unit = ? WHERE id = ?',
        ['packets', existingPotatoes.id]
      );
    }
  }

  for (const [name, unit] of starterInventoryItems) {
    const existingItem = await get('SELECT id FROM inventory_items WHERE name = ? LIMIT 1', [name]);
    if (!existingItem) {
      await run(
        'INSERT INTO inventory_items (name, unit, current_quantity) VALUES (?, ?, ?)',
        [name, unit, 0]
      );
    }
  }

  // Indexes for the pages that refresh every few seconds (kitchen screen,
  // admin orders, student order tracking) so they stay fast as orders grow.
  const orderIndexes = [
    ['idx_order_items_order', 'order_items (order_id)'],
    ['idx_orders_created', 'orders (created_at)'],
    ['idx_orders_user', 'orders (user_id)'],
    ['idx_orders_status', 'orders (status)']
  ];
  for (const [name, target] of orderIndexes) {
    if (mode === 'mysql') {
      try {
        await run(`CREATE INDEX ${name} ON ${target}`);
      } catch (error) {
        if (error.code !== 'ER_DUP_KEYNAME') throw error;
      }
    } else {
      await run(`CREATE INDEX IF NOT EXISTS ${name} ON ${target}`);
    }
  }

  const adminUser = await get('SELECT * FROM users WHERE username = ?', ['admin']);
  const configuredAdminPassword = process.env.ADMIN_PASSWORD;
  if (configuredAdminPassword && configuredAdminPassword.length < 16) {
    throw new Error('ADMIN_PASSWORD must be at least 16 characters long.');
  }

  if (!adminUser) {
    const initialPassword = configuredAdminPassword || crypto.randomBytes(24).toString('base64url');
    await run(
      'INSERT INTO users (full_name, username, password, role) VALUES (?, ?, ?, ?)',
      ['System Administrator', 'admin', await hashPassword(initialPassword), 'admin']
    );
    if (!configuredAdminPassword) {
      console.log(`One-time initial admin password (copy it now): ${initialPassword}`);
    }
  } else if (isDefaultAdminPasswordHash(adminUser.password)) {
    const replacementPassword = configuredAdminPassword || crypto.randomBytes(24).toString('base64url');
    await run(
      'UPDATE users SET password = ? WHERE username = ?',
      [await hashPassword(replacementPassword), 'admin']
    );
    if (!configuredAdminPassword) {
      console.warn(`The insecure default admin password was replaced. New one-time admin password: ${replacementPassword}`);
    }
  }

  // Optional first delivery rider, created from environment variables on Render
  // (RIDER_USERNAME, RIDER_PASSWORD, RIDER_NAME) so no password is kept in the code.
  const riderUsername = String(process.env.RIDER_USERNAME || '').trim();
  const riderPassword = process.env.RIDER_PASSWORD || '';
  if (riderUsername && riderPassword) {
    if (riderPassword.length < 14) {
      console.warn('RIDER_PASSWORD must be at least 14 characters long; the rider account was not created.');
    } else if (!(await get('SELECT id FROM users WHERE username = ?', [riderUsername]))) {
      await run(
        'INSERT INTO users (full_name, username, password, role) VALUES (?, ?, ?, ?)',
        [String(process.env.RIDER_NAME || 'Delivery Rider').trim().slice(0, 255) || 'Delivery Rider', riderUsername.slice(0, 100), await hashPassword(riderPassword), 'rider']
      );
      console.log(`Delivery rider account "${riderUsername}" created.`);
    }
  }

  const countRows = await all('SELECT COUNT(*) AS count FROM menu_items');
  if (!countRows[0] || Number(countRows[0].count) === 0) {
    await run(`
      INSERT INTO menu_items (name, description, price, category, image)
      VALUES
        ('Beef Burger', 'Juicy grilled beef patty with lettuce, tomato and cheese.', 1.50, 'Burgers', 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=900&q=80'),
        ('Chicken Wrap', 'Crispy chicken, slaw, and spicy mayo in a soft wrap.', 2.00, 'Wraps', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'),
        ('Rice & Stew', 'Traditional savory stew served with fluffy rice.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'),
        ('Noodles Special', 'Stir-fried noodles with vegetables and choice of protein.', 2.00, 'Noodles', 'https://images.unsplash.com/photo-1516100882582-96c3a05fe590?auto=format&fit=crop&w=900&q=80'),
        ('Chips & Chicken', 'Crispy fries with seasoned chicken pieces and dip.', 2.00, 'Sides', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'),
        ('Fruit Smoothie', 'Refreshing fruit blend with yogurt and ice.', 8.50, 'Drink', 'https://images.unsplash.com/photo-1546173159-315724a31696?auto=format&fit=crop&w=900&q=80')
    `);
  }

  await run("UPDATE menu_items SET category = 'Drink' WHERE category = 'Drinks'");
  await run(
    'UPDATE menu_items SET price = ? WHERE name IN (?, ?, ?)',
    [2.00, 'Chicken Wrap', 'Noodles Special', 'Chips & Chicken']
  );
  await run('UPDATE menu_items SET price = ? WHERE name = ?', [2.00, 'Rice & Stew']);

  const beefBurger = await get('SELECT id, image FROM menu_items WHERE name = ? LIMIT 1', ['Beef Burger']);
  if (beefBurger) {
    await run('UPDATE menu_items SET price = ? WHERE id = ?', [1.50, beefBurger.id]);

    let burgerAndChips = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Beef Burger & Chips']);
    if (burgerAndChips) {
      await run('UPDATE menu_items SET price = ? WHERE id = ?', [2.00, burgerAndChips.id]);
    } else {
      const result = await run(
        'INSERT INTO menu_items (name, description, price, category, image) VALUES (?, ?, ?, ?, ?)',
        ['Beef Burger & Chips', 'Juicy grilled beef burger served with chips.', 2.00, 'Burgers', beefBurger.image]
      );
      burgerAndChips = { id: result.id };
    }

    const burgerDays = await all(
      'SELECT day_of_week FROM menu_schedule WHERE menu_item_id = ?',
      [beefBurger.id]
    );
    for (const { day_of_week: dayOfWeek } of burgerDays) {
      const scheduled = await get(
        'SELECT menu_item_id FROM menu_schedule WHERE day_of_week = ? AND menu_item_id = ?',
        [dayOfWeek, burgerAndChips.id]
      );
      if (!scheduled) {
        await run(
          'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
          [dayOfWeek, burgerAndChips.id]
        );
      }
    }
  }

  const scheduleCount = await get('SELECT COUNT(*) AS count FROM menu_schedule');
  if (Number(scheduleCount.count) === 0) {
    const menuItems = await all('SELECT id FROM menu_items');
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
      for (const item of menuItems) {
        await run(
          'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
          [dayOfWeek, item.id]
        );
      }
    }
  }

  const traditionalMeals = [
    ['Sadza and Pork', 'Sadza served with pork.', 2.00, 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and Pork Bones', 'Sadza served with pork bones.', 2.00, 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and Pork Trotters', 'Sadza served with pork trotters.', 2.00, 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and T-Bone', 'Sadza served with grilled T-bone steak.', 3.00, 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Sadza Pork', 'Sadza served with pork.', 2.50, 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Sadza + Haifiridzi', 'Sadza served with haifiridzi.', 2.00, 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Salad and T-Bone', 'Grilled T-bone steak served with salad.', 3.00, 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80']
  ];
  const traditionalMealIds = [];
  for (const [name, description, price, image] of traditionalMeals) {
    const existingMeal = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', [name]);
    if (existingMeal) {
      await run(
        'UPDATE menu_items SET price = ?, category = ? WHERE id = ?',
        [price, 'Traditional Meals', existingMeal.id]
      );
      traditionalMealIds.push(Number(existingMeal.id));
    } else {
      const result = await run(
        'INSERT INTO menu_items (name, description, price, category, image) VALUES (?, ?, ?, ?, ?)',
        [name, description, price, 'Traditional Meals', image]
      );
      traditionalMealIds.push(Number(result.id));
    }
  }

  const scheduledMeals = await all('SELECT day_of_week, menu_item_id FROM menu_schedule');
  const scheduledMealKeys = new Set(
    scheduledMeals.map(({ day_of_week: dayOfWeek, menu_item_id: menuItemId }) => `${dayOfWeek}:${menuItemId}`)
  );
  for (const menuItemId of traditionalMealIds) {
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
      const scheduleKey = `${dayOfWeek}:${menuItemId}`;
      if (scheduledMealKeys.has(scheduleKey)) continue;

      await run(
        'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
        [dayOfWeek, menuItemId]
      );
      scheduledMealKeys.add(scheduleKey);
    }
  }

  const offals = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Offals']);
  const legacyOffals = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Sadza + Chicken Offals']);
  let offalsId;
  if (offals) {
    offalsId = Number(offals.id);
    await run(
      'UPDATE menu_items SET description = ?, price = ?, category = ?, image = ? WHERE id = ?',
      ['Chicken offals.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80', offalsId]
    );
    if (legacyOffals) {
      await run('DELETE FROM menu_schedule WHERE menu_item_id = ?', [legacyOffals.id]);
      await run('UPDATE menu_items SET category = ? WHERE id = ?', ['Archived', legacyOffals.id]);
    }
  } else if (legacyOffals) {
    offalsId = Number(legacyOffals.id);
    await run(
      'UPDATE menu_items SET name = ?, description = ?, price = ?, category = ?, image = ? WHERE id = ?',
      ['Offals', 'Chicken offals.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80', offalsId]
    );
  } else {
    const result = await run(
      'INSERT INTO menu_items (name, description, price, category, image) VALUES (?, ?, ?, ?, ?)',
      ['Offals', 'Chicken offals.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80']
    );
    offalsId = Number(result.id);
  }
  for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
    const scheduled = await get(
      'SELECT menu_item_id FROM menu_schedule WHERE day_of_week = ? AND menu_item_id = ?',
      [dayOfWeek, offalsId]
    );
    if (!scheduled) {
      await run(
        'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
        [dayOfWeek, offalsId]
      );
    }
  }

  const legacyMinuteMaid = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Minute Maid']);
  const minuteMaidOrange = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Minute Maid Orange']);
  if (legacyMinuteMaid) {
    if (minuteMaidOrange) {
      await run('DELETE FROM menu_schedule WHERE menu_item_id = ?', [legacyMinuteMaid.id]);
      await run('UPDATE menu_items SET category = ? WHERE id = ?', ['Archived', legacyMinuteMaid.id]);
    } else {
      await run('UPDATE menu_items SET name = ? WHERE id = ?', ['Minute Maid Orange', legacyMinuteMaid.id]);
    }
  }

  const drinkOptions = [
    ['Minute Maid Berry', 'Chilled Minute Maid berry juice.', 1.00],
    ['Minute Maid Lemon', 'Chilled Minute Maid lemon juice.', 1.00],
    ['Minute Maid Orange', 'Chilled Minute Maid orange juice.', 1.00],
    ['Miranda Green Apple', 'Chilled Miranda green apple soft drink.', 0.50],
    ['Miranda Grape', 'Chilled Miranda grape soft drink.', 0.50],
    ['Miranda Orange', 'Chilled Miranda orange soft drink.', 0.50],
    ['Miranda Pineapple', 'Chilled Miranda pineapple soft drink.', 0.50],
    ['Pepsi', 'Chilled Pepsi soft drink.', 0.50],
    ['Coca-Cola', 'Chilled Coke soft drink.', 1.50]
  ];
  for (const [name, description, price] of drinkOptions) {
    const existingDrink = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', [name]);
    let drinkId;
    if (existingDrink) {
      drinkId = Number(existingDrink.id);
      await run(
        'UPDATE menu_items SET description = ?, price = ?, category = ?, image = ? WHERE id = ?',
        [description, price, 'Drink', '/drinks-assortment.jpg', drinkId]
      );
    } else {
      const result = await run(
        'INSERT INTO menu_items (name, description, price, category, image) VALUES (?, ?, ?, ?, ?)',
        [name, description, price, 'Drink', '/drinks-assortment.jpg']
      );
      drinkId = Number(result.id);
    }
    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
      const scheduled = await get(
        'SELECT menu_item_id FROM menu_schedule WHERE day_of_week = ? AND menu_item_id = ?',
        [dayOfWeek, drinkId]
      );
      if (!scheduled) {
        await run(
          'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
          [dayOfWeek, drinkId]
        );
      }
    }
  }

  const additionalMenuItems = [
    ['Sprite', 'Chilled Sprite soft drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Stoney 350ml', 'Chilled Stoney ginger beer, 350ml.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Schweppes Lemon 350ml', 'Chilled Schweppes Lemon soft drink, 350ml.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Sippy lychee', 'Chilled Sippy lychee drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Sippy Mango', 'Chilled Sippy mango drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Sippy Orange', 'Chilled Sippy orange drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Sippy Pineapple', 'Chilled Sippy pineapple drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Water - $0.25', 'Bottled water.', 0.25, 'Drink', '/drinks-assortment.jpg'],
    ['Water - $0.50', 'Bottled water.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Stir fry and chips', 'Stir-fried chicken served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Stirfry', 'Stir-fried chicken and vegetables.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['T-Bone and Rice', 'Grilled T-bone steak served with rice.', 2.50, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['T-Bone', 'Grilled T-bone steak.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Beans', 'Beans served with a savory sauce.', 0.50, 'Meals', 'https://images.unsplash.com/photo-1515543237350-b3eea1ec8082?auto=format&fit=crop&w=900&q=80'],
    ['Beef', 'Seasoned beef.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Beef and rice', 'Seasoned beef served with rice.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Beef bones', 'Slow-cooked beef bones.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Beef bones and Rice', 'Beef bones served with rice.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Beef bones and Sadza', 'Beef bones served with sadza.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Boerewors', 'Grilled boerewors sausage.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Boerewors and chips', 'Grilled boerewors served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and beef', 'Sadza served with beef.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and Beef $1', 'Sadza served with beef.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and chicken', 'Sadza served with chicken.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and chicken curry', 'Sadza served with chicken curry.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and chicken stew', 'Sadza served with chicken stew.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and chicken stirfry', 'Sadza served with chicken stir-fry.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Sadza and Guru', 'Sadza served with guru.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Spaghetti and meatballs', 'Spaghetti served with meatballs.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Spaghetti and mince', 'Spaghetti served with minced beef sauce.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Spaghetti and Beef', 'Spaghetti served with beef.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Spaghetti and chicken', 'Spaghetti served with chicken.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Spaghetti and chicken stew', 'Spaghetti served with chicken stew.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Spaghetti and Pork', 'Spaghetti served with pork.', 2.50, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Spar letta Cherry', 'Chilled Sparletta cherry soft drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Sparletta cherry 350 ml', 'Chilled Sparletta cherry soft drink, 350 ml.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Sparletta cream soda', 'Chilled Sparletta cream soda.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Rice and Russian', 'Rice served with Russian sausage.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Rice and beans', 'Rice served with beans.', 1.50, 'Meals', 'https://images.unsplash.com/photo-1515543237350-b3eea1ec8082?auto=format&fit=crop&w=900&q=80'],
    ['Rice and chicken', 'Rice served with chicken.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Rice and chicken stew', 'Rice served with chicken stew.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Rice and Guru', 'Rice served with guru.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Rice and mince', 'Rice served with minced beef.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Rice and pork', 'Rice served with pork.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Rice and pork bones', 'Rice served with pork bones.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Freshup', 'Chilled Freshup drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Fruitcana mixed fruit', 'Chilled Fruitcana mixed fruit drink.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Fruitcana orange', 'Chilled Fruitcana orange drink.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Fruiticana mixed berry', 'Chilled Fruiticana mixed berry drink.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Fruta Apple', 'Chilled Fruta apple drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Fruta orange', 'Chilled Fruta orange drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Fruta Pineapple', 'Chilled Fruta pineapple drink.', 0.50, 'Drink', '/drinks-assortment.jpg'],
    ['Fruticana mango', 'Chilled Fruticana mango drink.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Chips and beef bones', 'Chips served with beef bones.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Chips and pork', 'Chips served with pork.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Chips and pork bones', 'Chips served with pork bones.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Chips and T-bone', 'Chips served with grilled T-bone steak.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Coke', 'Chilled Coke soft drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Coke 350ml', 'Chilled Coke soft drink, 350ml.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Coleslaw', 'Fresh cabbage coleslaw.', 0.50, 'Meals', 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=900&q=80'],
    ['Cream soda', 'Chilled cream soda.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Fanta 350ml', 'Chilled Fanta soft drink, 350ml.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Fanta orange', 'Chilled Fanta orange soft drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Rice and pork trotters', 'Rice served with pork trotters.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Rice and stirfry', 'Rice served with chicken stir-fry.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Rice and T-bone', 'Rice served with grilled T-bone steak.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Rice dovi and beef', 'Rice served with beef and dovi sauce.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Rice dovi and chicken', 'Rice served with chicken and dovi sauce.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Rice dovi and Guru', 'Rice served with guru and dovi sauce.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Rice dovi and T-bone', 'Rice served with grilled T-bone and dovi sauce.', 2.50, 'Meals', 'https://images.unsplash.com/photo-1600891964092-4316c288032e?auto=format&fit=crop&w=900&q=80'],
    ['Fruticana Pineapple', 'Chilled Fruticana pineapple drink.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Garden salad', 'Fresh garden salad.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=900&q=80'],
    ['Guru', 'Cooked guru.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Hotdog', 'Hotdog in a soft roll.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Hotdog and chips', 'Hotdog served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Juice 2Go', 'Chilled Juice 2Go.', 0.75, 'Drink', '/drinks-assortment.jpg'],
    ['Mince', 'Seasoned minced beef.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Quarter chicken', 'Grilled quarter chicken.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Quarter chicken and chips', 'Grilled quarter chicken served with chips.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Quarter chicken and rice', 'Grilled quarter chicken served with rice.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Quarter chicken and sadza', 'Grilled quarter chicken served with sadza.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Revive orange', 'Chilled Revive orange drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Revive peach', 'Chilled Revive peach drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Revive Tropical', 'Chilled Revive tropical drink.', 1.00, 'Drink', '/drinks-assortment.jpg'],
    ['Rice', 'Steamed rice.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Pasta and chicken', 'Pasta served with chicken.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1621996346565-e3dbc646d9a9?auto=format&fit=crop&w=900&q=80'],
    ['Pasta and mince', 'Pasta served with minced beef sauce.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Pasta and pork', 'Pasta served with pork.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1551892374-ecf8754cf8b0?auto=format&fit=crop&w=900&q=80'],
    ['Pork', 'Seasoned pork.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Pork and chips', 'Pork served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Pork bones', 'Slow-cooked pork bones.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Pork trotters', 'Slow-cooked pork trotters.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Rice pork', 'Rice served with pork.', 2.50, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Rice+chicken offals', 'Rice served with chicken offals.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Rice+haifiridzi', 'Rice served with haifiridzi.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Russian', 'Grilled Russian sausage.', 0.50, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Russian and chips', 'Russian sausage served with chips.', 1.50, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Russian and chipss', 'Russian sausage served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Sadza', 'Sadza.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Cheese burger', 'Beef burger with cheese.', 1.50, 'Meals', 'https://images.unsplash.com/photo-1550547660-d9450f859349?auto=format&fit=crop&w=900&q=80'],
    ['Cheeseburger and chips', 'Cheeseburger served with chips.', 2.50, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Chicken', 'Seasoned chicken.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Chicken and chips', 'Chicken served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Chicken and wedges', 'Chicken served with potato wedges.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1606755962773-d324e0a13086?auto=format&fit=crop&w=900&q=80'],
    ['Chicken curry', 'Chicken curry.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Chicken Curry and Chips', 'Chicken curry served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Chicken curry and rice', 'Chicken curry served with rice.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Chicken curry and vegetables', 'Chicken curry served with vegetables.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80'],
    ['Chicken pasta', 'Pasta served with chicken.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1621996346565-e3dbc646d9a9?auto=format&fit=crop&w=900&q=80'],
    ['Chicken stirfry', 'Chicken stir-fry.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Chicken stirfry and chips', 'Chicken stir-fry served with chips.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Chicken stirfry and rice', 'Chicken stir-fry served with rice.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1512058564366-18510be2db19?auto=format&fit=crop&w=900&q=80'],
    ['Chips', 'Golden fried chips.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1573080496219-bb080dd4f877?auto=format&fit=crop&w=900&q=80'],
    ['Chips + chicken offals', 'Chips served with chicken offals.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Chips and beef', 'Chips served with beef.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1544025162-d76694265947?auto=format&fit=crop&w=900&q=80'],
    ['Fish', 'Cooked fish.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1519708227418-c8fd9a32b7a2?auto=format&fit=crop&w=900&q=80'],
    ['Fish and chips', 'Fish served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1519708227418-c8fd9a32b7a2?auto=format&fit=crop&w=900&q=80'],
    ['Fish and rice', 'Fish served with rice.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1519708227418-c8fd9a32b7a2?auto=format&fit=crop&w=900&q=80'],
    ['Fish and Sadza', 'Fish served with sadza.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1519708227418-c8fd9a32b7a2?auto=format&fit=crop&w=900&q=80'],
    ['Boerewors and rice', 'Grilled boerewors served with rice.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Boerewors and Sadza', 'Grilled boerewors served with sadza.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Boerewors Roll', 'Grilled boerewors served in a roll.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=900&q=80'],
    ['Boerewors roll and chips', 'Boerewors roll served with chips.', 3.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Burger', 'Beef burger.', 1.00, 'Meals', 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=900&q=80'],
    ['Burger and chips', 'Beef burger served with chips.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?auto=format&fit=crop&w=900&q=80'],
    ['Cake', 'Slice of cake.', 2.00, 'Meals', 'https://images.unsplash.com/photo-1578985545062-69928b1d9587?auto=format&fit=crop&w=900&q=80'],
    ['Cheese', 'Cheese portion.', 0.50, 'Meals', 'https://images.unsplash.com/photo-1486297678162-eb2a19b0a32d?auto=format&fit=crop&w=900&q=80']
  ];
  const legacyRiceAndRussian = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Rice + Russian']);
  const riceAndRussian = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', ['Rice and Russian']);
  if (legacyRiceAndRussian) {
    if (riceAndRussian) {
      await run('DELETE FROM menu_schedule WHERE menu_item_id = ?', [legacyRiceAndRussian.id]);
      await run('UPDATE menu_items SET category = ? WHERE id = ?', ['Archived', legacyRiceAndRussian.id]);
    } else {
      await run('UPDATE menu_items SET name = ? WHERE id = ?', ['Rice and Russian', legacyRiceAndRussian.id]);
    }
  }

  for (const [name, description, price, category, image] of additionalMenuItems) {
    const existingItem = await get('SELECT id FROM menu_items WHERE name = ? LIMIT 1', [name]);
    let menuItemId;
    if (existingItem) {
      menuItemId = Number(existingItem.id);
      await run(
        'UPDATE menu_items SET description = ?, price = ?, category = ?, image = ? WHERE id = ?',
        [description, price, category, image, menuItemId]
      );
    } else {
      const result = await run(
        'INSERT INTO menu_items (name, description, price, category, image) VALUES (?, ?, ?, ?, ?)',
        [name, description, price, category, image]
      );
      menuItemId = Number(result.id);
    }

    for (let dayOfWeek = 0; dayOfWeek < 7; dayOfWeek += 1) {
      const scheduled = await get(
        'SELECT menu_item_id FROM menu_schedule WHERE day_of_week = ? AND menu_item_id = ?',
        [dayOfWeek, menuItemId]
      );
      if (!scheduled) {
        await run(
          'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
          [dayOfWeek, menuItemId]
        );
      }
    }
  }

  const menuDrinks = await all(
    "SELECT name FROM menu_items WHERE LOWER(category) = 'drink' ORDER BY name"
  );
  for (const drink of menuDrinks) {
    const inventoryName = /^water\b/i.test(drink.name) ? 'Bottled water' : drink.name;
    const existingInventoryItem = await get(
      'SELECT id, unit FROM inventory_items WHERE name = ? LIMIT 1',
      [inventoryName]
    );
    if (!existingInventoryItem) {
      await run(
        'INSERT INTO inventory_items (name, unit, current_quantity) VALUES (?, ?, ?)',
        [inventoryName, 'bottles', 0]
      );
    } else if (existingInventoryItem.unit !== 'bottles') {
      await run(
        'UPDATE inventory_items SET unit = ? WHERE id = ?',
        ['bottles', existingInventoryItem.id]
      );
    }
  }

  // Items without a low-stock level get a starting one for their unit;
  // the admin can change it (or set 0 to turn the warning off).
  await run(
    `UPDATE inventory_items SET reorder_level = CASE
       WHEN unit = 'bottles' THEN 6
       WHEN unit = 'pieces' THEN 10
       WHEN unit IN ('kg', 'L', 'packets') THEN 2
       ELSE 5
     END
     WHERE reorder_level IS NULL`
  );
}

async function replaceMenuSchedule(entries) {
  if (postgresPool || sqliteDb) {
    await withTransaction(async (transaction) => {
      await transaction.run('DELETE FROM menu_schedule');
      for (const entry of entries) {
        await transaction.run(
          'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
          [entry.dayOfWeek, entry.menuItemId]
        );
      }
    });
    return;
  }

  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query('DELETE FROM menu_schedule');
    for (const entry of entries) {
      await connection.execute(
        'INSERT INTO menu_schedule (day_of_week, menu_item_id) VALUES (?, ?)',
        [entry.dayOfWeek, entry.menuItemId]
      );
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

async function closeDatabase() {
  if (postgresPool) await postgresPool.end();
  if (pool) await pool.end();
  if (sqliteDb) {
    await new Promise((resolve, reject) => {
      sqliteDb.close((error) => error ? reject(error) : resolve());
    });
  }
}

module.exports = {
  pool,
  run,
  get,
  all,
  withTransaction,
  initializeDatabase,
  replaceMenuSchedule,
  closeDatabase
};