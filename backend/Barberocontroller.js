// ============================================================
// Controlador de barberos
// Crea un barbero con foto (archivo o enlace) usando consultas parametrizadas
// ============================================================

const db = require("../conexion"); // tu pool de mysql2/promise

const URL_API = (process.env.URL_API || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, "");

// ---------- Validaciones y utilidades ----------

const telefonoValido = t => /^[0-9+\-\s()]{7,20}$/.test(t);
const fotoValida = f => f === "" || f.startsWith("/uploads/") || /^https?:\/\/\S+$/i.test(f);

// Convierte "/uploads/x.jpg" en URL completa para el frontend
const urlFoto = f => (String(f ?? "").startsWith("/uploads/") ? `${URL_API}${f}` : String(f ?? ""));

// Interpreta el estado. Por defecto es true (activo).
// Devuelve null si el valor no se reconoce.
function interpretarActivo(valor) {
    if (valor === undefined || valor === null || valor === "") return true;
    if (typeof valor === "boolean") return valor;
    const t = String(valor).trim().toLowerCase();
    if (["1", "true", "activo", "activa"].includes(t)) return true;
    if (["0", "false", "inactivo", "inactiva"].includes(t)) return false;
    return null;
}

// Foto nueva (archivo) > enlace enviado como texto > vacío
function resolverFoto(req, foto) {
    if (req.file) return `/uploads/${req.file.filename}`;
    let texto = String(foto ?? "").trim();
    if (texto.startsWith(URL_API + "/uploads/")) texto = texto.slice(URL_API.length);
    return texto;
}

// Cache de columnas: así el INSERT solo usa columnas que existen
let columnasCache = null;
async function columnasBarbero() {
    if (columnasCache) return columnasCache;
    const [filas] = await db.query("SHOW COLUMNS FROM BARBERO");
    columnasCache = new Set(filas.map(f => f.Field));
    return columnasCache;
}

// ---------- Controlador ----------

async function crearBarbero(req, res) {
    try {
        // PASO 1: leer los datos. Con multipart/form-data, Multer los deja en req.body
        const { nombre, especialidad, descripcion, telefono, activo, estado, foto } = req.body || {};

        // PASO 2: validar y normalizar
        if (typeof nombre !== "string" || !nombre.trim()) {
            return res.status(400).json({ error: "El nombre del barbero es obligatorio" });
        }

        const nombreN = nombre.trim();
        if (nombreN.length > 100) {
            return res.status(400).json({ error: "El nombre es demasiado largo", campo: "nombre" });
        }

        const especialidadN = String(especialidad ?? descripcion ?? "").trim();
        if (especialidadN.length > 255) {
            return res.status(400).json({ error: "La especialidad es demasiado larga", campo: "especialidad" });
        }

        const telefonoN = String(telefono ?? "").trim();
        if (telefonoN && !telefonoValido(telefonoN)) {
            return res.status(400).json({ error: "Ingresa un teléfono válido", campo: "telefono" });
        }

        const activoN = interpretarActivo(activo ?? estado); // true por defecto
        if (activoN === null) {
            return res.status(400).json({ error: "Estado no válido", campo: "activo" });
        }

        const fotoN = resolverFoto(req, foto);
        if (!fotoValida(fotoN)) {
            return res.status(400).json({ error: "La foto no es válida", campo: "foto" });
        }

        // PASO 3: evitar barberos duplicados (consulta parametrizada)
        const [existente] = await db.query(
            "SELECT id_barbero FROM BARBERO WHERE LOWER(nombre) = LOWER(?) LIMIT 1",
            [nombreN]
        );
        if (existente.length > 0) {
            return res.status(409).json({ error: "Ya existe un barbero con ese nombre", campo: "nombre" });
        }

        // PASO 4: armar el INSERT solo con las columnas que existen
        const columnas = await columnasBarbero();
        const campos = [
            ["nombre", nombreN],
            ["descripcion", especialidadN],
            ["foto_url", fotoN],
            ["activo", activoN ? 1 : 0],
            ["telefono", telefonoN || null]
        ].filter(([columna]) => columnas.has(columna));

        const [resultado] = await db.query(
            `INSERT INTO BARBERO (${campos.map(([c]) => `\`${c}\``).join(", ")}) VALUES (${campos.map(() => "?").join(", ")})`,
            campos.map(([, valor]) => valor)
        );

        // PASO 5: leer el registro recién creado y responder
        const [filas] = await db.query("SELECT * FROM BARBERO WHERE id_barbero = ? LIMIT 1", [resultado.insertId]);
        const fila = filas[0];

        return res.status(201).json({
            mensaje: "Barbero registrado correctamente",
            barbero: {
                id: fila.id_barbero,
                id_barbero: fila.id_barbero,
                nombre: fila.nombre,
                especialidad: fila.descripcion ?? "",
                telefono: fila.telefono ?? "",
                foto: urlFoto(fila.foto_url),
                foto_url: urlFoto(fila.foto_url),
                activo: Number(fila.activo) === 1,
                estado: Number(fila.activo) === 1 ? "activo" : "inactivo"
            }
        });
    } catch (error) {
        console.error("Error creando barbero:", error.code || "", error.sqlMessage || error.message);

        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({ error: "Ya existe un barbero con ese nombre" });
        }
        return res.status(500).json({ error: "No se pudo registrar el barbero" });
    }
}

module.exports = { crearBarbero };