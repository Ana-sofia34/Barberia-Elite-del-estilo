const multer = require('multer');
const path = require('path');

// Configuración de dónde y con qué nombre se guarda el archivo
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/'); // Carpeta donde se guardan las fotos
  },
  filename: (req, file, cb) => {
    // Genera un nombre único para evitar que se sobrescriban fotos con el mismo nombre
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({ storage: storage });

module.exports = upload;