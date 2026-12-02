require("dotenv").config();

const mysql = require("mysql2/promise");

const pool = mysql.createPool({
    host: process.env.DB_HOST || "localhost",
    user: process.env.DB_USER || "root",
    password: process.env.DB_PASSWORD ?? "",
    database: process.env.DB_NAME || "barberia_elite_del_estilo",
    port: Number(process.env.DB_PORT) || 3306,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    charset: "utf8mb4",
    dateStrings: true
});

async function probarConexion() {
    try {
        const conexion = await pool.getConnection();
        const [[fila]] = await conexion.query("SELECT DATABASE() AS bd");
        console.log(`Conexión con MySQL exitosa (base de datos: ${fila.bd})`);
        conexion.release();
    } catch (error) { 
        console.error("Error al conectar con MySQL:", error.message);
    }
}

probarConexion();

module.exports = pool;