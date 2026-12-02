// ============================================================================
//  API REST — Barbería Élite del Estilo
//  Stack: Node.js + Express + MySQL2
// ============================================================================

require("dotenv").config();

const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const nodemailer = require("nodemailer");
const { OAuth2Client } = require("google-auth-library");

const pool = require("./conexion");
const { crearBarbero } = require("./controllers/barberoController");

const app = express();

// Variables de entorno normalizadas
const PUERTO = Number(process.env.PORT) || 3000;
process.env.JWT_SECRET = String(process.env.JWT_SECRET || "").trim();
process.env.JWT_EXPIRES_IN = String(process.env.JWT_EXPIRES_IN || "15m").trim();
process.env.EMAIL_USER = String(process.env.EMAIL_USER || "").trim();
process.env.EMAIL_PASS = String(process.env.EMAIL_PASS || "").replace(/\s+/g, "");

const WOMPI_API_BASE = process.env.WOMPI_API_BASE || "https://sandbox.wompi.co/v1";
const URL_API = (process.env.URL_API || `http://localhost:${PUERTO}`).replace(/\/$/, "");
const GOOGLE_CLIENT_ID = "997015028037-hnr2bruuelcff6sb6gt32jvjtknbb6vg.apps.googleusercontent.com";

// Carpeta local para imágenes subidas
const CARPETA_UPLOADS = path.join(__dirname, "uploads");
fs.mkdirSync(CARPETA_UPLOADS, { recursive: true });

// Cliente de correo (Nodemailer + Gmail SMTP)
if (!process.env.EMAIL_USER || !process.env.EMAIL_PASS) {
    console.warn("AVISO: faltan EMAIL_USER o EMAIL_PASS en el .env. No se podrán enviar correos.");
}

const transporter = nodemailer.createTransport({
    host: "smtp.gmail.com",
    port: 587,
    secure: false,
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});

// Cliente OAuth2 de Google
const client = new OAuth2Client(GOOGLE_CLIENT_ID);

// ============================================================================
// 2. MIDDLEWARES GLOBALES
// ============================================================================

app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
app.use("/uploads", express.static(CARPETA_UPLOADS, { maxAge: "7d", index: false }));

const origenesPermitidos = [
    "http://127.0.0.1:5500",
    "http://localhost:5500",
    "http://127.0.0.1:5501",
    "http://localhost:5501",
    ...(process.env.ORIGENES_PERMITIDOS || "")
        .split(",")
        .map(o => o.trim())
        .filter(Boolean)
];

app.use(cors({
    origin: function (origin, callback) {
        if (!origin || origenesPermitidos.includes(origin)) {
            return callback(null, true);
        }
        console.warn("CORS bloqueó el origen:", origin);
        return callback(new Error("Origen no permitido por CORS"));
    },
    methods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"]
}));

app.use(express.json({ limit: "10kb" }));

app.use(rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 200,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Demasiadas solicitudes. Intenta nuevamente más tarde." }
}));

const limiteAutenticacion = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Demasiados intentos. Intenta nuevamente en 15 minutos." }
});

// ============================================================================
// 3. UTILIDADES GENERALES, VALIDACIONES Y AUDITORÍA EN BD
// ============================================================================

const correoValido = c => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c);
const telefonoValido = t => /^[0-9+\-\s()]{7,20}$/.test(t);
const usuarioValido = u => /^[A-Za-z0-9._-]{3,50}$/.test(u);
const invalido = mensaje => Object.assign(new Error(mensaje), { validacion: true });
const HASH_FALSO = bcrypt.hashSync("contraseña-de-relleno-no-valida", 12);

function fechaNacimientoValida(fecha) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
    const f = new Date(`${fecha}T00:00:00Z`);
    if (Number.isNaN(f.getTime()) || f.toISOString().slice(0, 10) !== fecha) return false;
    return f <= new Date() && fecha >= "1900-01-01";
}

function textoSeguroIgual(a, b) {
    const A = Buffer.from(String(a));
    const B = Buffer.from(String(b));
    if (A.length !== B.length) return false;
    return crypto.timingSafeEqual(A, B);
}

function bandera(valor) {
    if (Buffer.isBuffer(valor)) {
        return valor.length > 0 && valor[valor.length - 1] === 1;
    }
    return Number(valor) === 1;
}

function fechaComoTexto(valor) {
    if (valor instanceof Date) {
        return valor.getFullYear() + "-" +
            String(valor.getMonth() + 1).padStart(2, "0") + "-" +
            String(valor.getDate()).padStart(2, "0");
    }
    return String(valor).slice(0, 10);
}

function normalizarEstadoActivo(valor) {
    if (valor === undefined || valor === null || valor === "") return false;
    if (typeof valor === "boolean") return valor;
    if (typeof valor === "number") return valor === 1;
    if (Buffer.isBuffer(valor)) return valor.length > 0 && valor[valor.length - 1] === 1;
    const texto = String(valor).trim().toLowerCase();
    return ["activo", "activa", "1", "true", "enabled"].includes(texto);
}

const escaparHtml = t => String(t ?? "").replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

let columnasCache = null;

async function obtenerColumnasUsuario() {
    if (columnasCache) return columnasCache;
    const [filas] = await pool.query("SHOW COLUMNS FROM USUARIO");
    columnasCache = new Set(filas.map(f => f.Field));
    return columnasCache;
}

async function registrarAuditoriaBD({
    idUsuario = null,
    accion,
    tablaAfectada = "sistema",
    idRegistro = null,
    descripcion = "",
    datosAnteriores = null,
    datosNuevos = null,
    req = null
}) {
    try {
        const ip = req
            ? String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim().slice(0, 45)
            : null;

        await pool.execute(
            `INSERT INTO auditoria (
                id_usuario,
                accion,
                tabla_afectada,
                id_registro,
                descripcion,
                datos_anteriores,
                datos_nuevos,
                direccion_ip
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                idUsuario,
                String(accion || "ACCIÓN").slice(0, 100),
                String(tablaAfectada || "sistema").slice(0, 100),
                idRegistro !== null && idRegistro !== undefined ? Number(idRegistro) : null,
                String(descripcion || ""),
                datosAnteriores ? JSON.stringify(datosAnteriores) : null,
                datosNuevos ? JSON.stringify(datosNuevos) : null,
                ip || null
            ]
        );
    } catch (error) {
        console.error("Error registrando auditoría en BD:", error.sqlMessage || error.message);
    }
}

async function consultarBloqueosBarbero(barberoNombre, fecha, hora = null) {
    if (hora) {
        const [filas] = await pool.execute(
            `SELECT id_bloqueo, motivo, hora_inicio, hora_fin
             FROM BLOQUEO_BARBERO
             WHERE activo = 1
               AND LOWER(barbero_nombre) = LOWER(?)
               AND ? BETWEEN fecha_inicio AND fecha_fin
               AND (
                   hora_inicio IS NULL
                   OR (? >= TIME_FORMAT(hora_inicio, '%H:%i') AND ? < TIME_FORMAT(hora_fin, '%H:%i'))
               )
             LIMIT 1`,
            [barberoNombre, fecha, hora, hora]
        );
        return filas;
    }

    const [filas] = await pool.execute(
        `SELECT id_bloqueo, motivo,
                TIME_FORMAT(hora_inicio, '%H:%i') AS hora_inicio,
                TIME_FORMAT(hora_fin, '%H:%i') AS hora_fin
         FROM BLOQUEO_BARBERO
         WHERE activo = 1
           AND LOWER(barbero_nombre) = LOWER(?)
           AND ? BETWEEN fecha_inicio AND fecha_fin`,
        [barberoNombre, fecha]
    );
    return filas;
}

// ============================================================================
// 4. GESTIÓN Y SUBIDA DE ARCHIVOS (MULTER)
// ============================================================================

const EXTENSION_POR_TIPO = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp"
};

const subirFoto = multer({
    storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, CARPETA_UPLOADS),
        filename: (req, file, cb) => cb(null, crypto.randomUUID() + EXTENSION_POR_TIPO[file.mimetype])
    }),
    limits: { fileSize: 3 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => {
        if (EXTENSION_POR_TIPO[file.mimetype]) return cb(null, true);
        cb(new Error("FORMATO_IMAGEN"));
    }
}).fields([
    { name: "foto", maxCount: 1 },
    { name: "imagen", maxCount: 1 }
]);

function recibirFoto(req, res, next) {
    subirFoto(req, res, (error) => {
        if (error) {
            if (error.code === "LIMIT_FILE_SIZE") {
                return res.status(413).json({ error: "La foto no puede superar 3 MB" });
            }
            if (error.message === "FORMATO_IMAGEN") {
                return res.status(400).json({ error: "Solo se permiten fotos JPG, PNG o WEBP" });
            }
            console.error("Error subiendo foto:", error.message);
            return res.status(400).json({ error: "No se pudo procesar la foto" });
        }

        req.file = (req.files && ((req.files.foto && req.files.foto[0]) || (req.files.imagen && req.files.imagen[0]))) || undefined;

        req.body = req.body || {};
        if (req.body.foto === undefined) {
            const enlace = req.body.imagen_link ?? req.body.imagen_url;
            if (enlace !== undefined) req.body.foto = enlace;
        }

        if (req.file) {
            res.on("finish", () => {
                if (res.statusCode >= 400) fs.unlink(req.file.path, () => { });
            });
        }
        next();
    });
}

function rutaFoto(req, foto, actual = "") {
    if (req.file) return `/uploads/${req.file.filename}`;
    if (foto === undefined) return String(actual || "");
    let texto = String(foto).trim();
    if (texto.startsWith(URL_API + "/uploads/")) texto = texto.slice(URL_API.length);
    return texto;
}

const fotoValida = f => f === "" || f.startsWith("/uploads/") || /^https?:\/\/\S+$/i.test(f);

function borrarFotoLocal(fotoUrl) {
    if (typeof fotoUrl !== "string" || !fotoUrl.startsWith("/uploads/")) return;
    fs.unlink(path.join(CARPETA_UPLOADS, path.basename(fotoUrl)), () => { });
}

function urlFoto(valor) {
    const f = String(valor ?? "");
    return f.startsWith("/uploads/") ? `${URL_API}${f}` : f;
}

// ============================================================================
// 5. INTEGRACIÓN CON PASARELA DE PAGOS (WOMPI)
// ============================================================================

async function consultarTransaccionWompi(id) {
    const controlador = new AbortController();
    const temporizador = setTimeout(() => controlador.abort(), 10000);

    try {
        const respuesta = await fetch(`${WOMPI_API_BASE}/transactions/${encodeURIComponent(id)}`, {
            signal: controlador.signal
        });
        if (!respuesta.ok) return null;
        const cuerpo = await respuesta.json();
        return cuerpo && cuerpo.data ? cuerpo.data : null;
    } finally {
        clearTimeout(temporizador);
    }
}

async function verificarPagoWompi(transaccionId, precio) {
    if (typeof transaccionId !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(transaccionId)) {
        return { codigo: 400, error: "Falta el identificador de la transacción de Wompi" };
    }

    let tx;
    try {
        tx = await consultarTransaccionWompi(transaccionId);
    } catch (error) {
        console.error("Error consultando Wompi:", error.message);
        return { codigo: 502, error: "No se pudo verificar el pago con Wompi. Intenta nuevamente" };
    }

    if (!tx) {
        return { codigo: 402, error: "No se encontró la transacción en Wompi" };
    }

    if (String(tx.currency) !== "COP" || Number(tx.amount_in_cents) !== Math.round(Number(precio) * 100)) {
        return { codigo: 402, error: "El monto del pago no coincide con el valor de la cita" };
    }

    if (typeof tx.reference !== "string" || !tx.reference.startsWith("cita-")) {
        return { codigo: 402, error: "La referencia del pago no es válida" };
    }

    const estadoWompi = String(tx.status).toUpperCase();

    if (estadoWompi === "APPROVED") return { estado: "pagado", transaccionId };
    if (estadoWompi === "PENDING") return { estado: "pendiente", transaccionId };

    return { codigo: 402, error: `El pago no fue aprobado (estado: ${estadoWompi})` };
}

// ============================================================================
// 6. MAPEADORES DE FILAS (MYSQL -> JSON LIMPIO)
// ============================================================================

function mapBarberoRow(fila) {
    const activo = normalizarEstadoActivo(fila.activo ?? fila.estado);
    return {
        id: fila.id_barbero ?? fila.id ?? null,
        id_barbero: fila.id_barbero ?? fila.id ?? null,
        nombre: fila.nombre ?? "",
        descripcion: fila.descripcion ?? "",
        especialidad: fila.especialidad ?? fila.descripcion ?? "",
        foto: urlFoto(fila.foto_url ?? fila.foto),
        foto_url: urlFoto(fila.foto_url ?? fila.foto),
        activo,
        estado: activo ? "activo" : "inactivo"
    };
}

function mapServicioRow(fila) {
    const activo = normalizarEstadoActivo(fila.activo ?? fila.estado);
    return {
        id: fila.id_servicio ?? fila.id ?? null,
        id_servicio: fila.id_servicio ?? fila.id ?? null,
        nombre: fila.nombre ?? "",
        descripcion: fila.descripcion ?? "",
        foto: urlFoto(fila.foto_url ?? fila.foto),
        foto_url: urlFoto(fila.foto_url ?? fila.foto),
        imagen_url: urlFoto(fila.foto_url ?? fila.foto),
        precio: Number(fila.precio ?? 0),
        duracion: Number(fila.duracion_min ?? fila.duracion ?? 0),
        duracion_min: Number(fila.duracion_min ?? fila.duracion ?? 0),
        activo,
        estado: activo ? "activo" : "inactivo"
    };
}

function mapProductoRow(fila) {
    const activo = normalizarEstadoActivo(fila.activo);
    return {
        id_producto: fila.id_producto,
        nombre: fila.nombre ?? "",
        descripcion: fila.descripcion ?? "",
        precio: Number(fila.precio ?? 0),
        stock: Number(fila.stock ?? 0),
        foto_url: urlFoto(fila.foto_url),
        activo,
        estado: activo ? "activo" : "inactivo"
    };
}

// ============================================================================
// 7. NOTIFICACIONES AUTOMÁTICAS (CORREO + WHATSAPP)
// ============================================================================

function normalizarTelefonoWhatsApp(telefono) {
    const limpio = String(telefono || "").replace(/\D/g, "");
    if (!limpio) return "";
    if (limpio.length === 10 && limpio.startsWith("3")) {
        return `57${limpio}`;
    }
    return limpio;
}

function construirMensajeCita({ evento, cita, clienteNombre }) {
    const fechaTxt = fechaComoTexto(cita.fecha);
    const horaTxt = String(cita.hora || "").slice(0, 5);
    const precioTxt = Number(cita.precio || 0).toLocaleString("es-CO");

    const titulos = {
        creada: "Confirmación de tu cita en Barbería Élite del Estilo",
        confirmada: "Tu cita ha sido CONFIRMADA",
        cancelada: "Tu cita ha sido CANCELADA",
        completada: "Tu cita fue marcada como COMPLETADA",
        actualizada: "Actualización en el estado de tu cita"
    };

    const asunto = titulos[evento] || "Actualización de tu cita";
    const textoPlano = [
        `*${asunto}*`,
        `Cliente: ${clienteNombre || "Cliente"}`,
        `Servicio: ${cita.servicio}`,
        `Barbero: ${cita.barbero}`,
        `Fecha: ${fechaTxt}`,
        `Hora: ${horaTxt}`,
        `Estado: ${String(cita.estado || evento).toUpperCase()}`,
        `Valor: $${precioTxt} COP`
    ].join("\n");

    const html = `
        <div style="font-family: Arial, sans-serif; max-width: 520px; margin: auto; background: #141210; color: #f3ecd9; padding: 24px; border-radius: 8px; border: 1px solid #c9a24a;">
            <h2 style="color: #eeddab; margin-top: 0;">${escaparHtml(asunto)}</h2>
            <p>Hola <strong>${escaparHtml(clienteNombre || "Cliente")}</strong>, aquí tienes los detalles de tu cita:</p>
            <table style="width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px;">
                <tr><td style="padding: 6px 0; color: #b8ae9c;">Servicio:</td><td style="padding: 6px 0;"><strong>${escaparHtml(cita.servicio)}</strong></td></tr>
                <tr><td style="padding: 6px 0; color: #b8ae9c;">Barbero:</td><td style="padding: 6px 0;"><strong>${escaparHtml(cita.barbero)}</strong></td></tr>
                <tr><td style="padding: 6px 0; color: #b8ae9c;">Fecha:</td><td style="padding: 6px 0;"><strong>${escaparHtml(fechaTxt)}</strong></td></tr>
                <tr><td style="padding: 6px 0; color: #b8ae9c;">Hora:</td><td style="padding: 6px 0;"><strong>${escaparHtml(horaTxt)}</strong></td></tr>
                <tr><td style="padding: 6px 0; color: #b8ae9c;">Estado:</td><td style="padding: 6px 0; color: #eeddab;"><strong>${escaparHtml(String(cita.estado || evento).toUpperCase())}</strong></td></tr>
                <tr><td style="padding: 6px 0; color: #b8ae9c;">Valor:</td><td style="padding: 6px 0;"><strong>$${escaparHtml(precioTxt)} COP</strong></td></tr>
            </table>
            <p style="font-size: 12px; color: #9c9384;">Barbería Élite del Estilo</p>
        </div>
    `;

    return { asunto, textoPlano, html };
}

async function enviarNotificacionWhatsApp(telefono, mensaje) {
    const numero = normalizarTelefonoWhatsApp(telefono);
    if (!numero) return;

    const provider = String(process.env.WHATSAPP_PROVIDER || "").toLowerCase();

    try {
        if (provider === "cloud" && process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_CLOUD_TOKEN) {
            await fetch(`https://graph.facebook.com/v20.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
                method: "POST",
                headers: {
                    "Authorization": `Bearer ${process.env.WHATSAPP_CLOUD_TOKEN}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    messaging_product: "whatsapp",
                    to: numero,
                    type: "text",
                    text: { body: mensaje }
                })
            });
        } else if (provider === "twilio" && process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN) {
            const auth = Buffer.from(`${process.env.TWILIO_ACCOUNT_SID}:${process.env.TWILIO_AUTH_TOKEN}`).toString("base64");
            const body = new URLSearchParams({
                From: process.env.TWILIO_WHATSAPP_FROM || "whatsapp:+14155238886",
                To: `whatsapp:+${numero}`,
                Body: mensaje
            });
            await fetch(`https://api.twilio.com/2010-04-01/Accounts/${process.env.TWILIO_ACCOUNT_SID}/Messages.json`, {
                method: "POST",
                headers: {
                    "Authorization": `Basic ${auth}`,
                    "Content-Type": "application/x-www-form-urlencoded"
                },
                body
            });
        } else if (process.env.WHATSAPP_WEBHOOK_URL) {
            const headers = { "Content-Type": "application/json" };
            if (process.env.WHATSAPP_WEBHOOK_TOKEN) {
                headers["Authorization"] = `Bearer ${process.env.WHATSAPP_WEBHOOK_TOKEN}`;
            }
            await fetch(process.env.WHATSAPP_WEBHOOK_URL, {
                method: "POST",
                headers,
                body: JSON.stringify({ telefono: numero, mensaje })
            });
        } else {
            console.log(`[WhatsApp -> +${numero}]:\n${mensaje}`);
        }
    } catch (err) {
        console.error("Error enviando notificación por WhatsApp:", err.message);
    }
}

async function notificarCitaCliente({ idCita, evento }) {
    try {
        const [filas] = await pool.execute(
            `SELECT c.*, u.nombre AS cliente_nombre, u.correo AS cliente_correo, u.telefono AS cliente_telefono
             FROM CITA c
             LEFT JOIN USUARIO u ON c.id_usuario = u.id_usuario
             WHERE c.id_cita = ? LIMIT 1`,
            [idCita]
        );
        if (filas.length === 0) return;

        const fila = filas[0];
        const correo = fila.cliente_correo;
        const telefono = fila.cliente_telefono;
        const clienteNombre = fila.cliente_nombre || "Cliente";

        const { asunto, textoPlano, html } = construirMensajeCita({
            evento,
            cita: fila,
            clienteNombre
        });

        const tareas = [];

        if (correo && correoValido(correo) && process.env.EMAIL_USER && process.env.EMAIL_PASS) {
            tareas.push(
                transporter.sendMail({
                    from: `"Barbería Élite del Estilo" <${process.env.EMAIL_USER}>`,
                    to: correo,
                    subject: asunto,
                    text: textoPlano,
                    html
                }).catch(err => console.error("Error enviando correo de cita:", err.message))
            );
        }

        if (telefono) {
            tareas.push(enviarNotificacionWhatsApp(telefono, textoPlano));
        }

        await Promise.all(tareas);
    } catch (err) {
        console.error("Error en notificarCitaCliente:", err.message);
    }
}

// ============================================================================
// 8. MIDDLEWARES DE AUTENTICACIÓN Y AUTORIZACIÓN (JWT Y ROLES)
// ============================================================================

function verificarToken(req, res, next) {
    const encabezado = req.headers.authorization;

    if (!encabezado || !encabezado.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Debes iniciar sesión para acceder a este recurso" });
    }

    const token = encabezado.slice(7).trim();

    if (!token) {
        return res.status(401).json({ error: "Token no proporcionado" });
    }

    if (!process.env.JWT_SECRET) {
        console.error("JWT_SECRET no está configurado");
        return res.status(500).json({ error: "Error de configuración del servidor" });
    }

    try {
        const datos = jwt.verify(token, process.env.JWT_SECRET);

        if (!Number.isInteger(datos.id_usuario) || typeof datos.correo !== "string") {
            return res.status(401).json({ error: "Token inválido" });
        }

        req.usuario = {
            id_usuario: datos.id_usuario,
            correo: datos.correo,
            rol: datos.rol
        };

        next();
    } catch (error) {
        const vencido = error && error.name === "TokenExpiredError";
        return res.status(401).json({
            error: vencido ? "Tu sesión venció. Inicia sesión nuevamente" : "Token inválido. Inicia sesión nuevamente",
            codigo: vencido ? "TOKEN_VENCIDO" : "TOKEN_INVALIDO"
        });
    }
}

async function verificarAdministrador(req, res, next) {
    try {
        const [usuarios] = await pool.execute(
            `SELECT id_usuario, rol, estado FROM USUARIO WHERE id_usuario = ? LIMIT 1`,
            [req.usuario.id_usuario]
        );

        if (usuarios.length === 0) {
            return res.status(401).json({ error: "Usuario no encontrado" });
        }

        const usuario = usuarios[0];

        if (String(usuario.estado).toLowerCase() !== "activo" || String(usuario.rol).toLowerCase() !== "administrador") {
            return res.status(403).json({ error: "No tienes permisos de administrador" });
        }

        next();
    } catch (error) {
        console.error("Error verificando administrador:", error.message);
        return res.status(500).json({ error: "No se pudieron verificar los permisos" });
    }
}

// ============================================================================
// 9. RUTAS PÚBLICAS (SIN AUTENTICACIÓN)
// ============================================================================

app.get("/", (req, res) => {
    res.status(200).json({ mensaje: "API de Barbería Élite del Estilo funcionando" });
});

async function consultarBarberosOcupados(req, res) {
    try {
        const [filas] = await pool.execute(
            `SELECT nombre FROM BARBERO WHERE activo = 1 ORDER BY nombre`
        );
        return res.status(200).json(filas.map(f => f.nombre));
    } catch (error) {
        console.error("Error al consultar barberos ocupados:", error.message);
        return res.status(500).json([]);
    }
}

app.get("/usuarios/barberos-ocupados", consultarBarberosOcupados);
app.get("/usuario/barberos-ocupados", consultarBarberosOcupados);

app.get("/public/barberos", async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_barbero, nombre, descripcion, foto_url, activo FROM BARBERO WHERE activo = 1 ORDER BY nombre`
        );
        return res.status(200).json(filas.map(mapBarberoRow));
    } catch (error) {
        console.error("Error al consultar barberos públicos:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los barberos disponibles" });
    }
});

async function listarServiciosPublicos(req, res) {
    try {
        const [filas] = await pool.execute(
            `SELECT id_servicio, nombre, descripcion, foto_url, precio, duracion_min, activo FROM SERVICIO WHERE activo = 1 ORDER BY nombre`
        );
        return res.status(200).json(filas.map(mapServicioRow));
    } catch (error) {
        console.error("Error al consultar servicios públicos:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los servicios disponibles" });
    }
}

app.get("/public/servicios", listarServiciosPublicos);
app.get("/servicios", listarServiciosPublicos);

app.get("/public/disponibilidad", async (req, res) => {
    try {
        const barbero = String(req.query.barbero || "").trim();
        const fecha = String(req.query.fecha || "").trim();

        if (!barbero || !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
            return res.status(400).json({ error: "Barbero y fecha (AAAA-MM-DD) son obligatorios" });
        }

        const fechaObj = new Date(`${fecha}T00:00:00`);
        if (Number.isNaN(fechaObj.getTime())) {
            return res.status(400).json({ error: "Fecha inválida" });
        }

        if (fechaObj.getDay() === 4) {
            return res.status(200).json({
                disponible: false,
                motivo: "Los jueves no hay atención.",
                horas: []
            });
        }

        const bloqueos = await consultarBloqueosBarbero(barbero, fecha);
        const bloqueoDiaCompleto = bloqueos.find(b => !b.hora_inicio || !b.hora_fin);

        if (bloqueoDiaCompleto) {
            return res.status(200).json({
                disponible: false,
                motivo: `Barbero no disponible: ${bloqueoDiaCompleto.motivo || "Incapacidad / ausencia programada"}`,
                horas: []
            });
        }

        const [ocupadas] = await pool.execute(
            `SELECT TIME_FORMAT(hora, '%H:%i') AS hora
             FROM CITA
             WHERE LOWER(barbero) = LOWER(?)
               AND fecha = ?
               AND LOWER(estado) NOT IN ('completada', 'cancelada')`,
            [barbero, fecha]
        );

        const horasOcupadas = new Set(ocupadas.map(r => r.hora));

        const bloques = [];
        for (let h = 10; h <= 21; h++) {
            const horaStr = `${String(h).padStart(2, "0")}:00`;
            const bloqueadaPorAdmin = bloqueos.some(
                b => horaStr >= b.hora_inicio && horaStr < b.hora_fin
            );

            bloques.push({
                hora: horaStr,
                ocupada: horasOcupadas.has(horaStr) || bloqueadaPorAdmin
            });
        }

        return res.status(200).json({
            disponible: true,
            horas: bloques
        });
    } catch (error) {
        console.error("Error consultando disponibilidad:", error.message);
        return res.status(500).json({ error: "No se pudo consultar la disponibilidad" });
    }
});

app.get("/public/productos", async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_producto, nombre, descripcion, precio, stock, foto_url, activo
             FROM PRODUCTO
             WHERE activo = 1
             ORDER BY id_producto DESC`
        );

        return res.status(200).json(
            filas.map(f => ({
                ...f,
                foto_url: urlFoto(f.foto_url)
            }))
        );
    } catch (error) {
        console.error("Error al consultar productos públicos:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los productos disponibles" });
    }
});

app.post("/public/pedidos", async (req, res) => {
    let conexion = null;
    try {
        const { cliente_nombre, cliente_telefono, items, id_usuario } = req.body || {};

        if (!cliente_nombre || !cliente_telefono || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ error: "Completa tus datos y agrega al menos un producto al carrito." });
        }

        conexion = await pool.getConnection();
        await conexion.beginTransaction();

        let totalCalculado = 0;
        const detalleVerificado = [];

        for (const item of items) {
            const [rows] = await conexion.execute(
                `SELECT id_producto, nombre, precio, stock FROM PRODUCTO WHERE id_producto = ? AND activo = 1 FOR UPDATE`,
                [item.id_producto]
            );

            if (rows.length === 0) {
                throw invalido(`El producto "${item.nombre}" ya no está disponible.`);
            }

            const prod = rows[0];
            const cant = Number(item.cantidad);

            if (!Number.isInteger(cant) || cant <= 0) {
                throw invalido("Cantidad inválida en el carrito.");
            }

            if (prod.stock < cant) {
                throw invalido(`Stock insuficiente para ${prod.nombre}. Disponibles: ${prod.stock}`);
            }

            await conexion.execute(
                `UPDATE PRODUCTO SET stock = stock - ? WHERE id_producto = ?`,
                [cant, prod.id_producto]
            );

            const subtotal = Number(prod.precio) * cant;
            totalCalculado += subtotal;

            detalleVerificado.push({
                id_producto: prod.id_producto,
                nombre: prod.nombre,
                precio: Number(prod.precio),
                cantidad: cant,
                subtotal
            });
        }

        const clienteNombreN = cliente_nombre.trim();

        const [pedidoRes] = await conexion.execute(
            `INSERT INTO PEDIDO (id_usuario, cliente_nombre, cliente_telefono, detalle_productos, total) VALUES (?, ?, ?, ?, ?)`,
            [id_usuario || null, clienteNombreN, cliente_telefono.trim(), JSON.stringify(detalleVerificado), totalCalculado]
        );

        await conexion.commit();

        await registrarAuditoriaBD({
            idUsuario: id_usuario || null,
            accion: "NUEVO PEDIDO TIENDA",
            tablaAfectada: "pedido",
            idRegistro: pedidoRes.insertId,
            descripcion: `Pedido #${pedidoRes.insertId} de ${clienteNombreN} por $${totalCalculado}`,
            datosNuevos: detalleVerificado,
            req
        });

        return res.status(201).json({
            mensaje: "¡Pedido reservado con éxito! Puedes reclamarlo y pagarlo en la barbería.",
            id_pedido: pedidoRes.insertId,
            total: totalCalculado
        });
    } catch (error) {
        if (conexion) await conexion.rollback();
        if (error.validacion) return res.status(400).json({ error: error.message });
        console.error("Error procesando pedido:", error.message);
        return res.status(500).json({ error: "No se pudo procesar tu pedido." });
    } finally {
        if (conexion) conexion.release();
    }
});

app.get("/public/descuentos", async (req, res) => {
    try {
        const hoy = fechaComoTexto(new Date());
        const [filas] = await pool.execute(
            `SELECT id_descuento, titulo, descripcion, porcentaje, monto_fijo, codigo,
                    DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                    DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fecha_fin,
                    activo
             FROM DESCUENTO
             WHERE activo = 1
               AND (fecha_inicio IS NULL OR ? >= fecha_inicio)
               AND (fecha_fin IS NULL OR ? <= fecha_fin)
             ORDER BY id_descuento DESC`,
            [hoy, hoy]
        );
        return res.json(filas);
    } catch (error) {
        console.error("Error consultando descuentos públicos:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar las alertas de descuento" });
    }
});

// ============================================================================
// 10. RUTAS DE USUARIOS Y AUTENTICACIÓN
// ============================================================================

app.get("/usuarios", verificarToken, async (req, res) => {
    try {
        const [usuarios] = await pool.execute(
            `SELECT id_usuario, nombre, correo, estado, rol FROM USUARIO WHERE id_usuario = ? LIMIT 1`,
            [req.usuario.id_usuario]
        );

        if (usuarios.length === 0) {
            return res.status(404).json({ error: "El usuario no existe" });
        }

        return res.status(200).json(usuarios);
    } catch (error) {
        console.error("Error al consultar usuario:", error.message);
        return res.status(500).json({ error: "Error al consultar el usuario" });
    }
});

// 10.2 Registro de nueva cuenta (Cliente / Barbero / Administrador)
app.post("/usuarios", limiteAutenticacion, async (req, res) => {
    try {
        const columnas = await obtenerColumnasUsuario();
        const body = req.body || {};
        const {
            nombre,
            usuario,
            correo,
            telefono,
            nacimiento,
            contraseña,
            contrasena,
            password,
            codigoAdmin = "",
            codigoBarbero = "",
            barberoAsociado = ""
        } = body;

        const clavePlana = contraseña ?? contrasena ?? password;

        if (
            typeof nombre !== "string" ||
            typeof usuario !== "string" ||
            typeof correo !== "string" ||
            typeof telefono !== "string" ||
            typeof nacimiento !== "string" ||
            typeof clavePlana !== "string" ||
            typeof codigoAdmin !== "string" ||
            typeof codigoBarbero !== "string" ||
            typeof barberoAsociado !== "string"
        ) {
            return res.status(400).json({ error: "Completa todos los campos obligatorios" });
        }

        const nombreN = nombre.trim();
        const usuarioN = usuario.trim();
        const correoN = correo.trim().toLowerCase();
        const telefonoN = telefono.trim();

        let nacimientoN = nacimiento.trim();
        const matchFecha = nacimientoN.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (matchFecha) {
            nacimientoN = `${matchFecha[3]}-${matchFecha[2]}-${matchFecha[1]}`;
        }

        const codAdmin = codigoAdmin.trim();
        const codBarbero = codigoBarbero.trim();
        const barberoN = barberoAsociado.trim();

        if (nombreN.length < 2 || nombreN.length > 60) {
            return res.status(400).json({ error: "El nombre debe tener entre 2 y 60 caracteres", campo: "nombre" });
        }

        if (!usuarioValido(usuarioN)) {
            return res.status(400).json({
                error: "El usuario debe tener de 3 a 50 caracteres: letras, números, punto, guion o guion bajo",
                campo: "usuario"
            });
        }

        if (correoN.length > 254 || !correoValido(correoN)) {
            return res.status(400).json({ error: "Debes ingresar un correo válido", campo: "correo" });
        }

        if (!telefonoValido(telefonoN)) {
            return res.status(400).json({ error: "Ingresa un teléfono válido", campo: "telefono" });
        }

        if (!fechaNacimientoValida(nacimientoN)) {
            return res.status(400).json({ error: "Ingresa una fecha de nacimiento válida", campo: "nacimiento" });
        }

        if (clavePlana.length < 8) {
            return res.status(400).json({ error: "La contraseña debe tener al menos 8 caracteres", campo: "password" });
        }

        if (Buffer.byteLength(clavePlana, "utf8") > 72) {
            return res.status(400).json({ error: "La contraseña no puede superar los 72 bytes", campo: "password" });
        }

        const quiereAdmin = codAdmin !== "";
        const quiereBarbero = codBarbero !== "";

        if (quiereAdmin && quiereBarbero) {
            return res.status(400).json({
                error: "Usa solo un código de acceso: el de administrador o el de barbero, no ambos",
                campo: "codigoAdmin"
            });
        }

        if (quiereAdmin) {
            if (!process.env.CODIGO_ADMINISTRADOR) {
                console.error("Falta CODIGO_ADMINISTRADOR en el .env");
                return res.status(500).json({ error: "Error de configuración del servidor" });
            }
            if (!textoSeguroIgual(codAdmin, process.env.CODIGO_ADMINISTRADOR)) {
                return res.status(403).json({ error: "El código de administrador no es válido", campo: "codigoAdmin" });
            }
        }

        if (quiereBarbero) {
            if (!process.env.CODIGO_BARBERO) {
                console.error("Falta CODIGO_BARBERO en el .env");
                return res.status(500).json({ error: "Error de configuración del servidor" });
            }
            if (!textoSeguroIgual(codBarbero, process.env.CODIGO_BARBERO)) {
                return res.status(403).json({ error: "El código de barbero no es válido", campo: "codigoBarbero" });
            }
            if (!barberoN || barberoN.length > 60) {
                return res.status(400).json({ error: "Selecciona a cuál barbero corresponde esta cuenta", campo: "barberoAsociado" });
            }
        }

        const rol = quiereAdmin ? "administrador" : (quiereBarbero ? "barbero" : "cliente");

        let idRolAsignado = null;
        if (columnas.has("id_rol")) {
            const [rolesDB] = await pool.execute(
                `SELECT id_rol FROM rol WHERE LOWER(nombre) = LOWER(?) LIMIT 1`,
                [rol]
            );

            if (rolesDB.length === 0) {
                return res.status(400).json({
                    error: `El rol "${rol}" no existe en la tabla rol.`
                });
            }

            idRolAsignado = Number(rolesDB[0].id_rol);
        }

        if (columnas.has("usuario")) {
            const [usuarioExistente] = await pool.execute(
                `SELECT id_usuario FROM USUARIO WHERE usuario = ? LIMIT 1`,
                [usuarioN]
            );
            if (usuarioExistente.length > 0) {
                return res.status(409).json({ error: "Ese nombre de usuario ya está registrado", campo: "usuario" });
            }
        }

        if (quiereBarbero && barberoN) {
            const [barberoExistente] = await pool.execute(
                `SELECT id_barbero FROM BARBERO WHERE nombre = ? LIMIT 1`,
                [barberoN]
            );
            if (barberoExistente.length === 0) {
                await pool.execute(
                    `INSERT INTO BARBERO (nombre, descripcion, foto_url, activo) VALUES (?, '', '', 1)`,
                    [barberoN]
                );
            }
        }

        const passwordHash = await bcrypt.hash(clavePlana, 12);
        const columnaClave = columnas.has("contraseña") ? "contraseña" : "contrasena";

        const candidatos = [
            ["nombre", nombreN],
            ["usuario", usuarioN],
            ["correo", correoN],
            ["telefono", telefonoN],
            ["nacimiento", nacimientoN],
            [columnaClave, passwordHash],
            ["estado", "activo"],
            ["rol", rol],
            ["id_rol", idRolAsignado],
            ["barbero_nombre", quiereBarbero ? barberoN : null]
        ];

        const camposInsertar = candidatos.filter(([col]) => columnas.has(col));
        if (camposInsertar.length === 0) {
            return res.status(500).json({ error: "No se encontraron columnas compatibles en USUARIO" });
        }

        const [resultado] = await pool.execute(
            `INSERT INTO USUARIO (${camposInsertar.map(([c]) => `\`${c}\``).join(", ")}) VALUES (${camposInsertar.map(() => "?").join(", ")})`,
            camposInsertar.map(([, v]) => v)
        );

        await registrarAuditoriaBD({
            idUsuario: resultado.insertId,
            accion: "REGISTRO DE USUARIO",
            tablaAfectada: "usuario",
            idRegistro: resultado.insertId,
            descripcion: `Nueva cuenta creada: ${nombreN} (${rol})`,
            datosNuevos: { nombre: nombreN, correo: correoN, rol },
            req
        });

        return res.status(201).json({
            mensaje: "Registro exitoso. Ya puedes iniciar sesión.",
            rol,
            usuario: {
                id_usuario: resultado.insertId,
                nombre: nombreN,
                correo: correoN,
                rol
            }
        });
    } catch (error) {
        console.error("Error al registrar usuario:", error.code || "", error.sqlMessage || error.message);
        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({ error: "Ese correo o usuario ya está registrado" });
        }
        if (error.code === "ER_BAD_FIELD_ERROR") {
            return res.status(500).json({ error: `Columna faltante en base de datos: ${error.sqlMessage}` });
        }
        if (error.code === "ER_NO_REFERENCED_ROW_2" || error.code === "ER_NO_REFERENCED_ROW") {
            return res.status(400).json({
                error: "El rol asignado no existe en la tabla rol. Verifica los registros de roles en la base de datos."
            });
        }
        return res.status(500).json({ error: "No se pudo registrar la cuenta" });
    }
});

async function manejarLogin(req, res) {
    try {
        const { correo, contraseña, contrasena } = req.body || {};
        const passwordIngresada = contraseña || contrasena;

        if (typeof correo !== "string" || typeof passwordIngresada !== "string") {
            return res.status(400).json({ error: "Correo y contraseña son obligatorios" });
        }

        const correoN = correo.trim().toLowerCase();

        if (!correoValido(correoN)) {
            return res.status(400).json({ error: "Debes ingresar un correo válido" });
        }

        const [usuarios] = await pool.execute(
            `SELECT * FROM USUARIO WHERE correo = ? LIMIT 1`,
            [correoN]
        );

        if (usuarios.length === 0) {
            await bcrypt.compare(passwordIngresada, HASH_FALSO);
            return res.status(401).json({ error: "Correo o contraseña incorrectos" });
        }

        const usuario = usuarios[0];
        const hashBD = usuario.contraseña || usuario.contrasena;
        const ok = await bcrypt.compare(passwordIngresada, hashBD);

        if (!ok) {
            return res.status(401).json({ error: "Correo o contraseña incorrectos" });
        }

        if (bandera(usuario.bloqueado)) {
            return res.status(403).json({ error: "Tu cuenta está bloqueada. Contacta al administrador" });
        }

        if (String(usuario.estado || "").toLowerCase() !== "activo") {
            return res.status(403).json({ error: "La cuenta no está activa" });
        }

        if (!process.env.JWT_SECRET) {
            return res.status(500).json({ error: "Error de configuración del servidor" });
        }

        const token = jwt.sign(
            { id_usuario: usuario.id_usuario, correo: usuario.correo, rol: usuario.rol },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN || "15m" }
        );

        await registrarAuditoriaBD({
            idUsuario: usuario.id_usuario,
            accion: "INICIO DE SESIÓN",
            tablaAfectada: "usuario",
            idRegistro: usuario.id_usuario,
            descripcion: `El usuario ${usuario.nombre} (${usuario.rol}) inició sesión`,
            req
        });

        return res.status(200).json({
            mensaje: "Inicio de sesión exitoso",
            token,
            tipo: "Bearer",
            usuario: {
                id_usuario: usuario.id_usuario,
                nombre: usuario.nombre,
                usuario: usuario.usuario || null,
                correo: usuario.correo,
                estado: usuario.estado,
                rol: usuario.rol,
                barberoNombre: usuario.barbero_nombre || null
            }
        });
    } catch (error) {
        console.error("Error al iniciar sesión:", error.message);
        return res.status(500).json({ error: "Error al iniciar sesión" });
    }
}

app.post("/login", limiteAutenticacion, manejarLogin);
app.post("/auth/login", limiteAutenticacion, manejarLogin);

app.post("/auth/google", async (req, res) => {
    try {
        const { token } = req.body;
        if (!token) {
            return res.status(400).json({ error: "No se proporcionó el token de Google" });
        }

        const ticket = await client.verifyIdToken({
            idToken: token,
            audience: GOOGLE_CLIENT_ID
        });

        const payload = ticket.getPayload();
        const correo = payload.email;
        const nombre = payload.name;

        if (!correo) {
            return res.status(400).json({ error: "No se pudo obtener el correo de Google" });
        }

        const [usuarios] = await pool.execute(`SELECT * FROM USUARIO WHERE correo = ? LIMIT 1`, [correo]);
        let usuario;

        if (usuarios.length > 0) {
            usuario = usuarios[0];
            if (String(usuario.estado || "").toLowerCase() !== "activo") {
                return res.status(403).json({ error: "La cuenta está inactiva o bloqueada" });
            }
        } else {
            const [resultado] = await pool.execute(
                `INSERT INTO USUARIO (nombre, correo, contraseña, estado, rol) VALUES (?, ?, ?, 'activo', 'cliente')`,
                [nombre, correo, HASH_FALSO]
            );

            const [nuevoUsuario] = await pool.execute(`SELECT * FROM USUARIO WHERE id_usuario = ? LIMIT 1`, [resultado.insertId]);
            usuario = nuevoUsuario[0];
        }

        const jwtToken = jwt.sign(
            { id_usuario: usuario.id_usuario, correo: usuario.correo, rol: usuario.rol },
            process.env.JWT_SECRET,
            { expiresIn: process.env.JWT_EXPIRES_IN || "15m" }
        );

        await registrarAuditoriaBD({
            idUsuario: usuario.id_usuario,
            accion: "INICIO DE SESIÓN",
            tablaAfectada: "usuario",
            idRegistro: usuario.id_usuario,
            descripcion: `El usuario ${usuario.nombre} (${usuario.rol}) inició sesión con Google`,
            req
        });

        return res.status(200).json({
            mensaje: "Inicio de sesión con Google exitoso",
            token: jwtToken,
            usuario: {
                id_usuario: usuario.id_usuario,
                nombre: usuario.nombre,
                correo: usuario.correo,
                rol: usuario.rol
            }
        });
    } catch (error) {
        console.error("Error en autenticación de Google:", error.message);
        return res.status(500).json({ error: "Error al autenticar con Google" });
    }
});

const MENSAJE_RECUPERACION =
    "Si el correo está registrado, recibirás un código de 6 dígitos válido por 2 minutos.";

app.post("/auth/recuperar", limiteAutenticacion, async (req, res) => {
    try {
        const { correo } = req.body || {};

        if (typeof correo !== "string" || !correoValido(correo.trim().toLowerCase())) {
            return res.status(400).json({ error: "Debes ingresar un correo válido" });
        }

        const correoN = correo.trim().toLowerCase();

        const [usuarios] = await pool.execute(
            "SELECT id_usuario, nombre, estado FROM USUARIO WHERE correo = ? LIMIT 1",
            [correoN]
        );

        if (usuarios.length === 0 || String(usuarios[0].estado || "").toLowerCase() !== "activo") {
            return res.status(200).json({ mensaje: MENSAJE_RECUPERACION });
        }

        const usuario = usuarios[0];
        const codigo = String(crypto.randomInt(100000, 1000000));
        const expiracion = new Date(Date.now() + 2 * 60 * 1000);

        await pool.execute(
            "UPDATE USUARIO SET token_recuperacion = ?, token_expiracion = ? WHERE id_usuario = ?",
            [codigo, expiracion, usuario.id_usuario]
        );

        try {
            await transporter.sendMail({
                from: `"Barbería Élite del Estilo" <${process.env.EMAIL_USER}>`,
                to: correoN,
                subject: "Tu código de recuperación (válido por 2 minutos)",
                html: `
                    <div style="font-family: Arial, sans-serif; color: #333; padding: 20px; background: #f4f4f4; border-radius: 8px;">
                        <h2 style="color: #d4af37;">Recuperación de contraseña</h2>
                        <p>Hola <strong>${escaparHtml(usuario.nombre || "Cliente")}</strong>,</p>
                        <p>Tu código de verificación de 6 dígitos es:</p>
                        <div style="background: #111; color: #d4af37; padding: 15px; font-size: 26px; text-align: center; font-weight: bold; border-radius: 5px; letter-spacing: 5px;">
                            ${codigo}
                        </div>
                        <p style="margin-top: 20px; font-size: 13px; color: #c0392b;"><strong>Atención:</strong> este código expira en 2 minutos.</p>
                        <p style="font-size: 12px; color: #777;">Si no solicitaste este cambio, ignora este correo.</p>
                    </div>`
            });
        } catch (errorCorreo) {
            console.error("Error enviando correo de recuperación:", errorCorreo.message);
            await pool.execute(
                "UPDATE USUARIO SET token_recuperacion = NULL, token_expiracion = NULL WHERE id_usuario = ?",
                [usuario.id_usuario]
            );
            return res.status(500).json({ error: "No se pudo enviar el correo. Intenta nuevamente" });
        }

        return res.status(200).json({ mensaje: MENSAJE_RECUPERACION });
    } catch (error) {
        console.error("Error en /auth/recuperar:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "Error interno del servidor" });
    }
});

app.post("/auth/restablecer", async (req, res) => {
    try {
        const { token, nuevaContrasena } = req.body;

        if (!token || !nuevaContrasena) {
            return res.status(400).json({ error: "Faltan datos obligatorios" });
        }

        const [usuarios] = await pool.execute(
            "SELECT id_usuario, token_expiracion FROM USUARIO WHERE token_recuperacion = ?",
            [token]
        );

        if (usuarios.length === 0) {
            return res.status(400).json({ error: "El código ingresado es incorrecto." });
        }

        const usuario = usuarios[0];
        const ahora = new Date();

        if (new Date(usuario.token_expiracion) < ahora) {
            return res.status(400).json({ error: "El código ha expirado. Solicita uno nuevo." });
        }

        const salt = await bcrypt.genSalt(10);
        const hashedPassword = await bcrypt.hash(nuevaContrasena, salt);

        await pool.execute(
            "UPDATE USUARIO SET contraseña = ?, token_recuperacion = NULL, token_expiracion = NULL WHERE id_usuario = ?",
            [hashedPassword, usuario.id_usuario]
        );

        return res.json({ mensaje: "Contraseña actualizada exitosamente. Ya puedes iniciar sesión." });
    } catch (error) {
        console.error("Error al restablecer contraseña:", error);
        return res.status(500).json({ error: "Error interno del servidor al actualizar contraseña" });
    }
});

// ============================================================================
// 11. RUTAS DE CITAS Y CALIFICACIONES DEL CLIENTE
// ============================================================================

app.post("/citas", verificarToken, async (req, res) => {
    let conexion = null;

    try {
        const { servicio, barbero, fecha, hora, metodoPago, transaccionId } = req.body || {};

        if (
            servicio === undefined || servicio === null || !String(servicio).trim() ||
            barbero === undefined || barbero === null || !String(barbero).trim() ||
            typeof fecha !== "string" || typeof hora !== "string"
        ) {
            return res.status(400).json({ error: "Faltan datos obligatorios para registrar la cita" });
        }

        const servicioN = String(servicio).trim();
        const barberoN = String(barbero).trim();
        const fechaN = fecha.trim();
        const horaN = hora.trim().slice(0, 5);

        if (servicioN.length > 255 || barberoN.length > 100) {
            return res.status(400).json({ error: "El servicio o el barbero superan la longitud permitida" });
        }

        if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaN)) {
            return res.status(400).json({ error: "La fecha debe tener el formato AAAA-MM-DD" });
        }

        const f = new Date(`${fechaN}T00:00:00Z`);
        if (Number.isNaN(f.getTime()) || f.toISOString().slice(0, 10) !== fechaN) {
            return res.status(400).json({ error: "La fecha indicada no es válida" });
        }

        const fechaLocal = new Date(`${fechaN}T00:00:00`);
        if (fechaLocal.getDay() === 4) {
            return res.status(400).json({ error: "Los jueves no hay atención en la barbería" });
        }

        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(horaN)) {
            return res.status(400).json({ error: "La hora debe tener el formato HH:MM" });
        }

        const horaEntera = Number(horaN.slice(0, 2));
        if (horaEntera < 10 || horaEntera > 21) {
            return res.status(400).json({ error: "El horario de atención es de 10:00 a 21:00 (10:00 a. m. a 9:00 p. m.)" });
        }

        const idUsuario = req.usuario.id_usuario;
        if (!idUsuario) {
            return res.status(401).json({ error: "No se pudo identificar al usuario" });
        }

        const [serviciosDB] = await pool.execute(
            `SELECT precio FROM SERVICIO WHERE LOWER(nombre) = LOWER(?) AND activo = 1 LIMIT 1`,
            [servicioN]
        );

        if (serviciosDB.length === 0) {
            return res.status(400).json({ error: "El servicio seleccionado no existe o no está disponible" });
        }

        const precioNumerico = Number(serviciosDB[0].precio);

        const bloqueosActivos = await consultarBloqueosBarbero(barberoN, fechaN, horaN);
        if (bloqueosActivos.length > 0) {
            return res.status(409).json({
                error: `El barbero ${barberoN} no está disponible en esa fecha/horario (${bloqueosActivos[0].motivo || "Bloqueado por administración"})`
            });
        }

        const [ocupada] = await pool.execute(
            `SELECT id_cita FROM CITA
             WHERE LOWER(barbero) = LOWER(?)
               AND fecha = ?
               AND TIME_FORMAT(hora, '%H:%i') = ?
               AND LOWER(estado) NOT IN ('completada', 'cancelada')
             LIMIT 1`,
            [barberoN, fechaN, horaN]
        );

        if (ocupada.length > 0) {
            return res.status(409).json({ error: "Ese horario ya está ocupado para este barbero en esa fecha. Elige otro horario" });
        }

        let pago = { metodo: "efectivo", estado: "pendiente", transaccionId: null };
        if (String(metodoPago || "").toLowerCase() === "wompi") {
            const verificacion = await verificarPagoWompi(transaccionId, precioNumerico);
            if (verificacion.error) {
                return res.status(verificacion.codigo).json({ error: verificacion.error });
            }
            pago = { metodo: "wompi", estado: verificacion.estado, transaccionId: verificacion.transaccionId };
        }

        conexion = await pool.getConnection();
        await conexion.beginTransaction();

        const [infoColumnas] = await conexion.query("SHOW COLUMNS FROM CITA");
        const columnas = new Set(infoColumnas.map(c => c.Field));
        const obligatorias = ["id_usuario", "servicio", "barbero", "fecha", "hora", "precio"];
        const faltantes = obligatorias.filter(c => !columnas.has(c));

        if (faltantes.length > 0) {
            await conexion.rollback();
            console.error("La tabla CITA no tiene las columnas esperadas:", faltantes.join(", "));
            return res.status(500).json({ error: "La tabla CITA no tiene las columnas necesarias para registrar la cita" });
        }

        const camposInsertar = [
            ["id_usuario", idUsuario],
            ["servicio", servicioN],
            ["barbero", barberoN],
            ["fecha", fechaN],
            ["hora", horaN],
            ["estado", "pendiente"],
            ["precio", precioNumerico],
            ["metodo_pago", pago.metodo],
            ["estado_pago", pago.estado],
            ["fecha_pago", pago.estado === "pagado" ? new Date() : null],
            ["transaccion_id", pago.transaccionId]
        ].filter(([columna]) => columnas.has(columna));

        if (pago.transaccionId && columnas.has("transaccion_id")) {
            const [repetida] = await conexion.execute(
                `SELECT id_cita FROM CITA WHERE transaccion_id = ? LIMIT 1`,
                [pago.transaccionId]
            );

            if (repetida.length > 0) {
                await conexion.rollback();
                return res.status(409).json({ error: "Esa transacción de pago ya está asociada a otra cita" });
            }
        }

        const [resultado] = await conexion.execute(
            `INSERT INTO CITA (${camposInsertar.map(([c]) => `\`${c}\``).join(", ")}) VALUES (${camposInsertar.map(() => "?").join(", ")})`,
            camposInsertar.map(([, v]) => v)
        );

        if (resultado.affectedRows !== 1 || !resultado.insertId) {
            await conexion.rollback();
            console.error("MySQL no confirmó el INSERT de la cita:", resultado);
            return res.status(500).json({ error: "No se pudo registrar la cita. Intenta nuevamente" });
        }

        const [citas] = await conexion.execute(
            `SELECT * FROM CITA WHERE id_cita = ? AND id_usuario = ? LIMIT 1`,
            [resultado.insertId, idUsuario]
        );

        if (citas.length === 0) {
            await conexion.rollback();
            console.error("La cita se insertó pero no se pudo leer de vuelta. id:", resultado.insertId);
            return res.status(500).json({ error: "No se pudo confirmar el registro de la cita" });
        }

        await conexion.commit();

        await registrarAuditoriaBD({
            idUsuario,
            accion: "NUEVA CITA",
            tablaAfectada: "cita",
            idRegistro: resultado.insertId,
            descripcion: `Cita reservada: ${servicioN} con ${barberoN} el ${fechaN} a las ${horaN}`,
            datosNuevos: { servicio: servicioN, barbero: barberoN, fecha: fechaN, hora: horaN, precio: precioNumerico },
            req
        });

        await notificarCitaCliente({ idCita: resultado.insertId, evento: "creada" });

        return res.status(201).json({ mensaje: "Cita registrada correctamente", cita: citas[0] });
    } catch (error) {
        if (conexion) {
            try { await conexion.rollback(); } catch (_) { }
        }

        console.error("Error al registrar cita:", error.code || "", error.sqlMessage || error.message);

        if (error.code === "ER_NO_REFERENCED_ROW_2" || error.code === "ER_NO_REFERENCED_ROW") {
            return res.status(400).json({ error: "El usuario relacionado no existe" });
        }

        return res.status(500).json({ error: "Error al registrar la cita" });
    } finally {
        if (conexion) conexion.release();
    }
});

app.get("/citas/mias", verificarToken, async (req, res) => {
    try {
        const [citas] = await pool.execute(
            `SELECT * FROM CITA WHERE id_usuario = ? ORDER BY fecha DESC, hora DESC`,
            [req.usuario.id_usuario]
        );

        return res.json(citas.map(c => ({
            ...c,
            fecha: fechaComoTexto(c.fecha),
            hora: String(c.hora).slice(0, 5)
        })));
    } catch (error) {
        console.error("Error consultando mis citas:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudieron consultar tus citas" });
    }
});

app.patch("/citas/:id/reagendar", verificarToken, async (req, res) => {
    const idCita = Number(req.params.id);
    const idUsuario = req.usuario.id_usuario;
    const { fecha, hora } = req.body || {};

    if (!Number.isInteger(idCita) || idCita <= 0 || !fecha || !hora) {
        return res.status(400).json({ error: "Debes indicar la nueva fecha y hora." });
    }

    const fechaN = String(fecha).trim();
    const horaN = String(hora).trim().slice(0, 5);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(fechaN) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(horaN)) {
        return res.status(400).json({ error: "Fecha u hora inválida." });
    }

    const fechaLocal = new Date(`${fechaN}T00:00:00`);
    if (Number.isNaN(fechaLocal.getTime()) || fechaLocal.getDay() === 4) {
        return res.status(400).json({ error: "Los jueves no hay atención en la barbería." });
    }

    const nuevaFechaHora = new Date(`${fechaN}T${horaN}:00`);
    if (Number.isNaN(nuevaFechaHora.getTime())) {
        return res.status(400).json({ error: "Fecha u hora inválida." });
    }

    const ahora = new Date();
    const minAnticipacionMs = 2 * 60 * 60 * 1000;
    if (nuevaFechaHora.getTime() - ahora.getTime() < minAnticipacionMs) {
        return res.status(400).json({
            error: "Debes reagendar con al menos 2 horas de anticipación."
        });
    }

    try {
        const [citas] = await pool.execute(
            `SELECT id_cita, id_usuario, barbero, fecha, hora, estado
             FROM CITA
             WHERE id_cita = ? AND id_usuario = ?
             LIMIT 1`,
            [idCita, idUsuario]
        );

        if (citas.length === 0) {
            return res.status(404).json({ error: "Cita no encontrada." });
        }

        const citaActual = citas[0];
        if (String(citaActual.estado).toLowerCase() !== "pendiente") {
            return res.status(400).json({
                error: "Solo puedes reagendar citas en estado pendiente."
            });
        }

        const bloqueosActivos = await consultarBloqueosBarbero(citaActual.barbero, fechaN, horaN);
        if (bloqueosActivos.length > 0) {
            return res.status(409).json({
                error: `El barbero ${citaActual.barbero} no está disponible en esa fecha/horario.`
            });
        }

        const [choques] = await pool.execute(
            `SELECT id_cita
             FROM CITA
             WHERE LOWER(barbero) = LOWER(?)
               AND fecha = ?
               AND TIME_FORMAT(hora, '%H:%i') = ?
               AND id_cita <> ?
               AND LOWER(estado) NOT IN ('completada', 'cancelada')
             LIMIT 1`,
            [citaActual.barbero, fechaN, horaN, idCita]
        );

        if (choques.length > 0) {
            return res.status(409).json({
                error: "El barbero ya tiene una cita ocupada en esa fecha y hora."
            });
        }

        await pool.execute(
            `UPDATE CITA
             SET fecha = ?, hora = ?
             WHERE id_cita = ? AND id_usuario = ?`,
            [fechaN, horaN, idCita, idUsuario]
        );

        await notificarCitaCliente({ idCita, evento: "actualizada" });

        await registrarAuditoriaBD({
            idUsuario,
            accion: "CITA REAGENDADA",
            tablaAfectada: "cita",
            idRegistro: idCita,
            descripcion: `Cita #${idCita} reagendada para ${fechaN} a las ${horaN}`,
            datosAnteriores: { fecha: fechaComoTexto(citaActual.fecha), hora: String(citaActual.hora).slice(0, 5) },
            datosNuevos: { fecha: fechaN, hora: horaN },
            req
        });

        return res.json({
            mensaje: "Cita reagendada correctamente.",
            cita: {
                id_cita: idCita,
                fecha: fechaN,
                hora: horaN
            }
        });
    } catch (err) {
        console.error("Error al reagendar cita:", err.message);
        return res.status(500).json({ error: "Error interno al reagendar la cita." });
    }
});

app.patch("/citas/:id/pago", verificarToken, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { metodo_pago, transaccion_id } = req.body || {};

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "Identificador de cita inválido" });
        }

        const [citas] = await pool.execute(
            `SELECT * FROM CITA WHERE id_cita = ? AND id_usuario = ? LIMIT 1`,
            [id, req.usuario.id_usuario]
        );

        if (citas.length === 0) {
            return res.status(404).json({ error: "No se encontró la cita" });
        }

        const cita = citas[0];

        if (String(cita.estado_pago || "").toLowerCase() === "pagado") {
            return res.status(409).json({ error: "Esta cita ya está pagada" });
        }

        if (String(metodo_pago || "").toLowerCase() !== "wompi") {
            return res.status(400).json({ error: "El pago en efectivo lo confirma el administrador" });
        }

        const verificacion = await verificarPagoWompi(transaccion_id, Number(cita.precio));
        if (verificacion.error) {
            return res.status(verificacion.codigo).json({ error: verificacion.error });
        }

        const [repetida] = await pool.execute(
            `SELECT id_cita FROM CITA WHERE transaccion_id = ? AND id_cita <> ? LIMIT 1`,
            [verificacion.transaccionId, id]
        );

        if (repetida.length > 0) {
            return res.status(409).json({ error: "Esa transacción ya está asociada a otra cita" });
        }

        await pool.execute(
            `UPDATE CITA SET estado_pago = ?, metodo_pago = 'wompi', transaccion_id = ?, fecha_pago = CASE WHEN ? = 'pagado' THEN COALESCE(fecha_pago, NOW()) ELSE NULL END WHERE id_cita = ? AND id_usuario = ?`,
            [verificacion.estado, verificacion.transaccionId, verificacion.estado, id, req.usuario.id_usuario]
        );

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "ACTUALIZACIÓN DE PAGO",
            tablaAfectada: "cita",
            idRegistro: id,
            descripcion: `Pago de cita #${id} actualizado por Wompi (${verificacion.estado})`,
            datosAnteriores: { estado_pago: cita.estado_pago },
            datosNuevos: { estado_pago: verificacion.estado, metodo_pago: "wompi", transaccion_id: verificacion.transaccionId },
            req
        });

        return res.json({ mensaje: "Pago actualizado correctamente" });
    } catch (error) {
        console.error("Error actualizando pago:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudo actualizar el pago" });
    }
});

app.patch("/citas/:id/cancelar", verificarToken, async (req, res) => {
    try {
        const id = Number(req.params.id);

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "Identificador de cita inválido" });
        }

        const [citas] = await pool.execute(
            `SELECT estado FROM CITA WHERE id_cita = ? AND id_usuario = ? LIMIT 1`,
            [id, req.usuario.id_usuario]
        );

        if (citas.length === 0) {
            return res.status(404).json({ error: "No se encontró la cita" });
        }

        const estado = String(citas[0].estado).toLowerCase();

        if (estado === "completada") {
            return res.status(400).json({ error: "No se puede cancelar una cita ya completada" });
        }

        if (estado === "cancelada") {
            return res.status(409).json({ error: "La cita ya estaba cancelada" });
        }

        await pool.execute(
            `UPDATE CITA SET estado = 'cancelada' WHERE id_cita = ? AND id_usuario = ?`,
            [id, req.usuario.id_usuario]
        );

        await notificarCitaCliente({ idCita: id, evento: "cancelada" });

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "CITA CANCELADA",
            tablaAfectada: "cita",
            idRegistro: id,
            descripcion: `El cliente canceló la cita #${id}`,
            datosAnteriores: { estado },
            datosNuevos: { estado: "cancelada" },
            req
        });

        return res.json({ mensaje: "Cita cancelada correctamente" });
    } catch (error) {
        console.error("Error cancelando cita:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudo cancelar la cita" });
    }
});

app.get("/citas/pendientes-calificar", verificarToken, async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_cita, servicio, barbero, fecha, hora, precio, estado, calificada
             FROM CITA
             WHERE id_usuario = ?
               AND LOWER(estado) = 'completada'
               AND COALESCE(calificada, 0) = 0
             ORDER BY fecha DESC, hora DESC`,
            [req.usuario.id_usuario]
        );

        return res.json(filas.map(c => ({
            ...c,
            fecha: fechaComoTexto(c.fecha),
            hora: String(c.hora || "").slice(0, 5)
        })));
    } catch (error) {
        console.error("Error consultando citas pendientes de calificar:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar las citas pendientes de calificación" });
    }
});

app.post("/citas/:id/calificar", verificarToken, async (req, res) => {
    let conexion = null;
    try {
        const idCita = Number(req.params.id);
        const puntaje = Number((req.body || {}).puntaje);
        const comentario = String((req.body || {}).comentario || "").trim();

        if (!Number.isInteger(idCita) || idCita <= 0) {
            return res.status(400).json({ error: "Identificador de cita inválido" });
        }

        if (!Number.isInteger(puntaje) || puntaje < 1 || puntaje > 5) {
            return res.status(400).json({ error: "El puntaje debe ser un número entero entre 1 y 5" });
        }

        if (comentario.length > 600) {
            return res.status(400).json({ error: "El comentario no puede superar los 600 caracteres" });
        }

        conexion = await pool.getConnection();
        await conexion.beginTransaction();

        const [citas] = await conexion.execute(
            `SELECT id_cita, id_usuario, servicio, barbero, estado, COALESCE(calificada, 0) AS calificada
             FROM CITA
             WHERE id_cita = ? AND id_usuario = ?
             LIMIT 1 FOR UPDATE`,
            [idCita, req.usuario.id_usuario]
        );

        if (citas.length === 0) {
            await conexion.rollback();
            return res.status(404).json({ error: "Cita no encontrada" });
        }

        const cita = citas[0];
        if (String(cita.estado).toLowerCase() !== "completada") {
            await conexion.rollback();
            return res.status(400).json({ error: "Solo puedes calificar citas que ya fueron completadas" });
        }

        if (Number(cita.calificada) === 1) {
            await conexion.rollback();
            return res.status(409).json({ error: "Esta cita ya fue calificada" });
        }

        const [ins] = await conexion.execute(
            `INSERT INTO CALIFICACION (id_cita, id_usuario, barbero_nombre, servicio_nombre, puntaje, comentario)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [idCita, req.usuario.id_usuario, cita.barbero, cita.servicio, puntaje, comentario || null]
        );

        await conexion.execute(
            `UPDATE CITA SET calificada = 1 WHERE id_cita = ?`,
            [idCita]
        );

        await conexion.commit();

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "CALIFICACIÓN DE CITA",
            tablaAfectada: "calificacion",
            idRegistro: ins.insertId,
            descripcion: `Cita #${idCita} calificada con ${puntaje}/5 para ${cita.barbero}`,
            datosNuevos: { id_cita: idCita, puntaje, comentario },
            req
        });

        return res.status(201).json({
            mensaje: "¡Gracias por tu calificación!",
            id_calificacion: ins.insertId
        });
    } catch (error) {
        if (conexion) await conexion.rollback();
        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({ error: "Esta cita ya tiene una calificación registrada" });
        }
        console.error("Error guardando calificación:", error.message);
        return res.status(500).json({ error: "No se pudo guardar la calificación" });
    } finally {
        if (conexion) conexion.release();
    }
});

// ============================================================================
// 12. RUTAS DEL PANEL DE BARBERO
// ============================================================================

async function obtenerNombreBarbero(idUsuario) {
    const [filas] = await pool.execute(
        `SELECT * FROM USUARIO WHERE id_usuario = ? LIMIT 1`,
        [idUsuario]
    );

    if (filas.length === 0) return null;

    const u = filas[0];
    if (String(u.rol).toLowerCase() !== "barbero" || String(u.estado).toLowerCase() !== "activo") {
        return null;
    }

    return u.barbero_nombre || u.nombre;
}

app.get("/barbero/perfil", verificarToken, async (req, res) => {
    try {
        const [usuarios] = await pool.execute(
            "SELECT id_usuario, nombre, correo, estado, rol, barbero_nombre FROM USUARIO WHERE id_usuario = ?",
            [req.usuario.id_usuario]
        );

        if (usuarios.length === 0) {
            return res.status(404).json({ error: "Usuario no encontrado" });
        }

        return res.json({ usuario: usuarios[0] });
    } catch (error) {
        console.error("Error al obtener perfil de barbero:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "Error interno del servidor" });
    }
});

app.get("/barbero/citas", verificarToken, async (req, res) => {
    try {
        const [usuarios] = await pool.execute("SELECT * FROM USUARIO WHERE id_usuario = ?", [req.usuario.id_usuario]);
        if (usuarios.length === 0) {
            return res.status(404).json({ error: "Usuario no encontrado" });
        }

        const usuario = usuarios[0];
        if (String(usuario.rol).toLowerCase() !== "barbero") {
            return res.status(403).json({ error: "Esta cuenta no es de barbero" });
        }

        const nombreBarbero = usuario.barbero_nombre || usuario.nombre;
        if (!nombreBarbero) {
            return res.status(403).json({ error: "No se pudo identificar el nombre del barbero" });
        }

        const primerNombre = nombreBarbero.trim().split(" ")[0];

        const [citas] = await pool.execute(
            `SELECT c.*, u.nombre AS nombre_cliente
             FROM CITA c
             LEFT JOIN USUARIO u ON c.id_usuario = u.id_usuario
             WHERE c.barbero LIKE ? OR c.barbero LIKE ?
             ORDER BY c.fecha DESC, c.hora DESC`,
            [`%${nombreBarbero}%`, `%${primerNombre}%`]
        );

        return res.json(citas.map(c => ({
            ...c,
            fecha: fechaComoTexto(c.fecha),
            hora: String(c.hora).slice(0, 5)
        })));
    } catch (error) {
        console.error("Error consultando citas del barbero:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudieron consultar las citas del barbero" });
    }
});

app.patch("/barbero/citas/:id/estado", verificarToken, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const estado = String((req.body || {}).estado || "").toLowerCase();

        const previoRequerido = {
            confirmada: ["pendiente"],
            completada: ["confirmada"],
            cancelada: ["pendiente", "confirmada"]
        };

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "Identificador de cita inválido" });
        }

        if (!previoRequerido[estado]) {
            return res.status(400).json({ error: "Estado de cita no válido" });
        }

        const nombreBarbero = await obtenerNombreBarbero(req.usuario.id_usuario);
        if (!nombreBarbero) {
            return res.status(403).json({ error: "Esta cuenta no es de un barbero activo" });
        }

        const [citas] = await pool.execute(
            `SELECT estado FROM CITA WHERE id_cita = ? AND LOWER(barbero) = LOWER(?) LIMIT 1`,
            [id, nombreBarbero]
        );

        if (citas.length === 0) {
            return res.status(404).json({ error: "No se encontró la cita" });
        }

        const actual = String(citas[0].estado).toLowerCase();
        if (!previoRequerido[estado].includes(actual)) {
            return res.status(409).json({ error: `No se puede pasar una cita ${actual} a ${estado}` });
        }

        await pool.execute(`UPDATE CITA SET estado = ? WHERE id_cita = ?`, [estado, id]);

        await notificarCitaCliente({ idCita: id, evento: estado });

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "CAMBIO ESTADO CITA",
            tablaAfectada: "cita",
            idRegistro: id,
            descripcion: `Cita #${id} cambió a estado "${estado}" por barbero ${nombreBarbero}`,
            datosAnteriores: { estado: actual },
            datosNuevos: { estado },
            req
        });

        return res.json({ mensaje: "Estado de la cita actualizado correctamente" });
    } catch (error) {
        console.error("Error actualizando cita del barbero:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudo actualizar el estado de la cita" });
    }
});

app.post("/barbero/solicitudes-bloqueo", verificarToken, async (req, res) => {
    try {
        const nombreBarbero = await obtenerNombreBarbero(req.usuario.id_usuario);
        if (!nombreBarbero) {
            return res.status(403).json({ error: "Esta cuenta no pertenece a un barbero activo" });
        }

        const { fecha_inicio, fecha_fin, hora_inicio, hora_fin, motivo } = req.body || {};

        if (!fecha_inicio || !/^\d{4}-\d{2}-\d{2}$/.test(String(fecha_inicio))) {
            return res.status(400).json({ error: "La fecha de inicio (AAAA-MM-DD) es obligatoria" });
        }

        const fechaFinN = fecha_fin && /^\d{4}-\d{2}-\d{2}$/.test(String(fecha_fin))
            ? String(fecha_fin)
            : String(fecha_inicio);

        if (fechaFinN < String(fecha_inicio)) {
            return res.status(400).json({ error: "La fecha final no puede ser anterior a la fecha inicial" });
        }

        if (!motivo || String(motivo).trim().length < 5) {
            return res.status(400).json({ error: "Describe brevemente el motivo de la incapacidad o ausencia" });
        }

        const hInicio = hora_inicio ? String(hora_inicio).trim().slice(0, 5) : null;
        const hFin = hora_fin ? String(hora_fin).trim().slice(0, 5) : null;

        if ((hInicio && !hFin) || (!hInicio && hFin)) {
            return res.status(400).json({ error: "Si bloqueas por horas, indica hora de inicio y hora de fin" });
        }

        if (hInicio && hFin) {
            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hInicio) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hFin)) {
                return res.status(400).json({ error: "Formato de hora inválido (HH:MM)" });
            }
            if (hFin <= hInicio) {
                return res.status(400).json({ error: "La hora final debe ser mayor que la hora inicial" });
            }
        }

        const [resultado] = await pool.execute(
            `INSERT INTO SOLICITUD_BLOQUEO (id_usuario, barbero_nombre, fecha_inicio, fecha_fin, hora_inicio, hora_fin, motivo)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [req.usuario.id_usuario, nombreBarbero, fecha_inicio, fechaFinN, hInicio, hFin, String(motivo).trim()]
        );

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "SOLICITUD INCAPACIDAD",
            tablaAfectada: "solicitud_bloqueo",
            idRegistro: resultado.insertId,
            descripcion: `Barbero ${nombreBarbero} solicitó bloqueo del ${fecha_inicio} al ${fechaFinN}`,
            datosNuevos: { fecha_inicio, fecha_fin: fechaFinN, hora_inicio: hInicio, hora_fin: hFin, motivo },
            req
        });

        return res.status(201).json({
            mensaje: "Solicitud enviada al administrador correctamente",
            id_solicitud: resultado.insertId
        });
    } catch (error) {
        console.error("Error creando solicitud de bloqueo:", error.message);
        return res.status(500).json({ error: "No se pudo enviar la solicitud" });
    }
});

app.get("/barbero/solicitudes-bloqueo", verificarToken, async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_solicitud, barbero_nombre,
                    DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                    DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fecha_fin,
                    TIME_FORMAT(hora_inicio, '%H:%i') AS hora_inicio,
                    TIME_FORMAT(hora_fin, '%H:%i') AS hora_fin,
                    motivo, estado, comentario_admin, fecha_creacion
             FROM SOLICITUD_BLOQUEO
             WHERE id_usuario = ?
             ORDER BY id_solicitud DESC`,
            [req.usuario.id_usuario]
        );
        return res.json(filas);
    } catch (error) {
        console.error("Error consultando solicitudes del barbero:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar tus solicitudes" });
    }
});

app.get("/barbero/calificaciones", verificarToken, async (req, res) => {
    try {
        const nombreBarbero = await obtenerNombreBarbero(req.usuario.id_usuario);
        if (!nombreBarbero) {
            return res.status(403).json({ error: "Esta cuenta no pertenece a un barbero activo" });
        }

        const primerNombre = nombreBarbero.trim().split(" ")[0];

        const [filas] = await pool.execute(
            `SELECT cal.*, u.nombre AS nombre_cliente
             FROM CALIFICACION cal
             LEFT JOIN USUARIO u ON cal.id_usuario = u.id_usuario
             WHERE cal.barbero_nombre LIKE ? OR cal.barbero_nombre LIKE ?
             ORDER BY cal.fecha_creacion DESC`,
            [`%${nombreBarbero}%`, `%${primerNombre}%`]
        );

        const promedio = filas.length > 0
            ? Number((filas.reduce((acc, r) => acc + Number(r.puntaje || 0), 0) / filas.length).toFixed(2))
            : 0;

        return res.json({
            promedio,
            total: filas.length,
            calificaciones: filas
        });
    } catch (error) {
        console.error("Error consultando calificaciones del barbero:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar las calificaciones" });
    }
});

// ============================================================================
// 13. RUTAS DEL PANEL DE ADMINISTRACIÓN
// ============================================================================

app.get("/admin/resumen", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [[usuarios]] = await pool.query(`SELECT COUNT(*) AS total FROM USUARIO`);
        const [[citas]] = await pool.query(`SELECT COUNT(*) AS total FROM CITA`);
        const [[pendientes]] = await pool.query(`SELECT COUNT(*) AS total FROM CITA WHERE LOWER(estado) = 'pendiente'`);
        const [[ingresos]] = await pool.query(`SELECT COALESCE(SUM(precio), 0) AS total FROM CITA WHERE LOWER(estado_pago) = 'pagado'`);

        return res.json({
            totalUsuarios: usuarios.total,
            totalCitas: citas.total,
            citasPendientes: pendientes.total,
            ingresos: ingresos.total
        });
    } catch (error) {
        console.error("Error en resumen:", error.message);
        return res.status(500).json({ error: "No se pudo cargar el resumen" });
    }
});

app.get("/admin/usuarios", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [usuarios] = await pool.execute(
            `SELECT id_usuario, nombre, correo, estado, rol, correo_verificado FROM USUARIO ORDER BY id_usuario DESC`
        );
        return res.json(usuarios);
    } catch (error) {
        console.error("Error consultando usuarios:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los usuarios" });
    }
});

app.patch("/admin/usuarios/:id", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { estado, rol } = req.body || {};
        const estadosUsuarioPermitidos = ["activo", "inactivo"];
        const rolesPermitidos = ["cliente", "barbero", "administrador"];

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "Identificador de usuario inválido" });
        }

        if (estado === undefined && rol === undefined) {
            return res.status(400).json({ error: "Indica el estado o el rol que deseas cambiar" });
        }

        if (estado !== undefined && (typeof estado !== "string" || !estadosUsuarioPermitidos.includes(estado.toLowerCase()))) {
            return res.status(400).json({ error: "Estado de usuario no válido" });
        }

        if (rol !== undefined && (typeof rol !== "string" || !rolesPermitidos.includes(rol.toLowerCase()))) {
            return res.status(400).json({ error: "Rol no válido" });
        }

        if (id === req.usuario.id_usuario) {
            return res.status(400).json({ error: "No puedes cambiar tu propio estado o rol" });
        }

        const campos = [];
        const valores = [];

        if (estado !== undefined) {
            campos.push("estado = ?");
            valores.push(estado.toLowerCase());
        }

        if (rol !== undefined) {
            campos.push("rol = ?");
            valores.push(rol.toLowerCase());
        }

        valores.push(id);

        const [resultado] = await pool.execute(`UPDATE USUARIO SET ${campos.join(", ")} WHERE id_usuario = ?`, valores);

        if (resultado.affectedRows === 0) {
            return res.status(404).json({ error: "No se encontró el usuario" });
        }

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "ACTUALIZACIÓN DE USUARIO",
            tablaAfectada: "usuario",
            idRegistro: id,
            descripcion: `Usuario #${id} actualizado (${campos.join(", ")})`,
            datosNuevos: { estado, rol },
            req
        });

        return res.json({ mensaje: "Usuario actualizado correctamente" });
    } catch (error) {
        console.error("Error actualizando usuario:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudo actualizar el usuario" });
    }
});

app.get("/admin/citas", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [citas] = await pool.execute(
            `SELECT c.*, u.nombre AS nombre_cliente, u.correo AS correo_cliente
             FROM CITA c
             LEFT JOIN USUARIO u ON c.id_usuario = u.id_usuario
             ORDER BY c.fecha DESC, c.hora DESC`
        );

        return res.json(citas.map(c => ({
            ...c,
            fecha: fechaComoTexto(c.fecha),
            hora: String(c.hora).slice(0, 5)
        })));
    } catch (error) {
        console.error("Error consultando citas de admin:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "No se pudieron consultar las citas" });
    }
});

app.patch("/admin/citas/:id/estado", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const estado = String((req.body || {}).estado || "").trim().toLowerCase();
        const estadosPermitidos = ["pendiente", "confirmada", "completada", "cancelada"];

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "Identificador de cita inválido" });
        }

        if (!estado) {
            return res.status(400).json({ error: "El nuevo estado es obligatorio" });
        }

        if (!estadosPermitidos.includes(estado)) {
            return res.status(400).json({ error: "Estado de cita no válido" });
        }

        const [previas] = await pool.execute(`SELECT estado FROM CITA WHERE id_cita = ? LIMIT 1`, [id]);
        if (previas.length === 0) {
            return res.status(404).json({ error: "Cita no encontrada" });
        }
        const estadoAnterior = previas[0].estado;

        await pool.execute("UPDATE CITA SET estado = ? WHERE id_cita = ?", [estado, id]);

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "CAMBIO ESTADO CITA",
            tablaAfectada: "cita",
            idRegistro: id,
            descripcion: `Cita #${id} cambió a estado "${estado}"`,
            datosAnteriores: { estado: estadoAnterior },
            datosNuevos: { estado },
            req
        });

        return res.json({ mensaje: "Estado de la cita actualizado correctamente" });
    } catch (error) {
        console.error("Error al actualizar estado de cita:", error.code || "", error.sqlMessage || error.message);
        return res.status(500).json({ error: "Error interno del servidor al actualizar la cita" });
    }
});

app.patch("/admin/citas/:id/pago", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { estado_pago } = req.body || {};
        const estadosPagoPermitidos = ["pendiente", "pagado", "rechazado"];

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "Identificador de cita inválido" });
        }

        if (typeof estado_pago !== "string" || !estadosPagoPermitidos.includes(estado_pago.toLowerCase())) {
            return res.status(400).json({ error: "Estado de pago no válido" });
        }

        const nuevoEstado = estado_pago.toLowerCase();
        const [resultado] = await pool.execute(
            `UPDATE CITA SET estado_pago = ?, fecha_pago = CASE WHEN ? = 'pagado' THEN COALESCE(fecha_pago, NOW()) ELSE NULL END WHERE id_cita = ?`,
            [nuevoEstado, nuevoEstado, id]
        );

        if (resultado.affectedRows === 0) {
            return res.status(404).json({ error: "No se encontró la cita" });
        }

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "ACTUALIZACIÓN DE PAGO",
            tablaAfectada: "cita",
            idRegistro: id,
            descripcion: `Pago de cita #${id} actualizado`,
            datosNuevos: { estado_pago: nuevoEstado },
            req
        });

        return res.json({ mensaje: "Estado del pago actualizado correctamente" });
    } catch (error) {
        console.error("Error actualizando pago de cita:", error.message);
        return res.status(500).json({ error: "No se pudo actualizar el estado del pago" });
    }
});

app.get("/admin/reportes", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const { desde, hasta } = req.query || {};
        let where = "";
        const params = [];

        if (desde && /^\d{4}-\d{2}-\d{2}$/.test(String(desde))) {
            where += " WHERE c.fecha >= ?";
            params.push(String(desde));
        }

        if (hasta && /^\d{4}-\d{2}-\d{2}$/.test(String(hasta))) {
            where += (where ? " AND" : " WHERE") + " c.fecha <= ?";
            params.push(String(hasta));
        }

        const [resumen] = await pool.execute(
            `SELECT COUNT(*) AS total_citas,
                    SUM(CASE WHEN LOWER(c.estado_pago) = 'pagado' THEN 1 ELSE 0 END) AS citas_pagadas,
                    COALESCE(SUM(CASE WHEN LOWER(c.estado_pago) = 'pagado' THEN c.precio ELSE 0 END), 0) AS ingreso_total
             FROM CITA c ${where}`,
            params
        );

        const [topServicio] = await pool.execute(
            `SELECT c.servicio, COUNT(*) AS citas,
                    COALESCE(SUM(CASE WHEN LOWER(c.estado_pago) = 'pagado' THEN c.precio ELSE 0 END), 0) AS ingreso
             FROM CITA c ${where}
             GROUP BY c.servicio ORDER BY citas DESC, ingreso DESC LIMIT 10`,
            params
        );

        return res.json({
            totalCitas: Number(resumen[0].total_citas || 0),
            citasPagadas: Number(resumen[0].citas_pagadas || 0),
            ingresoTotal: Number(resumen[0].ingreso_total || 0),
            topServicio
        });
    } catch (error) {
        console.error("Error generando reportes:", error.message);
        return res.status(500).json({ error: "No se pudieron generar los reportes" });
    }
});

app.get("/admin/barberos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [barberos] = await pool.execute(
            `SELECT id_barbero, nombre, descripcion, foto_url, activo, IF(activo = 1, 'activo', 'inactivo') AS estado FROM BARBERO ORDER BY id_barbero DESC`
        );
        return res.json(barberos.map(mapBarberoRow));
    } catch (error) {
        console.error("Error consultando barberos:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los barberos" });
    }
});

app.post("/barberos", verificarToken, verificarAdministrador, recibirFoto, crearBarbero);

app.post("/admin/barberos", verificarToken, verificarAdministrador, recibirFoto, async (req, res) => {
    let conexion = null;

    try {
        const { nombre, usuario, correo, contraseña, especialidad, descripcion, foto, estado } = req.body || {};

        if (typeof nombre !== "string" || !nombre.trim()) {
            return res.status(400).json({ error: "El nombre del barbero es obligatorio" });
        }

        const nombreN = nombre.trim();
        const descripcionN = String(especialidad || descripcion || "").trim();
        const fotoN = rutaFoto(req, foto);
        const estadoN = String(estado || "activo").toLowerCase();

        if (nombreN.length > 100) {
            return res.status(400).json({ error: "El nombre es demasiado largo" });
        }

        if (!fotoValida(fotoN)) {
            return res.status(400).json({ error: "La foto no es válida" });
        }

        if (!["activo", "inactivo"].includes(estadoN)) {
            return res.status(400).json({ error: "Estado no válido" });
        }

        const crearAcceso = typeof correo === "string" && correo.trim() !== "";
        let correoN = "";
        let usuarioN = "";

        if (crearAcceso) {
            correoN = correo.trim().toLowerCase();

            if (correoN.length > 254 || !correoValido(correoN)) {
                return res.status(400).json({ error: "Debes ingresar un correo válido", campo: "correo" });
            }

            usuarioN = typeof usuario === "string" ? usuario.trim() : "";
            if (usuarioN && !usuarioValido(usuarioN)) {
                return res.status(400).json({
                    error: "El usuario debe tener de 3 a 50 caracteres: letras, números, punto, guion o guion bajo",
                    campo: "usuario"
                });
            }
        }

        conexion = await pool.getConnection();
        await conexion.beginTransaction();

        let usuarioExistente = null;
        if (crearAcceso) {
            const [existentes] = await conexion.execute(
                `SELECT * FROM USUARIO WHERE correo = ? LIMIT 1`,
                [correoN]
            );
            if (existentes.length > 0) {
                usuarioExistente = existentes[0];
            }
        }

        // Si el usuario aún no existe, exigimos contraseña válida para crear la cuenta
        if (crearAcceso && !usuarioExistente) {
            if (typeof contraseña !== "string" || contraseña.length < 8) {
                await conexion.rollback();
                return res.status(400).json({ error: "La contraseña debe tener al menos 8 caracteres", campo: "password" });
            }

            if (Buffer.byteLength(contraseña, "utf8") > 72) {
                await conexion.rollback();
                return res.status(400).json({ error: "La contraseña no puede superar los 72 bytes", campo: "password" });
            }
        }

        const [barberoExistente] = await conexion.execute(
            `SELECT id_barbero FROM BARBERO WHERE nombre = ? LIMIT 1`,
            [nombreN]
        );

        let idBarbero;
        if (barberoExistente.length > 0) {
            idBarbero = barberoExistente[0].id_barbero;
            await conexion.execute(
                `UPDATE BARBERO SET descripcion = ?, foto_url = ?, activo = ? WHERE id_barbero = ?`,
                [descripcionN, fotoN, estadoN === "activo" ? 1 : 0, idBarbero]
            );
        } else {
            const [resultado] = await conexion.execute(
                `INSERT INTO BARBERO (nombre, descripcion, foto_url, activo) VALUES (?, ?, ?, ?)`,
                [nombreN, descripcionN, fotoN, estadoN === "activo" ? 1 : 0]
            );
            idBarbero = resultado.insertId;
        }

        const [infoCols] = await conexion.query("SHOW COLUMNS FROM USUARIO");
        const columnas = new Set(infoCols.map(c => c.Field));

        if (crearAcceso && usuarioExistente) {
            // Promueve el usuario existente al rol 'barbero' y completa su información
            const updates = [];
            const params = [];

            if (columnas.has("rol")) {
                updates.push("`rol` = ?");
                params.push("barbero");
            }
            if (columnas.has("estado")) {
                updates.push("`estado` = ?");
                params.push("activo");
            }
            if (columnas.has("barbero_nombre")) {
                updates.push("`barbero_nombre` = ?");
                params.push(nombreN);
            }
            if (usuarioN && columnas.has("usuario")) {
                updates.push("`usuario` = ?");
                params.push(usuarioN);
            }
            if (typeof contraseña === "string" && contraseña.length >= 8 && Buffer.byteLength(contraseña, "utf8") <= 72) {
                const colClave = columnas.has("contraseña") ? "contraseña" : (columnas.has("contrasena") ? "contrasena" : null);
                if (colClave) {
                    const passwordHash = await bcrypt.hash(contraseña, 12);
                    updates.push(`\`${colClave}\` = ?`);
                    params.push(passwordHash);
                }
            }

            if (updates.length > 0) {
                params.push(usuarioExistente.id_usuario);
                await conexion.execute(
                    `UPDATE USUARIO SET ${updates.join(", ")} WHERE id_usuario = ?`,
                    params
                );
            }

            await registrarAuditoriaBD({
                idUsuario: req.usuario.id_usuario,
                accion: "PROMOCIÓN A BARBERO",
                tablaAfectada: "usuario",
                idRegistro: usuarioExistente.id_usuario,
                descripcion: `Usuario ${correoN} promovido a rol barbero como "${nombreN}"`,
                datosAnteriores: { rol: usuarioExistente.rol },
                datosNuevos: { rol: "barbero", barbero_nombre: nombreN },
                req
            });
        } else if (crearAcceso && !usuarioExistente) {
            const passwordHash = await bcrypt.hash(contraseña, 12);
            const colClave = columnas.has("contraseña") ? "contraseña" : "contrasena";

            const camposUsuario = [
                ["nombre", nombreN],
                ["usuario", usuarioN || null],
                ["correo", correoN],
                [colClave, passwordHash],
                ["estado", "activo"],
                ["rol", "barbero"],
                ["barbero_nombre", nombreN]
            ].filter(([columna]) => columnas.has(columna));

            const [insUser] = await conexion.execute(
                `INSERT INTO USUARIO (${camposUsuario.map(([c]) => `\`${c}\``).join(", ")}) VALUES (${camposUsuario.map(() => "?").join(", ")})`,
                camposUsuario.map(([, v]) => v)
            );

            await registrarAuditoriaBD({
                idUsuario: req.usuario.id_usuario,
                accion: "CREACIÓN USUARIO BARBERO",
                tablaAfectada: "usuario",
                idRegistro: insUser.insertId,
                descripcion: `Cuenta de barbero creada para ${correoN} ("${nombreN}")`,
                datosNuevos: { correo: correoN, rol: "barbero", barbero_nombre: nombreN },
                req
            });
        }

        await conexion.commit();

        const [barbero] = await pool.execute(
            `SELECT id_barbero, nombre, descripcion, foto_url, activo, IF(activo = 1, 'activo', 'inactivo') AS estado FROM BARBERO WHERE id_barbero = ? LIMIT 1`,
            [idBarbero]
        );

        return res.status(201).json({
            mensaje: crearAcceso && usuarioExistente
                ? "Usuario actualizado al rol de barbero y vinculado correctamente."
                : (crearAcceso
                    ? "Barbero registrado con acceso. Ya puede iniciar sesión."
                    : "Barbero creado correctamente"),
            barbero: mapBarberoRow(barbero[0])
        });
    } catch (error) {
        if (conexion) {
            try { await conexion.rollback(); } catch (_) { }
        }

        console.error("Error creando barbero:", error.code || "", error.sqlMessage || error.message);

        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({ error: "Ese nombre de usuario o barbero ya está en uso" });
        }

        return res.status(500).json({ error: "No se pudo crear el barbero" });
    } finally {
        if (conexion) conexion.release();
    }
});

app.put("/admin/barberos/:id", verificarToken, verificarAdministrador, recibirFoto, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { nombre, descripcion, especialidad, foto, estado } = req.body || {};

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID inválido" });
        }

        if (!nombre || !String(nombre).trim()) {
            return res.status(400).json({ error: "El nombre es obligatorio" });
        }

        const estadoN = String(estado || "activo").toLowerCase();
        if (!["activo", "inactivo"].includes(estadoN)) {
            return res.status(400).json({ error: "Estado no válido" });
        }

        const [previo] = await pool.execute(`SELECT foto_url FROM BARBERO WHERE id_barbero = ? LIMIT 1`, [id]);
        if (previo.length === 0) {
            return res.status(404).json({ error: "No se encontró el barbero" });
        }

        const fotoN = rutaFoto(req, foto, previo[0].foto_url);
        if (!fotoValida(fotoN)) {
            return res.status(400).json({ error: "La foto no es válida" });
        }

        await pool.execute(
            `UPDATE BARBERO SET nombre = ?, descripcion = ?, foto_url = ?, activo = ? WHERE id_barbero = ?`,
            [String(nombre).trim(), String(especialidad || descripcion || "").trim(), fotoN, estadoN === "activo" ? 1 : 0, id]
        );

        if (previo[0].foto_url && previo[0].foto_url !== fotoN) borrarFotoLocal(previo[0].foto_url);

        const [barbero] = await pool.execute(`SELECT id_barbero, nombre, descripcion, foto_url, activo, IF(activo = 1, 'activo', 'inactivo') AS estado FROM BARBERO WHERE id_barbero = ? LIMIT 1`, [id]);
        return res.json({ mensaje: "Barbero actualizado correctamente", barbero: mapBarberoRow(barbero[0]) });
    } catch (error) {
        console.error("Error actualizando barbero:", error.message);
        return res.status(500).json({ error: "No se pudo actualizar el barbero" });
    }
});

app.patch("/admin/barberos/:id/estado", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { estado } = req.body || {};
        const estadoN = String(estado || "").toLowerCase();

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID inválido" });
        }

        if (!["activo", "inactivo"].includes(estadoN)) {
            return res.status(400).json({ error: "Estado de barbero no válido" });
        }

        const [resultado] = await pool.execute(`UPDATE BARBERO SET activo = ? WHERE id_barbero = ?`, [estadoN === "activo" ? 1 : 0, id]);
        if (resultado.affectedRows === 0) {
            return res.status(404).json({ error: "No se encontró el barbero" });
        }

        return res.json({ mensaje: "Estado del barbero actualizado" });
    } catch (error) {
        console.error("Error cambiando estado del barbero:", error.message);
        return res.status(500).json({ error: "No se pudo cambiar el estado del barbero" });
    }
});

app.get("/admin/servicio", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [servicio] = await pool.execute(
            `SELECT id_servicio, nombre, descripcion, foto_url, precio, duracion_min, activo, IF(activo = 1, 'activo', 'inactivo') AS estado FROM SERVICIO ORDER BY id_servicio DESC`
        );
        return res.json(servicio.map(mapServicioRow));
    } catch (error) {
        console.error("Error consultando servicio:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los servicio" });
    }
});

async function crearServicio(req, res) {
    try {
        const { nombre, descripcion, duracion_minutos, duracion_min, duracion, precio, foto, estado } = req.body || {};

        if (!nombre || !String(nombre).trim()) {
            return res.status(400).json({ error: "El nombre del servicio es obligatorio" });
        }

        const nombreN = String(nombre).trim();
        const precioN = Number(precio);
        const duracionN = Number(duracion_minutos ?? duracion_min ?? duracion);
        const estadoN = String(estado || "activo").toLowerCase();
        const fotoN = rutaFoto(req, foto);

        if (!Number.isFinite(precioN) || precioN <= 0) {
            return res.status(400).json({ error: "El precio debe ser mayor que cero" });
        }

        if (!Number.isInteger(duracionN) || duracionN <= 0) {
            return res.status(400).json({ error: "La duración debe ser un entero positivo" });
        }

        if (!["activo", "inactivo"].includes(estadoN)) {
            return res.status(400).json({ error: "Estado no válido" });
        }

        if (!fotoValida(fotoN)) {
            return res.status(400).json({ error: "La foto no es válida" });
        }

        const [resultado] = await pool.execute(
            `INSERT INTO SERVICIO (nombre, descripcion, foto_url, precio, duracion_min, activo) VALUES (?, ?, ?, ?, ?, ?)`,
            [nombreN, String(descripcion || "").trim(), fotoN, precioN, duracionN, estadoN === "activo" ? 1 : 0]
        );

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "GESTIÓN DE SERVICIO",
            tablaAfectada: "servicio",
            idRegistro: resultado.insertId,
            descripcion: `Servicio "${nombreN}" creado ($${precioN}, ${duracionN} min)`,
            datosNuevos: { nombre: nombreN, precio: precioN, duracion_min: duracionN, estado: estadoN },
            req
        });

        const [servicio] = await pool.execute(`SELECT id_servicio, nombre, descripcion, foto_url, precio, duracion_min, activo, IF(activo = 1, 'activo', 'inactivo') AS estado FROM SERVICIO WHERE id_servicio = ? LIMIT 1`, [resultado.insertId]);
        return res.status(201).json({ mensaje: "Servicio registrado con éxito", servicio: mapServicioRow(servicio[0]) });
    } catch (error) {
        console.error("Error creando servicio:", error.message);
        return res.status(500).json({ error: "No se pudo crear el servicio" });
    }
}

app.post("/admin/servicio", verificarToken, verificarAdministrador, recibirFoto, crearServicio);
app.post("/servicios", verificarToken, verificarAdministrador, recibirFoto, crearServicio);

app.put("/admin/servicio/:id", verificarToken, verificarAdministrador, recibirFoto, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { nombre, descripcion, duracion_minutos, duracion_min, duracion, precio, foto, estado } = req.body || {};

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID inválido" });
        }

        const precioN = Number(precio);
        const duracionN = Number(duracion_minutos ?? duracion_min ?? duracion);
        const estadoN = String(estado || "activo").toLowerCase();

        if (!nombre || !String(nombre).trim()) {
            return res.status(400).json({ error: "El nombre es obligatorio" });
        }

        if (!Number.isFinite(precioN) || precioN <= 0) {
            return res.status(400).json({ error: "El precio debe ser mayor que cero" });
        }

        if (!Number.isInteger(duracionN) || duracionN <= 0) {
            return res.status(400).json({ error: "La duración debe ser un entero positivo" });
        }

        if (!["activo", "inactivo"].includes(estadoN)) {
            return res.status(400).json({ error: "Estado no válido" });
        }

        const [previo] = await pool.execute(`SELECT foto_url FROM SERVICIO WHERE id_servicio = ? LIMIT 1`, [id]);
        if (previo.length === 0) {
            return res.status(404).json({ error: "No se encontró el servicio" });
        }

        const nombreN = String(nombre).trim();
        const fotoN = rutaFoto(req, foto, previo[0].foto_url);
        if (!fotoValida(fotoN)) {
            return res.status(400).json({ error: "La foto no es válida" });
        }

        await pool.execute(
            `UPDATE SERVICIO SET nombre = ?, descripcion = ?, foto_url = ?, precio = ?, duracion_min = ?, activo = ? WHERE id_servicio = ?`,
            [nombreN, String(descripcion || "").trim(), fotoN, precioN, duracionN, estadoN === "activo" ? 1 : 0, id]
        );

        if (previo[0].foto_url && previo[0].foto_url !== fotoN) borrarFotoLocal(previo[0].foto_url);

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "GESTIÓN DE SERVICIO",
            tablaAfectada: "servicio",
            idRegistro: id,
            descripcion: `Servicio "${nombreN}" gestionado`,
            datosNuevos: { nombre: nombreN, precio: precioN, duracion_min: duracionN, estado: estadoN },
            req
        });

        const [servicio] = await pool.execute(`SELECT id_servicio, nombre, descripcion, foto_url, precio, duracion_min, activo, IF(activo = 1, 'activo', 'inactivo') AS estado FROM SERVICIO WHERE id_servicio = ? LIMIT 1`, [id]);
        return res.json({ mensaje: "Servicio actualizado correctamente", servicio: mapServicioRow(servicio[0]) });
    } catch (error) {
        console.error("Error actualizando servicio:", error.message);
        return res.status(500).json({ error: "No se pudo actualizar el servicio" });
    }
});

app.patch("/admin/servicio/:id/estado", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { estado } = req.body || {};
        const estadoN = String(estado || "").toLowerCase();

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID inválido" });
        }

        if (!["activo", "inactivo"].includes(estadoN)) {
            return res.status(400).json({ error: "Estado del servicio no válido" });
        }

        const [resultado] = await pool.execute(`UPDATE SERVICIO SET activo = ? WHERE id_servicio = ?`, [estadoN === "activo" ? 1 : 0, id]);
        if (resultado.affectedRows === 0) {
            return res.status(404).json({ error: "No se encontró el servicio" });
        }

        return res.json({ mensaje: "Estado del servicio actualizado" });
    } catch (error) {
        console.error("Error cambiando estado del servicio:", error.message);
        return res.status(500).json({ error: "No se pudo cambiar el estado del servicio" });
    }
});

app.get("/admin/productos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [filas] = await pool.execute(`SELECT * FROM PRODUCTO ORDER BY id_producto DESC`);
        return res.json(filas.map(mapProductoRow));
    } catch (error) {
        console.error("Error consultando productos admin:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los productos" });
    }
});

app.post("/admin/productos", verificarToken, verificarAdministrador, recibirFoto, async (req, res) => {
    try {
        const { nombre, descripcion, precio, stock, foto } = req.body || {};

        if (!nombre || !String(nombre).trim()) {
            return res.status(400).json({ error: "El nombre del producto es obligatorio" });
        }

        const nombreN = String(nombre).trim();
        const precioN = Number(precio);
        const stockN = Number(stock ?? 0);
        const fotoN = rutaFoto(req, foto);

        if (!Number.isFinite(precioN) || precioN <= 0) {
            return res.status(400).json({ error: "El precio debe ser mayor que cero" });
        }

        if (!Number.isInteger(stockN) || stockN < 0) {
            return res.status(400).json({ error: "El stock debe ser un número entero mayor o igual a 0" });
        }

        if (!fotoValida(fotoN)) {
            return res.status(400).json({ error: "La imagen no es válida" });
        }

        const [resultado] = await pool.execute(
            `INSERT INTO PRODUCTO (nombre, descripcion, precio, stock, foto_url, activo) VALUES (?, ?, ?, ?, ?, 1)`,
            [nombreN, String(descripcion || "").trim(), precioN, stockN, fotoN]
        );

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "NUEVO PRODUCTO",
            tablaAfectada: "producto",
            idRegistro: resultado.insertId,
            descripcion: `Producto "${nombreN}" ($${precioN}, stock: ${stockN})`,
            datosNuevos: { nombre: nombreN, precio: precioN, stock: stockN },
            req
        });

        const [nuevo] = await pool.execute(`SELECT * FROM PRODUCTO WHERE id_producto = ?`, [resultado.insertId]);
        return res.status(201).json({
            mensaje: "Producto registrado con éxito",
            producto: mapProductoRow(nuevo[0])
        });
    } catch (error) {
        console.error("Error creando producto:", error.message);
        return res.status(500).json({ error: "No se pudo registrar el producto" });
    }
});

app.put("/admin/productos/:id", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID de producto inválido" });
        }

        const nombre = String(req.body.nombre || "").trim();
        const precioLimpio = Number(
            String(req.body.precio ?? "")
                .trim()
                .replace(/\s+/g, "")
                .replace(/\./g, "")
                .replace(",", ".")
        );
        const precioFinal = Math.round(precioLimpio);
        const stockNum = Math.trunc(Number(req.body.stock));
        const descripcion = String(req.body.descripcion || "").trim();

        if (!nombre) {
            return res.status(400).json({ error: "El nombre del producto es obligatorio" });
        }
        if (Number.isNaN(precioFinal) || precioFinal <= 0) {
            return res.status(400).json({ error: "El precio debe ser mayor a 0" });
        }
        if (Number.isNaN(stockNum) || stockNum < 0) {
            return res.status(400).json({ error: "El stock no puede ser negativo" });
        }

        const [anteriores] = await pool.execute(
            "SELECT * FROM PRODUCTO WHERE id_producto = ?",
            [id]
        );
        if (!anteriores.length) {
            return res.status(404).json({ error: "Producto no encontrado" });
        }

        await pool.execute(
            `UPDATE PRODUCTO
             SET nombre = ?, precio = ?, stock = ?, descripcion = ?
             WHERE id_producto = ?`,
            [nombre, precioFinal, stockNum, descripcion, id]
        );

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "EDICIÓN DE PRODUCTO",
            tablaAfectada: "producto",
            idRegistro: id,
            descripcion: `Producto #${id} actualizado: "${nombre}" ($${precioFinal}, stock: ${stockNum})`,
            datosAnteriores: anteriores[0],
            datosNuevos: { nombre, precio: precioFinal, stock: stockNum, descripcion },
            req
        });

        return res.json({ mensaje: "Producto actualizado correctamente" });
    } catch (error) {
        console.error("Error actualizando producto:", error.message);
        return res.status(500).json({ error: "No se pudo actualizar el producto" });
    }
});

app.patch("/admin/productos/:id/estado", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const { estado } = req.body || {};
        const activo = String(estado).toLowerCase() === "activo" ? 1 : 0;

        await pool.execute(`UPDATE PRODUCTO SET activo = ? WHERE id_producto = ?`, [activo, id]);
        return res.json({ mensaje: "Estado del producto actualizado" });
    } catch (error) {
        return res.status(500).json({ error: "Error al cambiar estado del producto" });
    }
});

app.get("/admin/pedidos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [filas] = await pool.query("SELECT * FROM PEDIDO ORDER BY id_pedido DESC");
        return res.json(filas);
    } catch (error) {
        console.error("Error al obtener pedidos:", error);
        return res.status(500).json({ error: "Error interno al consultar los pedidos." });
    }
});

app.get("/admin/horarios", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [horarios] = await pool.execute(`SELECT * FROM HORARIO ORDER BY id_barbero, dia_semana, hora_inicio`);
        return res.json(horarios);
    } catch (error) {
        console.error("Error consultando horarios:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los horarios" });
    }
});

app.put("/admin/horarios", verificarToken, verificarAdministrador, async (req, res) => {
    let conexion = null;

    try {
        const { horarios } = req.body || {};
        if (!Array.isArray(horarios)) {
            return res.status(400).json({ error: "El arreglo de horarios es obligatorio" });
        }

        conexion = await pool.getConnection();
        await conexion.beginTransaction();

        await conexion.execute(`DELETE FROM HORARIO`);

        for (const h of horarios) {
            const idBarbero = Number(h.id_barbero);
            const dia = Number(h.dia_semana);
            const horaInicio = String(h.hora_inicio || "").slice(0, 5);
            const horaFin = String(h.hora_fin || "").slice(0, 5);
            const estado = String(h.estado || "activo").toLowerCase();

            if (!Number.isInteger(idBarbero) || idBarbero <= 0) {
                throw invalido("ID de barbero inválido");
            }

            if (!Number.isInteger(dia) || dia < 0 || dia > 6) {
                throw invalido("Día de la semana inválido");
            }

            if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(horaInicio) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(horaFin)) {
                throw invalido("Formato de hora inválido");
            }

            if (horaFin <= horaInicio) {
                throw invalido("La hora final debe ser mayor que la inicial");
            }

            if (!["activo", "inactivo"].includes(estado)) {
                throw invalido("Estado del horario inválido");
            }

            await conexion.execute(
                `INSERT INTO HORARIO (id_barbero, dia_semana, hora_inicio, hora_fin, estado) VALUES (?, ?, ?, ?, ?)`,
                [idBarbero, dia, horaInicio, horaFin, estado]
            );
        }

        await conexion.commit();
        return res.json({ mensaje: "Horarios actualizados correctamente" });
    } catch (error) {
        if (conexion) {
            try { await conexion.rollback(); } catch (_) { }
        }

        if (error.validacion) {
            return res.status(400).json({ error: error.message });
        }

        console.error("Error guardando horarios:", error.message);
        return res.status(500).json({ error: "No se pudieron guardar los horarios" });
    } finally {
        if (conexion) conexion.release();
    }
});

app.get("/admin/solicitudes-bloqueo", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_solicitud, id_usuario, barbero_nombre,
                    DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                    DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fecha_fin,
                    TIME_FORMAT(hora_inicio, '%H:%i') AS hora_inicio,
                    TIME_FORMAT(hora_fin, '%H:%i') AS hora_fin,
                    motivo, estado, comentario_admin, fecha_creacion
             FROM SOLICITUD_BLOQUEO
             ORDER BY FIELD(estado, 'pendiente', 'aprobada', 'rechazada'), id_solicitud DESC`
        );
        return res.json(filas);
    } catch (error) {
        console.error("Error consultando solicitudes de bloqueo:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar las solicitudes" });
    }
});

app.patch("/admin/solicitudes-bloqueo/:id", verificarToken, verificarAdministrador, async (req, res) => {
    let conexion = null;
    try {
        const id = Number(req.params.id);
        const { estado, comentario_admin, fecha_inicio, fecha_fin, hora_inicio, hora_fin } = req.body || {};

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID de solicitud inválido" });
        }

        if (!["aprobada", "rechazada"].includes(String(estado || "").toLowerCase())) {
            return res.status(400).json({ error: "El estado debe ser 'aprobada' o 'rechazada'" });
        }

        conexion = await pool.getConnection();
        await conexion.beginTransaction();

        const [solicitudes] = await conexion.execute(
            `SELECT id_solicitud, barbero_nombre,
                    DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                    DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fecha_fin,
                    TIME_FORMAT(hora_inicio, '%H:%i') AS hora_inicio,
                    TIME_FORMAT(hora_fin, '%H:%i') AS hora_fin,
                    motivo, estado
             FROM SOLICITUD_BLOQUEO
             WHERE id_solicitud = ? LIMIT 1`,
            [id]
        );

        if (solicitudes.length === 0) {
            await conexion.rollback();
            return res.status(404).json({ error: "Solicitud no encontrada" });
        }

        const sol = solicitudes[0];
        const estadoN = String(estado).toLowerCase();

        const fInicio = fecha_inicio || sol.fecha_inicio;
        const fFin = fecha_fin || sol.fecha_fin;
        const hInicio = hora_inicio !== undefined ? (hora_inicio || null) : sol.hora_inicio;
        const hFin = hora_fin !== undefined ? (hora_fin || null) : sol.hora_fin;

        await conexion.execute(
            `UPDATE SOLICITUD_BLOQUEO
             SET estado = ?, comentario_admin = ?, fecha_inicio = ?, fecha_fin = ?, hora_inicio = ?, hora_fin = ?
             WHERE id_solicitud = ?`,
            [estadoN, comentario_admin ? String(comentario_admin).trim() : null, fInicio, fFin, hInicio, hFin, id]
        );

        if (estadoN === "aprobada") {
            await conexion.execute(
                `INSERT INTO BLOQUEO_BARBERO (id_solicitud, barbero_nombre, fecha_inicio, fecha_fin, hora_inicio, hora_fin, motivo, activo)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
                [id, sol.barbero_nombre, fInicio, fFin, hInicio, hFin, sol.motivo]
            );
        }

        await conexion.commit();

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: estadoN === "aprobada" ? "BLOQUEO APROBADO" : "BLOQUEO RECHAZADO",
            tablaAfectada: "solicitud_bloqueo",
            idRegistro: id,
            descripcion: `Solicitud #${id} de ${sol.barbero_nombre} marcada como ${estadoN} (${fInicio} a ${fFin})`,
            datosNuevos: { estado: estadoN, fInicio, fFin, hInicio, hFin },
            req
        });

        return res.json({
            mensaje: estadoN === "aprobada"
                ? "Solicitud aprobada y agenda bloqueada correctamente"
                : "Solicitud rechazada"
        });
    } catch (error) {
        if (conexion) await conexion.rollback();
        console.error("Error procesando solicitud de bloqueo:", error.message);
        return res.status(500).json({ error: "No se pudo procesar la solicitud" });
    } finally {
        if (conexion) conexion.release();
    }
});

app.get("/admin/bloqueos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_bloqueo, id_solicitud, barbero_nombre,
                    DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                    DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fecha_fin,
                    TIME_FORMAT(hora_inicio, '%H:%i') AS hora_inicio,
                    TIME_FORMAT(hora_fin, '%H:%i') AS hora_fin,
                    motivo, activo
             FROM BLOQUEO_BARBERO
             WHERE activo = 1
             ORDER BY fecha_inicio DESC, id_bloqueo DESC`
        );
        return res.json(filas);
    } catch (error) {
        console.error("Error consultando bloqueos:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los bloqueos" });
    }
});

app.post("/admin/bloqueos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const { barbero_nombre, fecha_inicio, fecha_fin, hora_inicio, hora_fin, motivo } = req.body || {};

        if (!barbero_nombre || !fecha_inicio) {
            return res.status(400).json({ error: "El barbero y la fecha inicial son obligatorios" });
        }

        const fFin = fecha_fin || fecha_inicio;
        const hInicio = hora_inicio ? String(hora_inicio).slice(0, 5) : null;
        const hFin = hora_fin ? String(hora_fin).slice(0, 5) : null;

        const [resultado] = await pool.execute(
            `INSERT INTO BLOQUEO_BARBERO (barbero_nombre, fecha_inicio, fecha_fin, hora_inicio, hora_fin, motivo, activo)
             VALUES (?, ?, ?, ?, ?, ?, 1)`,
            [String(barbero_nombre).trim(), fecha_inicio, fFin, hInicio, hFin, String(motivo || "Bloqueo administrativo").trim()]
        );

        return res.status(201).json({ mensaje: "Horario/día bloqueado correctamente", id_bloqueo: resultado.insertId });
    } catch (error) {
        console.error("Error creando bloqueo manual:", error.message);
        return res.status(500).json({ error: "No se pudo crear el bloqueo" });
    }
});

app.delete("/admin/bloqueos/:id", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        await pool.execute(`UPDATE BLOQUEO_BARBERO SET activo = 0 WHERE id_bloqueo = ?`, [id]);
        return res.json({ mensaje: "Bloqueo eliminado. La agenda vuelve a estar disponible." });
    } catch (error) {
        console.error("Error eliminando bloqueo:", error.message);
        return res.status(500).json({ error: "No se pudo eliminar el bloqueo" });
    }
});

app.get("/admin/calificaciones", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT cal.*, u.nombre AS nombre_cliente, u.correo AS correo_cliente
             FROM CALIFICACION cal
             LEFT JOIN USUARIO u ON cal.id_usuario = u.id_usuario
             ORDER BY cal.fecha_creacion DESC`
        );

        const promedio = filas.length > 0
            ? Number((filas.reduce((acc, r) => acc + Number(r.puntaje || 0), 0) / filas.length).toFixed(2))
            : 0;

        return res.json({
            promedio,
            total: filas.length,
            calificaciones: filas
        });
    } catch (error) {
        console.error("Error consultando calificaciones admin:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar las calificaciones" });
    }
});

app.get("/admin/descuentos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const [filas] = await pool.execute(
            `SELECT id_descuento, titulo, descripcion, porcentaje, monto_fijo, codigo,
                    DATE_FORMAT(fecha_inicio, '%Y-%m-%d') AS fecha_inicio,
                    DATE_FORMAT(fecha_fin, '%Y-%m-%d') AS fecha_fin,
                    activo, fecha_creacion
             FROM DESCUENTO
             ORDER BY id_descuento DESC`
        );
        return res.json(filas);
    } catch (error) {
        console.error("Error consultando descuentos admin:", error.message);
        return res.status(500).json({ error: "No se pudieron consultar los descuentos" });
    }
});

app.post("/admin/descuentos", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const { titulo, descripcion, porcentaje, monto_fijo, codigo, fecha_inicio, fecha_fin } = req.body || {};

        if (!titulo || !String(titulo).trim()) {
            return res.status(400).json({ error: "El título de la alerta de descuento es obligatorio" });
        }

        const pct = porcentaje !== undefined && porcentaje !== null && porcentaje !== "" ? Number(porcentaje) : null;
        const monto = monto_fijo !== undefined && monto_fijo !== null && monto_fijo !== "" ? Number(monto_fijo) : null;

        if (pct !== null && (!Number.isFinite(pct) || pct <= 0 || pct > 100)) {
            return res.status(400).json({ error: "El porcentaje debe estar entre 1 y 100" });
        }

        if (monto !== null && (!Number.isFinite(monto) || monto <= 0)) {
            return res.status(400).json({ error: "El monto fijo debe ser mayor que cero" });
        }

        if (pct === null && monto === null) {
            return res.status(400).json({ error: "Indica un porcentaje o un monto fijo de descuento" });
        }

        const fIni = fecha_inicio && /^\d{4}-\d{2}-\d{2}$/.test(String(fecha_inicio)) ? String(fecha_inicio) : null;
        const fFin = fecha_fin && /^\d{4}-\d{2}-\d{2}$/.test(String(fecha_fin)) ? String(fecha_fin) : null;

        if (fIni && fFin && fFin < fIni) {
            return res.status(400).json({ error: "La fecha final no puede ser anterior a la fecha inicial" });
        }

        const [resultado] = await pool.execute(
            `INSERT INTO DESCUENTO (titulo, descripcion, porcentaje, monto_fijo, codigo, fecha_inicio, fecha_fin, activo)
             VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
            [
                String(titulo).trim(),
                String(descripcion || "").trim(),
                pct,
                monto,
                codigo ? String(codigo).trim().toUpperCase() : null,
                fIni,
                fFin
            ]
        );

        await registrarAuditoriaBD({
            idUsuario: req.usuario.id_usuario,
            accion: "NUEVA ALERTA DESCUENTO",
            tablaAfectada: "descuento",
            idRegistro: resultado.insertId,
            descripcion: `Alerta de descuento creada: "${String(titulo).trim()}"`,
            datosNuevos: { titulo, porcentaje: pct, monto_fijo: monto, codigo, fecha_inicio: fIni, fecha_fin: fFin },
            req
        });

        return res.status(201).json({
            mensaje: "Alerta de descuento creada y activada",
            id_descuento: resultado.insertId
        });
    } catch (error) {
        console.error("Error creando descuento:", error.message);
        return res.status(500).json({ error: "No se pudo crear la alerta de descuento" });
    }
});

app.patch("/admin/descuentos/:id/estado", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        const activo = normalizarEstadoActivo((req.body || {}).activo ?? (req.body || {}).estado) ? 1 : 0;

        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID de descuento inválido" });
        }

        const [resultado] = await pool.execute(
            `UPDATE DESCUENTO SET activo = ? WHERE id_descuento = ?`,
            [activo, id]
        );

        if (resultado.affectedRows === 0) {
            return res.status(404).json({ error: "Alerta de descuento no encontrada" });
        }

        return res.json({ mensaje: activo ? "Alerta de descuento activada" : "Alerta de descuento desactivada" });
    } catch (error) {
        console.error("Error cambiando estado de descuento:", error.message);
        return res.status(500).json({ error: "No se pudo actualizar el estado del descuento" });
    }
});

app.delete("/admin/descuentos/:id", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
            return res.status(400).json({ error: "ID de descuento inválido" });
        }

        const [resultado] = await pool.execute(`DELETE FROM DESCUENTO WHERE id_descuento = ?`, [id]);
        if (resultado.affectedRows === 0) {
            return res.status(404).json({ error: "Alerta de descuento no encontrada" });
        }

        return res.json({ mensaje: "Alerta de descuento eliminada" });
    } catch (error) {
        console.error("Error eliminando descuento:", error.message);
        return res.status(500).json({ error: "No se pudo eliminar la alerta de descuento" });
    }
});

app.get("/admin/auditoria", verificarToken, verificarAdministrador, async (req, res) => {
    try {
        const limite = Math.min(Math.max(Math.trunc(Number(req.query.limite)) || 100, 1), 500);
        const [filas] = await pool.query(
            `SELECT a.id_auditoria,
                    a.fecha_hora AS fecha,
                    a.id_usuario,
                    COALESCE(u.nombre, 'Sistema') AS nombre_usuario,
                    a.accion,
                    a.tabla_afectada,
                    a.id_registro,
                    a.descripcion AS detalle,
                    a.direccion_ip
             FROM auditoria a
             LEFT JOIN usuario u ON a.id_usuario = u.id_usuario
             ORDER BY a.fecha_hora DESC, a.id_auditoria DESC
             LIMIT ?`,
            [limite]
        );
        return res.json(filas);
    } catch (error) {
        console.error("Error consultando auditoría:", error.message);
        return res.status(500).json({ error: "No se pudo consultar la auditoría" });
    }
});

// ============================================================================
// 14. MANEJO GLOBAL DE ERRORES Y ARRANQUE DEL SERVIDOR
// ============================================================================

app.use((error, req, res, next) => {
    if (error && error.type === "entity.too.large") {
        return res.status(413).json({ error: "La solicitud es demasiado grande" });
    }

    if (error instanceof SyntaxError && error.status === 400) {
        return res.status(400).json({ error: "El cuerpo de la solicitud no es un JSON válido" });
    }

    if (error && error.message === "Origen no permitido por CORS") {
        return res.status(403).json({ error: "Origen no permitido" });
    }

    console.error("Error no controlado:", error && error.message);
    return res.status(500).json({ error: "Error interno del servidor" });
});

app.listen(PUERTO, () => {
    console.log(`Servidor funcionando en http://localhost:${PUERTO}`);
});
 