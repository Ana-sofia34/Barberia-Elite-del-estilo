// controllers/servicioController.js
const db = require('../db'); // (Cambia '../db' por la ruta real de tu conexión a MySQL)

const crearServicio = async (req, res) => {
  try {
    const { nombre, precio, duracion, descripcion, imagen_link } = req.body;
    
    // Si subió archivo desde dispositivo, usamos esa ruta; si no, usamos el link de texto
    const imagen_url = req.file 
      ? `${req.protocol}://${req.get('host')}/uploads/${req.file.filename}` 
      : (imagen_link || null);

    const [result] = await db.query(
      'INSERT INTO servicios (nombre, precio, duracion, descripcion, imagen_url, activo) VALUES (?, ?, ?, ?, ?, 1)',
      [nombre, precio, duracion, descripcion, imagen_url]
    );

    res.status(201).json({ mensaje: 'Servicio creado con éxito', id: result.insertId, imagen_url });
  } catch (error) {
    console.error(error);
    res.status(500).json({ mensaje: 'Error al crear servicio', error });
  }
};

module.exports = { crearServicio };