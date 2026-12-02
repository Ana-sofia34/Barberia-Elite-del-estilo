const { Pool } = require("pg");

const pool = new Pool({
    user: "postgres",
    host: "localhost",
    database: "Barbería elite del estilo",
    password: "root",
    port: 5432
});

module.exports = pool;