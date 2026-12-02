const pool = require('../conexion'); // Ajusta la ruta a tu conexión de base de datos

const crearBarbero = async (req, res) => {
    // Lógica para crear el barbero
    res.status(201).json({ mensaje: "Barbero creado correctamente" });
};

module.exports = { crearBarbero };