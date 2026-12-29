/*
 * Backend real para la app "Sistema de Gestión Prevención de Riesgos"
 * — versión MULTI-EMPRESA: una sola instalación (un solo servidor, una
 * sola base de datos) puede atender a varias empresas/clientes a la vez,
 * cada una con sus propios datos, usuarios y clave de acceso, sin que se
 * mezclen entre sí.
 *
 * Diseño: exactamente el mismo que la versión de una sola empresa (usa
 * solo los módulos nativos `http`/`crypto` de Node, más `pg` para
 * PostgreSQL), pero cada fila de la tabla `records` ahora lleva además
 * un `company_id`, y toda operación autenticada queda automáticamente
 * limitada a la empresa del usuario que inició sesión (el company_id
 * viaja dentro del token de sesión firmado, nunca se confía en un valor
 * que mande el navegador).
 *
 * Cómo se agregan empresas nuevas: un administrador ya autenticado en
 * cualquier empresa puede crear una empresa nueva desde Configuración
 * ("+ Nueva empresa"). Al crearla, el servidor siembra automáticamente
 * su primer usuario ("Administrador del sistema" / clave admin123), sus
 * perfiles de acceso por defecto y su catálogo de protocolos de
 * vigilancia de salud — exactamente lo mismo que antes se hacía a mano
 * desplegando un servidor y una base de datos nuevos en Render.
 */
"use strict";

const http = require("http");
const crypto = require("crypto");
const { Pool } = require("pg");

const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || "";
const CORS_ORIGIN = process.env.CORS_ORIGIN || "*"; // dominio del sitio estático (Netlify/Vercel/etc.), o "*" para pruebas
const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 14; // 14 días

if (!JWT_SECRET) {
  console.error("Falta la variable de entorno JWT_SECRET. Defínela antes de iniciar el servidor.");
  process.exit(1);
}

// Mismo listado exacto de "stores" que usa la app (constante STORES),
// incluido "empresa" (la ficha/perfil de la propia compañía: razón
// social, rut, rubro, etc.), que ahora es un store más scopeado por
// company_id igual que todos los demás -- cada empresa tiene su propia
// fila "empresa", sin necesidad de tratarla como caso especial.
const STORES = [
  "empresa", "areas", "trabajadores", "protocolos", "inspecciones", "matriz",
  "examenes", "checklists", "programa", "capacitaciones", "accidentes",
  "horasHombre", "matrizHistorial", "catalogosExtra", "epp", "planoRiesgos",
  "estudioEpp", "medidasControlVS", "cumplimientoLegal", "bitacoraProtocolo",
  "ganttProtocolo", "infractores", "rankingVelocidad", "astRegistros",
  "tmertRegistros", "arbolesCausales", "riohys", "documentos",
  "cphysMiembros", "cphysReuniones", "correosResponsables", "cphysPrograma",
  "cphysCapacitaciones", "grdAmenazas", "grdComite", "grdPlanRespuesta",
  "grdSimulacros", "grdPlanAccion", "grdPlanEmergencia", "grdExtintores", "registroExtintores", "iapRegistros", "accesoPerfiles",
  "accesoUsuarios", "levantamientos", "compromisosItems", "compromisosRegistros",
  "planAccionMatriz", "eppStock", "accInvestigaciones", "ds44Obligaciones", "ds44Cumplimiento",
  "cursosObligatorios", "trabajadorCursos", "ds67Evaluaciones", "cphysAcuerdos",
  "irlCargos", "irlEntregas", "riohysEntregas", "diagnosticos", "izajeCarga",
  "transitoInvestigaciones", "programaPlantillas", "programaCargo", "programaPersonas", "programaConductual",
  "vsExpuestos", "vsCda", "vsEvaluaciones", "vsMovimientos", "matrizVersiones", "vsExamenesOcup",
  "objetivosGestion", "indicadoresGestion", "medidasIndicadores", "cphysComisiones", "compromisosAsesoria", "cphysInvestigaciones", "cphysDocumentos", "cphysChequeos", "cphysChequeoItems",
  "trabajadorDocumentos", "vsCdaIntegrantes", "ptpConfig", "ptpVersiones", "tmeEvaluaciones",
];
const STORES_SET = new Set(STORES);

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL && process.env.DATABASE_URL.includes("render.com")
    ? { rejectUnauthorized: false }
    : (process.env.PGSSLMODE === "require" ? { rejectUnauthorized: false } : false),
});

// ---------- utilidades de contraseña (scrypt, nativo de Node) ----------
function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(plain, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}
function verifyPassword(plain, stored) {
  if (!stored || typeof stored !== "string" || !stored.startsWith("scrypt:")) return false;
  const [, salt, hash] = stored.split(":");
  try {
    const hashBuf = Buffer.from(hash, "hex");
    const testBuf = crypto.scryptSync(plain, salt, 64);
    return hashBuf.length === testBuf.length && crypto.timingSafeEqual(hashBuf, testBuf);
  } catch (e) {
    return false;
  }
}

// ---------- token de sesión firmado (equivalente minimo a un JWT HS256) ----------
// A partir de la versión multi-empresa, el payload incluye companyId
// además de sub (id de usuario): es el propio token -- firmado con
// JWT_SECRET, imposible de falsificar sin conocer el secreto -- el que
// determina a qué empresa pertenecen todas las operaciones siguientes.
// Nunca se confía en un company_id que venga suelto en el cuerpo o la
// URL de una solicitud autenticada.
function b64url(buf) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function signToken(payload) {
  const header = { alg: "HS256", typ: "JWT" };
  const now = Math.floor(Date.now() / 1000);
  const body = Object.assign({}, payload, { iat: now, exp: now + TOKEN_TTL_SECONDS });
  const h = b64url(Buffer.from(JSON.stringify(header)));
  const p = b64url(Buffer.from(JSON.stringify(body)));
  const sig = b64url(crypto.createHmac("sha256", JWT_SECRET).update(`${h}.${p}`).digest());
  return `${h}.${p}.${sig}`;
}
function verifyToken(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, sig] = parts;
  const expected = b64url(crypto.createHmac("sha256", JWT_SECRET).update(`${h}.${p}`).digest());
  if (sig !== expected) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(p.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch (e) {
    return null;
  }
  if (payload.exp && Math.floor(Date.now() / 1000) > payload.exp) return null;
  if (!payload.companyId) return null; // token de una versión anterior, sin empresa: inválido
  return payload;
}

// ---------- helpers HTTP ----------
function setCors(req, res) {
  const origin = req.headers.origin;
  if (CORS_ORIGIN === "*") {
    res.setHeader("Access-Control-Allow-Origin", origin || "*");
  } else {
    const allowed = CORS_ORIGIN.split(",").map((s) => s.trim());
    if (origin && allowed.includes(origin)) res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    let size = 0;
    const MAX = 25 * 1024 * 1024; // 25MB (adjuntos en base64 pueden pesar)
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX) { reject(new Error("Cuerpo de la solicitud demasiado grande.")); req.destroy(); return; }
      data += chunk;
    });
    req.on("end", () => {
      if (!data) return resolve(undefined);
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error("JSON inválido en el cuerpo de la solicitud.")); }
    });
    req.on("error", reject);
  });
}
function getBearerToken(req) {
  const h = req.headers["authorization"] || "";
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1] : null;
}

// Quita el hash de clave de un registro de accesoUsuarios antes de
// devolverlo al cliente: la contraseña (ni siquiera su hash) debe
// viajar nunca hacia el navegador.
function sanitizeUsuario(data) {
  if (!data || typeof data !== "object") return data;
  const copy = Object.assign({}, data);
  delete copy.claveHash;
  delete copy.clave;
  return copy;
}
// Convierte un nombre de empresa en un id legible y único (slug), con un
// sufijo aleatorio corto para evitar choques entre nombres parecidos.
function slugify(nombre) {
  const base = String(nombre || "empresa")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "empresa";
  return `${base}-${crypto.randomBytes(3).toString("hex")}`;
}
// Normaliza el Rubro (texto libre en el store "empresa") para que
// variaciones de escritura del mismo rubro ("Construcción", "construcción
// SPA", "CONSTRUCCION") compartan el mismo grupo en catalogos_rubro --
// mismo criterio NFD que ya usa slugify() arriba.
function normRubro(s) {
  return String(s || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase().trim().replace(/\s+/g, " ");
}

// ---------- acceso a datos: EMPRESAS (registro maestro de compañías) ----------
async function dbListEmpresas() {
  const { rows } = await pool.query("SELECT id, nombre, activo, aprobada FROM empresas WHERE activo = true ORDER BY nombre ASC");
  return rows;
}
// Registro de ingresos (tabla login_log): se anota al iniciar sesión y cuando la app se abre con una sesión ya iniciada
// (GET /api/me), como máximo una vez cada 30 minutos por persona. Nunca debe impedir que alguien entre.
let ultimaLimpiezaIngresos = 0;
async function registrarIngreso(companyId, usuarioId, dedupMinutos) {
  try {
    if (dedupMinutos) {
      const { rows } = await pool.query(
        "SELECT 1 FROM login_log WHERE company_id = $1 AND usuario_id = $2 AND momento > now() - make_interval(mins => $3::int) LIMIT 1",
        [companyId, usuarioId, dedupMinutos]
      );
      if (rows.length) return;
    }
    const u = await dbGetOne(companyId, "accesoUsuarios", usuarioId);
    if (!u) return;
    await pool.query("INSERT INTO login_log (company_id, usuario_id, nombre, email) VALUES ($1, $2, $3, $4)", [companyId, usuarioId, u.nombre || "", u.email || ""]);
    if (Date.now() - ultimaLimpiezaIngresos > 24 * 3600 * 1000) {
      ultimaLimpiezaIngresos = Date.now();
      await pool.query("DELETE FROM login_log WHERE momento < now() - interval '13 months'");
    }
  } catch (err) { /* el registro de ingresos es auxiliar: se ignora cualquier error */ }
}
// Resumen de ingresos para el superAdmin: personas distintas que entraron (24 h / 7 días / 30 días), un renglón por usuario y los últimos ingresos.
async function dbIngresos() {
  const [resumen, usuarios, recientes] = await Promise.all([
    pool.query(`SELECT
        count(DISTINCT company_id || ':' || usuario_id) FILTER (WHERE momento > now() - interval '24 hours')::int AS h24,
        count(DISTINCT company_id || ':' || usuario_id) FILTER (WHERE momento > now() - interval '7 days')::int AS d7,
        count(DISTINCT company_id || ':' || usuario_id) FILTER (WHERE momento > now() - interval '30 days')::int AS d30,
        count(*)::int AS total, min(momento) AS desde
      FROM login_log`),
    pool.query(`SELECT l.company_id, l.usuario_id, max(l.nombre) AS nombre, max(l.email) AS email, COALESCE(max(e.nombre), '(empresa eliminada)') AS empresa,
        max(l.momento) AS ultimo, count(*) FILTER (WHERE l.momento > now() - interval '30 days')::int AS ult30, count(*)::int AS total
      FROM login_log l LEFT JOIN empresas e ON e.id = l.company_id
      GROUP BY l.company_id, l.usuario_id ORDER BY max(l.momento) DESC LIMIT 200`),
    pool.query(`SELECT l.momento AS at, l.nombre, l.email, COALESCE(e.nombre, '(empresa eliminada)') AS empresa
      FROM login_log l LEFT JOIN empresas e ON e.id = l.company_id ORDER BY l.momento DESC LIMIT 50`),
  ]);
  const r = resumen.rows[0] || {};
  return {
    resumen: { h24: r.h24 || 0, d7: r.d7 || 0, d30: r.d30 || 0, total: r.total || 0, desde: r.desde || null },
    usuarios: usuarios.rows.map((u) => ({ empresaId: u.company_id, usuarioId: u.usuario_id, nombre: u.nombre || "", email: u.email || "", empresa: u.empresa, ultimo: u.ultimo, ult30: Number(u.ult30), total: Number(u.total) })),
    recientes: recientes.rows.map((x) => ({ at: x.at, nombre: x.nombre || "", email: x.email || "", empresa: x.empresa })),
  };
}
// Contacto de cada empresa para el superAdmin: nombre, cargo y correo de sus usuarios con perfil de
// administrador (los primeros, que en una empresa registrada por sí sola es quien la creó). Solo lectura.
async function dbContactosPorEmpresa() {
  const { rows } = await pool.query(
    `SELECT u.company_id, u.data->>'nombre' AS nombre, u.data->>'email' AS email, u.data->>'cargo' AS cargo,
            COALESCE((p.data->>'esAdmin')::boolean, false) AS es_admin
     FROM records u
     LEFT JOIN records p ON p.company_id = u.company_id AND p.store = 'accesoPerfiles' AND p.id = u.data->>'perfilId'
     WHERE u.store = 'accesoUsuarios' AND COALESCE(u.data->>'activo', 'true') <> 'false'`
  );
  const porEmpresa = new Map();
  for (const r of rows) {
    if (!r.es_admin) continue;
    if (!porEmpresa.has(r.company_id)) porEmpresa.set(r.company_id, []);
    const lista = porEmpresa.get(r.company_id);
    if (lista.length < 3) lista.push({ nombre: r.nombre || "", cargo: r.cargo || "", email: r.email || "" });
  }
  return porEmpresa;
}
// Uso de almacenamiento por empresa (solo lectura, para el superAdmin). El tamaño de cada empresa es la
// suma de pg_column_size(data) de sus registros (lo que realmente ocupa lo guardado, ya comprimido por
// Postgres); no incluye índices ni el espacio interno de las tablas, por eso se informa también el tamaño
// total de la base de datos (pg_database_size) como referencia.
async function dbUsoPorEmpresa() {
  const [empresas, porStore, bd] = await Promise.all([
    pool.query(`SELECT e.id, e.nombre, e.aprobada, COALESCE(SUM(pg_column_size(r.data)), 0)::bigint AS bytes, COUNT(r.id)::int AS registros
                FROM empresas e LEFT JOIN records r ON r.company_id = e.id WHERE e.activo = true GROUP BY e.id, e.nombre, e.aprobada ORDER BY bytes DESC, e.nombre ASC`),
    pool.query("SELECT company_id, store, SUM(pg_column_size(data))::bigint AS bytes, COUNT(*)::int AS registros FROM records GROUP BY company_id, store"),
    pool.query("SELECT pg_database_size(current_database())::bigint AS bytes"),
  ]);
  const topPorEmpresa = new Map();
  for (const r of porStore.rows) {
    if (!topPorEmpresa.has(r.company_id)) topPorEmpresa.set(r.company_id, []);
    topPorEmpresa.get(r.company_id).push({ store: r.store, bytes: Number(r.bytes), registros: Number(r.registros) });
  }
  const lista = empresas.rows.map((e) => ({
    id: e.id,
    nombre: e.nombre,
    aprobada: e.aprobada,
    bytes: Number(e.bytes),
    registros: Number(e.registros),
    top: (topPorEmpresa.get(e.id) || []).sort((a, b) => b.bytes - a.bytes).slice(0, 4),
  }));
  return {
    empresas: lista,
    totalDatosBytes: lista.reduce((s, e) => s + e.bytes, 0),
    baseDatosBytes: Number(bd.rows[0] ? bd.rows[0].bytes : 0),
  };
}
async function dbGetEmpresa(id) {
  const { rows } = await pool.query("SELECT id, nombre, activo, aprobada FROM empresas WHERE id = $1", [id]);
  return rows[0] || null;
}
// aprobada=true para empresas creadas por un superAdmin (Configuración o
// seedIfEmpty): las está dando de alta a mano, no necesitan aprobarse a
// sí mismas. aprobada=false para el registro público (ver más abajo) --
// nace pendiente hasta que un superAdmin la apruebe.
async function dbCreateEmpresa(nombre, aprobada = true) {
  const id = slugify(nombre);
  await pool.query("INSERT INTO empresas (id, nombre, aprobada) VALUES ($1, $2, $3)", [id, nombre, aprobada]);
  return { id, nombre, activo: true, aprobada };
}
// Elimina una empresa por completo. Como records.company_id tiene una
// llave foránea "ON DELETE CASCADE" hacia empresas(id), esto borra en
// cascada absolutamente todos los datos de esa empresa (trabajadores,
// accidentes, EPP, usuarios, documentos, todo) -- es irreversible.
async function dbDeleteEmpresa(id) {
  await pool.query("DELETE FROM empresas WHERE id = $1", [id]);
}

// ---------- acceso a datos: STORES (scopeados por company_id) ----------
async function dbGetAll(companyId, store) {
  const { rows } = await pool.query(
    "SELECT data FROM records WHERE company_id = $1 AND store = $2 ORDER BY updated_at ASC",
    [companyId, store]
  );
  const out = rows.map((r) => r.data);
  return store === "accesoUsuarios" ? out.map(sanitizeUsuario) : out;
}
async function dbGetOne(companyId, store, id) {
  const { rows } = await pool.query(
    "SELECT data FROM records WHERE company_id = $1 AND store = $2 AND id = $3",
    [companyId, store, id]
  );
  return rows[0] ? rows[0].data : null;
}
async function dbUpsert(companyId, store, obj) {
  await pool.query(
    `INSERT INTO records (company_id, store, id, data, updated_at) VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (company_id, store, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
    [companyId, store, obj.id, obj]
  );
}
async function dbDeleteOne(companyId, store, id) {
  await pool.query("DELETE FROM records WHERE company_id = $1 AND store = $2 AND id = $3", [companyId, store, id]);
}
async function dbClearStore(companyId, store) {
  await pool.query("DELETE FROM records WHERE company_id = $1 AND store = $2", [companyId, store]);
}
// Única consulta que cruza empresas: busca accesoUsuarios por email en TODA
// la instalación (usa el índice records_email_idx de schema.sql). Solo la
// usa el login por correo -- nunca devuelve nombres de empresa antes de
// validar la clave contra cada candidato (ver POST /api/auth/login).
async function dbFindUsuariosPorEmail(email) {
  const { rows } = await pool.query(
    "SELECT company_id, data FROM records WHERE store = 'accesoUsuarios' AND lower(data->>'email') = $1",
    [String(email).toLowerCase()]
  );
  return rows.map((r) => ({ companyId: r.company_id, data: r.data }));
}

// ---------- superAdmin (dueño de la plataforma) ----------
// Vive en una tabla separada (platform_admins, ver schema.sql), FUERA de
// STORES/STORES_SET -- ninguna ruta que el cliente pueda llamar (incluida
// la genérica POST /api/accesoUsuarios) puede alcanzarla ni escribirla.
// Solo se otorga con scripts/otorgar-superadmin.js, corrido a mano por
// quien tiene acceso directo al servidor.
async function esSuperAdmin(email) {
  if (!email) return false;
  const { rows } = await pool.query("SELECT 1 FROM platform_admins WHERE email = $1", [String(email).toLowerCase()]);
  return rows.length > 0;
}
async function getCallerEmail(companyId, payload) {
  const usuario = await dbGetOne(companyId, "accesoUsuarios", payload.sub);
  return usuario && usuario.email ? String(usuario.email).toLowerCase() : null;
}

// ---------- límite simple de intentos de registro público (por IP) ----------
// Sin CAPTCHA ni dependencias nuevas: solo frena el abuso trivial de
// POST /api/public/empresas/registro (crear empresas en masa). Se reinicia
// si el proceso se reinicia -- suficiente para este estado del producto,
// no reemplaza una defensa anti-bot real si hiciera falta más adelante.
const registroIntentosPorIp = new Map();
const REGISTRO_MAX_POR_HORA = 5;
function permitirRegistroPublico(ip) {
  const ahora = Date.now();
  const ventana = 60 * 60 * 1000;
  const lista = (registroIntentosPorIp.get(ip) || []).filter((t) => ahora - t < ventana);
  if (lista.length >= REGISTRO_MAX_POR_HORA) return false;
  lista.push(ahora);
  registroIntentosPorIp.set(ip, lista);
  return true;
}

// ---------- redacción automática de documentos con IA ----------
// Usa la API de mensajes de Anthropic (Claude) para redactar un borrador de
// política, procedimiento o manual, dando como contexto los datos reales ya
// cargados en la empresa activa: rubro, áreas, el perfil de riesgos de la
// Matriz de riesgos, los focos críticos de Accidentabilidad y un resumen
// agregado del historial real de accidentes (solo conteos, nunca el detalle
// de cada caso). Para un Procedimiento, además cruza la Matriz de riesgos
// con el mismo criterio que ya usa el PDF de Control Documental
// (matrizLineasParaDocumento en index.html): líneas cuya medida de control
// administrativa "D" coincide exactamente con el nombre del documento, para
// que el borrador cubra en detalle justo los peligros que ese procedimiento
// debe controlar. Requiere que la variable de entorno ANTHROPIC_API_KEY esté
// configurada; si no lo está, se informa un error claro en vez de fallar de
// forma confusa. Usa fetch nativo de Node (disponible desde Node 18+), sin
// agregar ninguna dependencia nueva.
// La clave se limpia: al pegarla en Render suelen colarse espacios, saltos de línea, comillas
// o el texto "ANTHROPIC_API_KEY=", y con eso Anthropic responde "invalid x-api-key".
const ANTHROPIC_API_KEY = String(process.env.ANTHROPIC_API_KEY || "")
  .replace(/^\s*(export\s+)?ANTHROPIC_API_KEY\s*=\s*/i, "")
  .replace(/^\s*Bearer\s+/i, "")
  .replace(/[\s"'`]+/g, "");
// Aviso en el registro del servidor (sin mostrar la clave): sirve para comprobar que se leyó bien.
console.log(ANTHROPIC_API_KEY
  ? `IA: clave configurada (${ANTHROPIC_API_KEY.length} caracteres, empieza con "${ANTHROPIC_API_KEY.slice(0, 7)}")${ANTHROPIC_API_KEY.startsWith("sk-ant-") ? "" : " -- ATENCIÓN: una clave de Anthropic empieza con sk-ant-"}.`
  : "IA: no hay clave ANTHROPIC_API_KEY configurada.");
const ANTHROPIC_MODEL = "claude-sonnet-5";

// Los prompts piden texto plano, pero el modelo a veces igual devuelve
// sintaxis Markdown (##, **negrita**) que termina imprimiéndose literal en
// el PDF/textarea ("#### Objetivo" en vez de "Objetivo"). Se limpia acá,
// una sola vez, para las tres funciones que devuelven prosa larga.
function limpiarMarkdownIA(texto) {
  return String(texto || "")
    .split("\n")
    .map((linea) => linea.replace(/^\s*#{1,6}\s*/, "").replace(/\*\*(.*?)\*\*/g, "$1").replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1"))
    .join("\n");
}

const TIPO_DOC_LABEL_IA = { politica: "una Política de Seguridad y Salud en el Trabajo (SST)", procedimiento: "un Procedimiento o Instructivo de trabajo seguro", manual: "un Manual del sistema de gestión de prevención de riesgos" };

// Mismo cálculo de nivel de riesgo que usa el frontend (index.html: nivelRiesgo).
// Matriz de doble entrada de la MIPER (fila = probabilidad, columna = consecuencia):
// toda consecuencia 5 (Catastrófico) es "Muy alto" sin importar la probabilidad, y
// Raro (1) x Moderado (3) es una condición especial que da Medio.
const MATRIZ_NIVEL_TABLA_IA = {
  5: { 1: "Medio", 2: "Medio", 3: "Alto", 4: "Muy alto", 5: "Muy alto" },
  4: { 1: "Medio", 2: "Medio", 3: "Alto", 4: "Alto", 5: "Muy alto" },
  3: { 1: "Bajo", 2: "Medio", 3: "Medio", 4: "Alto", 5: "Muy alto" },
  2: { 1: "Bajo", 2: "Medio", 3: "Medio", 4: "Medio", 5: "Muy alto" },
  1: { 1: "Bajo", 2: "Bajo", 3: "Medio", 4: "Medio", 5: "Muy alto" },
};
function nivelRiesgoIA(p, c) {
  const fila = MATRIZ_NIVEL_TABLA_IA[Math.round(p || 0)];
  return (fila && fila[Math.round(c || 0)]) || "Bajo";
}
// Mismo parseo que usa el frontend (index.html: parseControlesBullets/jerarquiaDe)
// para leer las medidas de control jerarquizadas (A-E, DS 44) de una línea de
// la matriz, ya sea desde el campo estructurado o desde el texto libre heredado.
function jerarquiaDeIA(m) {
  if (Array.isArray(m.controlesJerarquizados) && m.controlesJerarquizados.length) return m.controlesJerarquizados;
  const partirLineas = (txt) => String(txt || "").split(/\n+/).map((l) => l.trim()).filter(Boolean);
  const bulletRe = /^[•\-\*]?\s*([A-E])\)\s*(.*)$/i;
  return partirLineas(m.controles).map((linea) => {
    const bm = linea.match(bulletRe);
    return { jerarquia: bm ? bm[1].toUpperCase() : "", texto: bm ? bm[2].trim() : linea };
  });
}

async function redactarDocumentoConIA(companyId, { tipo, nombre, contextoAdicional, documentoId }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La redacción con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const [empresa, areas, matriz, accidentes, catalogosExtra] = await Promise.all([
    dbGetAll(companyId, "empresa"),
    dbGetAll(companyId, "areas"),
    dbGetAll(companyId, "matriz"),
    dbGetAll(companyId, "accidentes"),
    dbGetAll(companyId, "catalogosExtra"),
  ]);
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  const nombresAreas = areas.map((a) => a.nombre).filter(Boolean).join(", ") || "no especificadas";
  const areaNombre = (id) => (areas.find((a) => a.id === id) || {}).nombre || "";
  const tipoDescripcion = TIPO_DOC_LABEL_IA[tipo] || "un documento del sistema de gestión de prevención de riesgos";

  // Perfil de riesgos: las líneas de la Matriz más críticas (por
  // probabilidad×consecuencia), para que el borrador se aterrice a los
  // peligros reales de la empresa en vez de hablar en términos genéricos.
  const perfilRiesgos = matriz
    .slice()
    .sort((a, b) => (b.probabilidad || 0) * (b.consecuencia || 0) - (a.probabilidad || 0) * (a.consecuencia || 0))
    .slice(0, 15)
    .map((m) => `- [${nivelRiesgoIA(m.probabilidad, m.consecuencia)}] ${areaNombre(m.areaId) || "Sin área"}: ${m.peligro || "peligro sin describir"} → ${m.riesgo || "riesgo sin describir"}`)
    .join("\n");

  const focosCriticos = ((catalogosExtra.find((c) => c.id === "focoCritico") || {}).valores || []).join(", ");

  const porTipo = {};
  accidentes.forEach((a) => { const k = a.tipo || "sin tipo"; porTipo[k] = (porTipo[k] || 0) + 1; });
  const resumenAccidentes = accidentes.length
    ? Object.entries(porTipo).map(([k, n]) => `${n} de tipo "${k}"`).join(", ") + ` (${accidentes.length} registros en total)`
    : "sin accidentes/incidentes registrados";

  // Para un Procedimiento, cruza la Matriz con el mismo criterio que el PDF
  // de Control Documental: líneas cuya medida de control administrativa (D)
  // está vinculada a este documento por id (documentoId, fuente de verdad,
  // solo aplica cuando se está redactando un documento ya guardado) o,
  // como respaldo, cuyo texto coincide exactamente (normalizado) con el
  // nombre del documento -- mismo criterio doble que matrizLineasParaDocumento
  // en el frontend (index.html).
  let riesgosEspecificos = "";
  if (tipo === "procedimiento" && (nombre || documentoId)) {
    const norm = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
    const keyTexto = norm(nombre);
    const lineas = matriz.filter((m) => jerarquiaDeIA(m).some((it) => it.jerarquia === "D" && (it.documentoId === documentoId || (nombre && norm(it.texto) === keyTexto))));
    if (lineas.length) {
      riesgosEspecificos = lineas
        .map((m) => `- Área ${areaNombre(m.areaId) || "sin área"}, ${[m.proceso, m.actividad].filter(Boolean).join(" / ") || "sin proceso/actividad"}: peligro "${m.peligro || "—"}", riesgo "${m.riesgo || "—"}" (nivel ${nivelRiesgoIA(m.probabilidad, m.consecuencia)})`)
        .join("\n");
    }
  }

  const prompt = `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024, DS N°594). Redacta el contenido completo de ${tipoDescripcion} para la siguiente empresa:

- Razón social: ${razonSocial}
- Rubro: ${rubro}
- Áreas de la empresa: ${nombresAreas}
- Nombre del documento a redactar: "${nombre}"
${contextoAdicional ? `- Contexto adicional indicado por el usuario: ${contextoAdicional}` : ""}

Datos reales ya cargados en el sistema de esta empresa, para que el contenido sea específico y no genérico:
- Perfil de riesgos (líneas más críticas de la Matriz de riesgos vigente, de mayor a menor nivel):
${perfilRiesgos || "  Sin líneas registradas todavía en la Matriz de riesgos."}
- Focos críticos de accidentabilidad registrados: ${focosCriticos || "no registrados"}
- Historial real de accidentes/incidentes: ${resumenAccidentes}
${riesgosEspecificos ? `\nEste documento está registrado en la Matriz de riesgos como medida de control administrativo (jerarquía D, DS 44) para estas líneas específicas -- el contenido DEBE cubrir en detalle exactamente estos peligros y riesgos, con los pasos/medidas concretas para controlarlos:\n${riesgosEspecificos}\n` : ""}
Redacta el contenido en español de Chile, en formato de texto plano con títulos numerados (1. Objetivo, 2. Alcance, 3. ...), listo para pegar directamente en el campo "Contenido" del documento. No uses sintaxis Markdown (nada de #, ##, **, _) -- los títulos van solo como "1. Objetivo", sin símbolos antes ni después. No agregues portada, tabla de control de versiones ni hoja de firmas (eso ya lo genera la app por separado). Sé concreto y aterrizado a los datos reales indicados arriba (rubro, áreas, riesgos, focos críticos), no genérico.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const texto = limpiarMarkdownIA((data.content || []).map((b) => b.text || "").join("\n").trim());
  if (!texto) {
    const err = new Error("El servicio de IA no devolvió contenido.");
    err.statusCode = 502;
    throw err;
  }
  return texto;
}

// ---------- Obligación de Informar los Riesgos Laborales (IRL) por cargo ----------
// DS N°44/2024, y Ley N°16.744 art. 66: el empleador debe informar oportuna
// y convenientemente a todos los trabajadores de los riesgos de su puesto, las
// medidas preventivas y los métodos de trabajo correcto, antes de que empiecen
// a trabajar. Mismo patrón que redactarDocumentoConIA: el prompt se arma con
// los riesgos reales de la Matriz para las áreas del cargo (no genéricos), y
// el resultado se revisa/edita en el frontend antes de guardar.
function normCargoIA(s) { return String(s || "").toLowerCase().replace(/\s+/g, " ").trim(); }

async function redactarIrlConIA(companyId, { cargo, areaIds, contextoAdicional }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La redacción con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const [empresa, areas, matriz, estudioEpp] = await Promise.all([
    dbGetAll(companyId, "empresa"),
    dbGetAll(companyId, "areas"),
    dbGetAll(companyId, "matriz"),
    dbGetAll(companyId, "estudioEpp"),
  ]);
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  const areaNombre = (id) => (areas.find((a) => a.id === id) || {}).nombre || "";
  const areaIdsSet = new Set(Array.isArray(areaIds) ? areaIds : []);
  const nombresAreas = [...areaIdsSet].map(areaNombre).filter(Boolean).join(", ") || "no especificadas";

  const lineasCargo = areaIdsSet.size ? matriz.filter((m) => areaIdsSet.has(m.areaId)) : matriz;
  const perfilRiesgos = lineasCargo
    .slice()
    .sort((a, b) => (b.probabilidad || 0) * (b.consecuencia || 0) - (a.probabilidad || 0) * (a.consecuencia || 0))
    .slice(0, 20)
    .map((m) => `- [${nivelRiesgoIA(m.probabilidad, m.consecuencia)}] ${areaNombre(m.areaId) || "Sin área"}: ${m.peligro || "peligro sin describir"} → ${m.riesgo || "riesgo sin describir"}. Controles ya definidos: ${m.controles || "sin controles definidos aún"}`)
    .join("\n");

  // El listado de riesgos y el de EPP se imprimen aparte como tablas reales
  // (matriz de riesgos y Estudio de necesidad de EPP, respectivamente) --
  // se le avisa al modelo para que no los repita como prosa y en cambio
  // los use solo como contexto para las medidas preventivas y métodos de
  // trabajo correcto.
  const eppDelCargo = estudioEpp.filter((r) => normCargoIA(r.cargo) === normCargoIA(cargo));
  const eppTexto = eppDelCargo.map((r) => `- Ante "${r.peligro || "peligro sin describir"}": ${r.epp || "EPP sin especificar"}`).join("\n");

  const prompt = `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024). Redacta el contenido de la "Obligación de Informar los Riesgos Laborales" (IRL/ODI) que la empresa debe entregar por escrito a cada trabajador del cargo indicado, conforme al DS N°44/2024 y al artículo 66 de la Ley N°16.744, ANTES de que empiece a desempeñar sus funciones.

- Razón social: ${razonSocial}
- Rubro: ${rubro}
- Cargo/puesto: "${cargo}"
- Áreas/procesos donde se desempeña este cargo: ${nombresAreas}
${contextoAdicional ? `- Contexto adicional indicado por el usuario: ${contextoAdicional}` : ""}

Riesgos reales ya identificados en la Matriz de riesgos de la empresa para esas áreas (de mayor a menor nivel) -- el documento final los imprime aparte como una tabla, así que NO los repitas uno por uno como texto; úsalos solo para que las medidas preventivas y métodos de trabajo que redactes sean específicos, no genéricos:
${perfilRiesgos || "  Sin líneas registradas todavía en la Matriz de riesgos para estas áreas -- redacta igual un IRL razonable para un cargo de este tipo en este rubro, dejando explícito que debe complementarse cuando se cargue la Matriz de riesgos de estas áreas."}

EPP ya definido para este cargo en el Estudio de necesidad de EPP (el documento final también lo imprime aparte como tabla -- NO lo repitas como texto, es solo contexto):
${eppTexto || "  Sin EPP definido todavía para este cargo en el Estudio de necesidad de EPP."}

Redacta en español de Chile, en formato de texto plano con títulos numerados, cubriendo obligatoriamente:
1. Identificación del cargo y áreas donde se desempeña.
2. Medidas preventivas generales para los riesgos de este cargo (aterrizadas a los riesgos reales de arriba, sin repetirlos uno por uno).
3. Métodos de trabajo correcto / procedimientos seguros a seguir.
4. Declaración final de que el trabajador fue informado antes de iniciar sus funciones (solo el texto de la declaración, sin dibujar tabla de firma ni de EPP -- eso lo agrega la app por separado).
No agregues portada, tabla de EPP, lista de riesgos ni numeración de páginas (eso ya lo genera la app). No uses sintaxis Markdown (nada de #, ##, **, _) -- los títulos van solo como "1. Identificación del cargo", sin símbolos antes ni después. Sé concreto y aterrizado a los datos reales indicados arriba, no genérico.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 4096,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const texto = limpiarMarkdownIA((data.content || []).map((b) => b.text || "").join("\n").trim());
  if (!texto) {
    const err = new Error("El servicio de IA no devolvió contenido.");
    err.statusCode = 502;
    throw err;
  }
  return texto;
}

const JERARQUIAS_VALIDAS = new Set(["A", "B", "C", "D", "E"]);
function clampEntero(v, min, max, fallback) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// ---------- sugerencia de líneas nuevas para la Matriz de riesgos con IA ----------
// Le pide a Claude que proponga líneas nuevas (peligro/riesgo/controles) para
// la Matriz de riesgos de la empresa activa, en JSON estructurado. Usa como
// contexto las líneas YA existentes para que el resultado "complemente" la
// matriz sin repetir lo ya cargado (si la matriz está vacía, simplemente no
// hay nada que evitar duplicar, y el resultado equivale a generarla desde
// cero). Las sugerencias NUNCA se guardan solas: el frontend las muestra en
// una previsualización con checkbox y el usuario decide cuáles agregar de
// verdad (mismo criterio ya usado en redactarDocumentoConIA).
async function sugerirMatrizConIA(companyId, { contextoAdicional, cantidad }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La sugerencia con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const cantidadPedida = clampEntero(cantidad, 1, 20, 8);
  const [empresa, areas, matriz] = await Promise.all([
    dbGetAll(companyId, "empresa"),
    dbGetAll(companyId, "areas"),
    dbGetAll(companyId, "matriz"),
  ]);
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  const areaNombre = (id) => (areas.find((a) => a.id === id) || {}).nombre || "";
  const listaAreas = areas.length
    ? areas.map((a) => `- id "${a.id}": ${a.nombre}`).join("\n")
    : "  (esta empresa todavía no tiene áreas registradas; usa areaId null)";

  const TOPE_LINEAS_EXISTENTES = 100;
  const lineasExistentes = matriz
    .slice(0, TOPE_LINEAS_EXISTENTES)
    .map((m) => `- ${areaNombre(m.areaId) || "Sin área"} / ${[m.proceso, m.actividad].filter(Boolean).join(" / ") || "sin proceso/actividad"}: ${m.peligro || "—"} → ${m.riesgo || "—"}`)
    .join("\n");
  const notaTruncado = matriz.length > TOPE_LINEAS_EXISTENTES ? `\n  (y ${matriz.length - TOPE_LINEAS_EXISTENTES} línea(s) más no listadas aquí)` : "";

  const prompt = `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024, DS N°594), especialista en construir Matrices de Identificación de Peligros y Evaluación de Riesgos (IPER).

Empresa:
- Razón social: ${razonSocial}
- Rubro: ${rubro}
- Áreas registradas (usa EXACTAMENTE uno de estos "id" en el campo areaId de cada línea que propongas, o null si ninguna aplica):
${listaAreas}
${contextoAdicional ? `- Contexto adicional indicado por el usuario: ${contextoAdicional}\n` : ""}
Líneas que YA existen en la Matriz de riesgos de esta empresa (no las repitas; tu tarea es COMPLEMENTAR, proponiendo peligros/riesgos distintos a los ya cubiertos${matriz.length ? "" : " -- como todavía no hay ninguna línea, proponlas desde cero para el rubro indicado"}):
${lineasExistentes || "  (todavía no hay ninguna línea cargada)"}${notaTruncado}

Propón exactamente ${cantidadPedida} línea(s) NUEVA(s) para la Matriz de riesgos, relevantes al rubro y áreas de esta empresa. Para cada línea, sigue la jerarquía de controles del DS 44 (Eliminación, Sustitución, Control de ingeniería, Control administrativo, EPP): incluye 2 a 4 medidas de control abarcando distintos niveles de esa jerarquía, y NUNCA dejes el EPP (jerarquía E) como única medida de control.

Responde ÚNICAMENTE con un array JSON válido (sin texto antes ni después, sin bloques de código markdown), con esta forma exacta:
[{"areaId": "id de área o null", "proceso": "...", "actividad": "...", "categoria": "Físico|Químico|Biológico|Ergonómico|Psicosocial|otro texto breve", "peligro": "...", "riesgo": "...", "probabilidad": 1, "consecuencia": 1, "controlesJerarquizados": [{"jerarquia": "A", "texto": "..."}]}]

probabilidad y consecuencia son enteros de 1 a 5. jerarquia es una sola letra A, B, C, D o E.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      // Cada línea (peligro/riesgo/2-4 medidas de control con texto en
      // español) puede pesar varios cientos de tokens; con un tope fijo,
      // pedir el máximo de 20 líneas cortaba la respuesta a la mitad y
      // dejaba un JSON incompleto (JSON.parse fallaba con un mensaje
      // confuso). Se escala con la cantidad pedida en vez de un valor fijo.
      max_tokens: Math.min(8000, 800 + cantidadPedida * 400),
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const texto = (data.content || []).map((b) => b.text || "").join("\n").trim();

  let crudo;
  try {
    // Extrae el array JSON aunque venga envuelto en bloques de código
    // markdown o con algo de texto antes/después (a pesar de la
    // instrucción de responder solo JSON, el modelo a veces lo agrega).
    const inicio = texto.indexOf("[");
    const fin = texto.lastIndexOf("]");
    if (inicio === -1 || fin === -1 || fin < inicio) throw new Error("sin array JSON");
    crudo = JSON.parse(texto.slice(inicio, fin + 1));
  } catch (e) {
    const cortada = data.stop_reason === "max_tokens";
    const err = new Error(cortada
      ? "La respuesta de la IA fue demasiado larga y se cortó a la mitad. Pide menos líneas e intenta de nuevo."
      : "La IA no devolvió un formato válido, intenta de nuevo.");
    err.statusCode = 502;
    throw err;
  }
  if (!Array.isArray(crudo)) {
    const err = new Error("La IA no devolvió un formato válido, intenta de nuevo.");
    err.statusCode = 502;
    throw err;
  }

  const areaIds = new Set(areas.map((a) => a.id));
  const sugerencias = crudo.slice(0, cantidadPedida).map((m) => ({
    areaId: m && areaIds.has(m.areaId) ? m.areaId : null,
    proceso: (m && String(m.proceso || "").trim()) || "",
    actividad: (m && String(m.actividad || "").trim()) || "",
    categoria: (m && String(m.categoria || "").trim()) || "",
    peligro: (m && String(m.peligro || "").trim()) || "",
    riesgo: (m && String(m.riesgo || "").trim()) || "",
    probabilidad: clampEntero(m && m.probabilidad, 1, 5, 3),
    consecuencia: clampEntero(m && m.consecuencia, 1, 5, 3),
    controlesJerarquizados: (m && Array.isArray(m.controlesJerarquizados) ? m.controlesJerarquizados : [])
      .filter((c) => c && JERARQUIAS_VALIDAS.has(String(c.jerarquia || "").toUpperCase()))
      .map((c) => ({ jerarquia: String(c.jerarquia).toUpperCase(), texto: String(c.texto || "").trim(), responsable: "", plazo: "" })),
  }));

  return sugerencias;
}

// ---------- evaluación de riesgos de una actividad a partir de FOTOS con IA ----------
// Recibe hasta 6 fotos (ya reducidas por el navegador, en base64) de una actividad
// o puesto de trabajo y le pide a Claude, que además ve las imágenes, líneas
// candidatas para la Matriz de riesgos con la misma forma que sugerirMatrizConIA
// más "evidencia" (qué se ve en la foto que lo justifica). Las fotos NO se
// guardan en ningún lado: viajan solo en esta solicitud. Igual que las demás
// sugerencias, el frontend las muestra para revisión y NUNCA se agregan solas.
const FOTOS_IA_MAX = 6;
const FOTOS_IA_TIPOS = new Set(["image/jpeg", "image/png", "image/webp"]);
// modo "ast": análisis de una tarea puntual para la AST (Análisis de Seguridad del Trabajo). En vez de
// complementar la Matriz, propone los riesgos propios de esa tarea y medidas prácticas de terreno, sin
// repetir los que la AST ya tiene cargados (yaCargados). Misma forma de respuesta.
async function evaluarFotosConIA(companyId, { imagenes, areaId, actividad, contextoAdicional, cantidad, modo, yaCargados }) {
  const esAst = modo === "ast";
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La evaluación con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const fotos = Array.isArray(imagenes) ? imagenes : [];
  if (!fotos.length) { const err = new Error("Debes adjuntar al menos una foto."); err.statusCode = 400; throw err; }
  if (fotos.length > FOTOS_IA_MAX) { const err = new Error(`Puedes enviar como máximo ${FOTOS_IA_MAX} fotos por análisis.`); err.statusCode = 400; throw err; }
  for (const f of fotos) {
    if (!f || !FOTOS_IA_TIPOS.has(String(f.tipo)) || typeof f.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(f.data) || f.data.length < 100) {
      const err = new Error("Alguna de las fotos no tiene un formato válido (se aceptan JPG, PNG o WEBP).");
      err.statusCode = 400;
      throw err;
    }
    if (f.data.length > 7 * 1024 * 1024) { const err = new Error("Una de las fotos pesa demasiado; súbela más liviana."); err.statusCode = 400; throw err; }
  }
  const cantidadPedida = clampEntero(cantidad, 1, 12, 6);
  const [empresa, areas, matriz] = await Promise.all([
    dbGetAll(companyId, "empresa"),
    dbGetAll(companyId, "areas"),
    dbGetAll(companyId, "matriz"),
  ]);
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  const areaElegida = areas.find((a) => a.id === areaId) || null;
  const listaAreas = areas.length
    ? areas.map((a) => `- id "${a.id}": ${a.nombre}`).join("\n")
    : "  (esta empresa todavía no tiene áreas registradas; usa areaId null)";
  const TOPE_EXISTENTES = 60;
  const existentes = matriz.filter((m) => !areaElegida || m.areaId === areaElegida.id);
  const lineasExistentes = existentes
    .slice(0, TOPE_EXISTENTES)
    .map((m) => `- ${[m.proceso, m.actividad].filter(Boolean).join(" / ") || "sin proceso/actividad"}: ${m.peligro || "—"} → ${m.riesgo || "—"}`)
    .join("\n");
  const astYaCargados = (Array.isArray(yaCargados) ? yaCargados : [])
    .map((t) => String(t == null ? "" : t).replace(/\s+/g, " ").trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 40)
    .map((t) => `- ${t}`)
    .join("\n");

  const prompt = esAst ? `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024, DS N°594), especialista en elaborar el AST (Análisis de Seguridad del Trabajo) que se revisa con los trabajadores justo antes de iniciar una tarea.

Te adjunto ${fotos.length} foto(s) del lugar o de la tarea que se va a realizar. Analízalas e identifica los peligros y riesgos propios de ESTA tarea puntual, con las medidas de control que el equipo debe aplicar en terreno.

Empresa:
- Razón social: ${razonSocial}
- Rubro: ${rubro}
${areaElegida ? `- Área de la tarea: "${areaElegida.nombre}".\n` : ""}${actividad ? `- Tarea / actividad indicada por el usuario: ${actividad}\n` : ""}${contextoAdicional ? `- Contexto adicional: ${contextoAdicional}\n` : ""}
Riesgos que la AST YA tiene cargados (no los repitas; complementa con lo que falta):
${astYaCargados || "  (todavía no hay ninguno)"}

Reglas importantes:
- Basa tus propuestas en lo que REALMENTE se ve en las fotos (condiciones del lugar, equipos, herramientas, materiales, energías, orden, entorno). Si algo es un supuesto porque no se alcanza a ver, dilo expresamente en "evidencia" (por ejemplo "supuesto, no visible en las fotos").
- NO identifiques ni describas personas (ni rostros ni rasgos); refiérete solo a las condiciones, equipos, tareas y entorno.
- Propón hasta ${cantidadPedida} riesgo(s), ordenados del más importante al menos importante. Para cada uno entrega 2 a 3 medidas de control prácticas y concretas, aplicables por el equipo antes y durante la tarea, siguiendo la jerarquía de controles del DS 44 (A Eliminación, B Sustitución, C Control de ingeniería, D Control administrativo, E EPP) y NUNCA dejes el EPP como única medida.
- "evidencia" indica en qué foto (por número, desde 1) y qué elemento visible justifica el riesgo (máximo 25 palabras).
- "observaciones" resume en 2 o 3 frases lo que se observa en general (lugar, equipos, orden, condiciones) y qué no pudo evaluarse con estas fotos (máximo 60 palabras).
- Sé conciso: peligro y riesgo en frases cortas; cada medida de control en una sola frase de máximo 20 palabras.

Responde ÚNICAMENTE con un objeto JSON válido (sin texto antes ni después, sin bloques de código markdown), con esta forma exacta:
{"observaciones": "...", "lineas": [{"peligro": "...", "riesgo": "...", "probabilidad": 1, "consecuencia": 1, "controlesJerarquizados": [{"jerarquia": "A", "texto": "..."}], "evidencia": "..."}]}

probabilidad y consecuencia son enteros de 1 a 5. jerarquia es una sola letra A, B, C, D o E.` : `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024, DS N°594), especialista en construir Matrices de Identificación de Peligros y Evaluación de Riesgos (IPER).

Te adjunto ${fotos.length} foto(s) de una actividad o puesto de trabajo. Analízalas y propón líneas para la Matriz de riesgos.

Empresa:
- Razón social: ${razonSocial}
- Rubro: ${rubro}
- Áreas registradas (usa EXACTAMENTE uno de estos "id" en areaId, o null si ninguna aplica):
${listaAreas}
${areaElegida ? `- El usuario indicó que la actividad corresponde al área "${areaElegida.nombre}" (id "${areaElegida.id}").\n` : ""}${actividad ? `- Descripción de la actividad indicada por el usuario: ${actividad}\n` : ""}${contextoAdicional ? `- Contexto adicional: ${contextoAdicional}\n` : ""}
Líneas que YA existen en la Matriz${areaElegida ? " para esa área" : ""} (no las repitas; complementa):
${lineasExistentes || "  (todavía no hay ninguna)"}

Reglas importantes:
- Basa tus propuestas en lo que REALMENTE se ve en las fotos. Si algo es un supuesto porque no se alcanza a ver, dilo expresamente en "evidencia" (por ejemplo "supuesto, no visible en las fotos").
- NO identifiques ni describas personas (ni rostros ni rasgos); refiérete solo a las condiciones, equipos, tareas y entorno.
- Propón hasta ${cantidadPedida} línea(s). Para cada una, sigue la jerarquía de controles del DS 44 (A Eliminación, B Sustitución, C Control de ingeniería, D Control administrativo, E EPP): 2 a 4 medidas abarcando distintos niveles y NUNCA dejes el EPP como única medida.
- "evidencia" indica en qué foto (por número, desde 1) y qué elemento visible justifica la línea (máximo 25 palabras).
- "observaciones" resume en 2 o 3 frases lo que se observa en general (actividad, equipos, orden, condiciones) y qué no pudo evaluarse con estas fotos (máximo 60 palabras).
- Sé conciso: proceso, actividad, peligro y riesgo en frases cortas; cada medida de control en una sola frase de máximo 20 palabras; entre 2 y 3 medidas por línea. Escribe primero las líneas más importantes.

Responde ÚNICAMENTE con un objeto JSON válido (sin texto antes ni después, sin bloques de código markdown), con esta forma exacta:
{"observaciones": "...", "lineas": [{"areaId": "id de área o null", "proceso": "...", "actividad": "...", "categoria": "Físico|Químico|Biológico|Ergonómico|Psicosocial|otro texto breve", "peligro": "...", "riesgo": "...", "probabilidad": 1, "consecuencia": 1, "controlesJerarquizados": [{"jerarquia": "A", "texto": "..."}], "evidencia": "..."}]}

probabilidad y consecuencia son enteros de 1 a 5. jerarquia es una sola letra A, B, C, D o E.`;

  const contenido = fotos.map((f) => ({ type: "image", source: { type: "base64", media_type: String(f.tipo), data: f.data } }));
  contenido.push({ type: "text", text: prompt });

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      // Con fotos la IA describe más (evidencia + observaciones): un tope bajo cortaba la
      // respuesta incluso con 3 líneas. Se deja holgura y, si igual se corta, se rescatan
      // las líneas completas (ver rescatarLineasIA).
      max_tokens: Math.min(9000, 2500 + cantidadPedida * 800),
      messages: [{ role: "user", content: contenido }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const texto = (data.content || []).map((b) => b.text || "").join("\n").trim();
  const cortada = data.stop_reason === "max_tokens";

  let crudo, parcial = false;
  try {
    const inicio = texto.indexOf("{");
    const fin = texto.lastIndexOf("}");
    if (inicio === -1 || fin === -1 || fin < inicio) throw new Error("sin objeto JSON");
    crudo = JSON.parse(texto.slice(inicio, fin + 1));
  } catch (e) {
    // Respuesta cortada a la mitad: se aprovechan las líneas que sí llegaron completas.
    const rescatado = cortada ? rescatarLineasIA(texto) : null;
    if (rescatado && rescatado.lineas.length) { crudo = rescatado; parcial = true; }
    else {
      const err = new Error(cortada
        ? "La respuesta de la IA fue demasiado larga y se cortó a la mitad. Pide menos líneas e intenta de nuevo."
        : "La IA no devolvió un formato válido, intenta de nuevo.");
      err.statusCode = 502;
      throw err;
    }
  }
  if (!crudo || !Array.isArray(crudo.lineas)) {
    const err = new Error("La IA no devolvió un formato válido, intenta de nuevo.");
    err.statusCode = 502;
    throw err;
  }

  const areaIds = new Set(areas.map((a) => a.id));
  const sugerencias = crudo.lineas.slice(0, cantidadPedida).map((m) => ({
    areaId: areaElegida ? areaElegida.id : (m && areaIds.has(m.areaId) ? m.areaId : null),
    proceso: (m && String(m.proceso || "").trim()) || "",
    actividad: (m && String(m.actividad || "").trim()) || "",
    categoria: (m && String(m.categoria || "").trim()) || "",
    peligro: (m && String(m.peligro || "").trim()) || "",
    riesgo: (m && String(m.riesgo || "").trim()) || "",
    probabilidad: clampEntero(m && m.probabilidad, 1, 5, 3),
    consecuencia: clampEntero(m && m.consecuencia, 1, 5, 3),
    evidencia: (m && String(m.evidencia || "").trim()) || "",
    origen: "fotos",
    controlesJerarquizados: (m && Array.isArray(m.controlesJerarquizados) ? m.controlesJerarquizados : [])
      .filter((c) => c && JERARQUIAS_VALIDAS.has(String(c.jerarquia || "").toUpperCase()))
      .map((c) => ({ jerarquia: String(c.jerarquia).toUpperCase(), texto: String(c.texto || "").trim(), responsable: "", plazo: "" })),
  })).filter((m) => m.peligro || m.riesgo);

  return { observaciones: String(crudo.observaciones || "").trim(), sugerencias, parcial };
}
// Rescata las líneas completas de un JSON {"observaciones":"…","lineas":[{…},{…},{…  cortado a la mitad.
function rescatarLineasIA(texto) {
  const lineas = [];
  const iLineas = texto.indexOf('"lineas"');
  const iArr = iLineas === -1 ? -1 : texto.indexOf("[", iLineas);
  if (iArr === -1) return null;
  let profundidad = 0, enCadena = false, escape = false, inicioObj = -1;
  for (let i = iArr + 1; i < texto.length; i++) {
    const c = texto[i];
    if (enCadena) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') enCadena = false;
      continue;
    }
    if (c === '"') enCadena = true;
    else if (c === "{") { if (profundidad === 0) inicioObj = i; profundidad++; }
    else if (c === "}") {
      profundidad--;
      if (profundidad === 0 && inicioObj !== -1) {
        try { lineas.push(JSON.parse(texto.slice(inicioObj, i + 1))); } catch (e) { /* objeto dañado: se omite */ }
        inicioObj = -1;
      }
    } else if (c === "]" && profundidad === 0) break;
  }
  const m = /"observaciones"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(texto);
  let observaciones = "";
  if (m) { try { observaciones = JSON.parse('"' + m[1] + '"'); } catch (e) { observaciones = m[1]; } }
  return { observaciones, lineas };
}

// ---------- revisión de las medidas de control de una línea de la matriz con IA ----------
// Evalúa las medidas actuales de UNA línea frente al peligro/riesgo y a la
// jerarquía de controles del DS 44, y propone medidas faltantes. Nunca modifica
// la matriz: el frontend muestra el resultado y el usuario decide qué agregar.
const VEREDICTOS_CONTROL_VALIDOS = new Set(["adecuada", "mejorable", "insuficiente"]);
const JERARQUIA_NOMBRE_IA = { A: "Eliminación", B: "Sustitución", C: "Control de ingeniería", D: "Control administrativo", E: "Elementos de protección personal (EPP)" };
async function revisarControlesConIA(companyId, { matrizId }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La revisión con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const [empresa, areas, matriz] = await Promise.all([
    dbGetAll(companyId, "empresa"),
    dbGetAll(companyId, "areas"),
    dbGetAll(companyId, "matriz"),
  ]);
  const m = matriz.find((x) => x.id === matrizId);
  if (!m) {
    const err = new Error("No se encontró la línea de la matriz a revisar.");
    err.statusCode = 404;
    throw err;
  }
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  const area = (areas.find((a) => a.id === m.areaId) || {}).nombre || "sin área";
  const medidas = jerarquiaDeIA(m);
  const listaMedidas = medidas.length
    ? medidas.map((c, i) => `${i}. [${c.jerarquia ? `${c.jerarquia} - ${JERARQUIA_NOMBRE_IA[c.jerarquia] || c.jerarquia}` : "sin clasificar"}] ${c.texto || "(sin texto)"}${c.responsable ? ` (responsable: ${c.responsable})` : ""}`).join("\n")
    : "(esta línea todavía no tiene medidas de control)";
  const nivelPuro = nivelRiesgoIA(m.probabilidad, m.consecuencia);
  const tieneResidual = Number(m.probabilidadResidual) > 0 && Number(m.consecuenciaResidual) > 0;
  const nivelResidual = tieneResidual ? nivelRiesgoIA(m.probabilidadResidual, m.consecuenciaResidual) : "";

  const prompt = `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024, DS N°594). Revisas las medidas de control de una línea de la Matriz de Identificación de Peligros y Evaluación de Riesgos (IPER) de una empresa.

Empresa: ${razonSocial} (rubro: ${rubro})
Área: ${area}
Proceso / actividad: ${[m.proceso, m.actividad].filter(Boolean).join(" / ") || "no indicado"}
Categoría: ${m.categoria || "no indicada"}
Peligro: ${m.peligro || "no indicado"}
Riesgo: ${m.riesgo || "no indicado"}${m.efecto ? `\nEfecto: ${m.efecto}` : ""}
Nivel de riesgo puro: ${nivelPuro} (probabilidad ${m.probabilidad || "?"} x consecuencia ${m.consecuencia || "?"})${tieneResidual ? `\nNivel de riesgo residual evaluado: ${nivelResidual}` : ""}

Medidas de control actuales, numeradas desde 0 (la letra es la jerarquía del DS 44: A Eliminación, B Sustitución, C Control de ingeniería, D Control administrativo, E EPP):
${listaMedidas}

Tu tarea:
1. Evalúa CADA medida actual: veredicto "adecuada" (controla bien el peligro), "mejorable" (sirve pero es vaga, incompleta o genérica) o "insuficiente" (no controla realmente el peligro o está mal clasificada). Si la letra de jerarquía asignada no corresponde al tipo de medida, indica la letra correcta en "jerarquiaSugerida"; si está bien o no estaba clasificada y no tienes certeza, usa "".
2. Indica qué medidas faltan, privilegiando las de mayor jerarquía (A, B, C) cuando sean realistas para este rubro y actividad, y no dejes el EPP como única barrera. Propón como máximo 4 medidas faltantes, concretas y específicas (no frases genéricas como "tener cuidado" o "capacitar al personal").
3. Haz un resumen de 2 a 3 frases con tu diagnóstico general de las medidas de esta línea.

No inventes datos que no estén arriba. Si no hay medidas actuales, "evaluacion" va vacío y solo propones faltantes.

Responde ÚNICAMENTE con un objeto JSON válido (sin texto antes ni después, sin bloques de código markdown), con esta forma exacta:
{"resumen": "...", "evaluacion": [{"indice": 0, "veredicto": "adecuada|mejorable|insuficiente", "jerarquiaSugerida": "A|B|C|D|E o vacío", "comentario": "..."}], "faltantes": [{"jerarquia": "A", "texto": "...", "motivo": "..."}]}`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 2500,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const texto = (data.content || []).map((b) => b.text || "").join("\n").trim();

  let crudo;
  try {
    const inicio = texto.indexOf("{");
    const fin = texto.lastIndexOf("}");
    if (inicio === -1 || fin === -1 || fin < inicio) throw new Error("sin objeto JSON");
    crudo = JSON.parse(texto.slice(inicio, fin + 1));
  } catch (e) {
    const err = new Error(data.stop_reason === "max_tokens"
      ? "La respuesta de la IA fue demasiado larga y se cortó. Intenta de nuevo."
      : "La IA no devolvió un formato válido, intenta de nuevo.");
    err.statusCode = 502;
    throw err;
  }
  const corto = (v, max) => String(v || "").trim().slice(0, max);
  const evaluacion = (Array.isArray(crudo.evaluacion) ? crudo.evaluacion : [])
    .filter((e) => e && Number.isInteger(e.indice) && e.indice >= 0 && e.indice < medidas.length)
    .map((e) => ({
      indice: e.indice,
      veredicto: VEREDICTOS_CONTROL_VALIDOS.has(String(e.veredicto || "").toLowerCase()) ? String(e.veredicto).toLowerCase() : "mejorable",
      jerarquiaSugerida: JERARQUIAS_VALIDAS.has(String(e.jerarquiaSugerida || "").toUpperCase()) ? String(e.jerarquiaSugerida).toUpperCase() : "",
      comentario: corto(e.comentario, 500),
    }));
  const faltantes = (Array.isArray(crudo.faltantes) ? crudo.faltantes : [])
    .filter((f) => f && JERARQUIAS_VALIDAS.has(String(f.jerarquia || "").toUpperCase()) && String(f.texto || "").trim())
    .slice(0, 4)
    .map((f) => ({ jerarquia: String(f.jerarquia).toUpperCase(), texto: corto(f.texto, 400), motivo: corto(f.motivo, 400) }));
  return { resumen: corto(crudo.resumen, 1000), evaluacion, faltantes };
}

const TIPOS_ITEM_FORMATO_VALIDOS = new Set(["check", "texto"]);

// ---------- sugerencia de ítems para un formato de inspección/observación con IA ----------
// Igual criterio que sugerirMatrizConIA: nunca se guarda sola, el frontend
// agrega las sugerencias a la misma tabla editable (currentFmtItems) que ya
// usa el constructor manual y la importación desde Excel, así que sirve
// tanto para armar un formato nuevo como para completar uno ya existente
// (basta con que el frontend ya haya cargado sus ítems ahí antes de pedir
// sugerencias).
async function sugerirFormatoInspeccionConIA(companyId, { tema, categoria, contextoAdicional, itemsExistentes, cantidad }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La sugerencia con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const temaTexto = String(tema || "").trim();
  if (!temaTexto) {
    const err = new Error('Debes indicar el "Nombre del formato" antes de pedir ítems sugeridos, para que la IA sepa sobre qué tema proponerlos.');
    err.statusCode = 400;
    throw err;
  }
  const cantidadPedida = clampEntero(cantidad, 1, 20, 8);
  const [empresa, matriz] = await Promise.all([
    dbGetAll(companyId, "empresa"),
    dbGetAll(companyId, "matriz"),
  ]);
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";

  // Acota el perfil de riesgos al tema del formato (a diferencia de
  // redactarDocumentoConIA, que usa las líneas más críticas sin filtrar):
  // busca líneas cuyo peligro/riesgo/categoría/actividad/proceso comparta
  // alguna palabra con el tema. Si ninguna coincide, cae al listado
  // general de las más críticas (mismo criterio de "fallback silencioso"
  // que usa redactarDocumentoConIA cuando no hay coincidencia específica).
  const normPalabras = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const palabrasTema = new Set(normPalabras(temaTexto));
  const textoLinea = (m) => [m.peligro, m.riesgo, m.categoria, m.actividad, m.proceso].filter(Boolean).join(" ");
  const nivel = (m) => (m.probabilidad || 0) * (m.consecuencia || 0);
  let relevantes = palabrasTema.size
    ? matriz.filter((m) => normPalabras(textoLinea(m)).some((w) => palabrasTema.has(w)))
    : [];
  if (!relevantes.length) relevantes = matriz.slice().sort((a, b) => nivel(b) - nivel(a));
  const perfilRiesgos = relevantes.slice(0, 15).map((m) => `- ${m.peligro || "peligro sin describir"} → ${m.riesgo || "riesgo sin describir"}`).join("\n");

  const CATEGORIA_DESC = { ambos: "tanto para Inspección como para Observación", inspeccion: "para una Inspección", observacion: "para una Observación" };
  const categoriaDesc = CATEGORIA_DESC[categoria] || "para un formato de inspección/observación";
  const existentesTexto = (Array.isArray(itemsExistentes) ? itemsExistentes : []).filter(Boolean).map((t) => `- ${t}`).join("\n");

  const prompt = `Eres un prevencionista de riesgos experto en normativa chilena (Ley N°16.744, DS N°44/2024, DS N°594). Estás construyendo un formato/checklist ${categoriaDesc}, llamado "${temaTexto}".

Empresa:
- Razón social: ${razonSocial}
- Rubro: ${rubro}
${contextoAdicional ? `- Contexto adicional indicado por el usuario: ${contextoAdicional}\n` : ""}
Peligros/riesgos reales de la empresa relacionados con este tema (Matriz de riesgos vigente, cuando aplica):
${perfilRiesgos || "  Sin líneas relacionadas registradas todavía en la Matriz de riesgos."}

Ítems que YA están en este formato (no los repitas; tu tarea es COMPLEMENTAR)${existentesTexto ? ":" : " (todavía no hay ninguno)."}
${existentesTexto}

Propón exactamente ${cantidadPedida} ítems NUEVOS de checklist, concretos y verificables en terreno por un inspector. Para cada ítem decide el tipo de respuesta: "check" si se responde Cumple/No cumple/N/A (la mayoría de los casos), o "texto" SOLO cuando de verdad haga falta anotar un dato libre (una cantidad, una fecha, un nombre, una medición).

Responde ÚNICAMENTE con un array JSON válido (sin texto antes ni después, sin bloques de código markdown), con esta forma exacta:
[{"text": "...", "tipo": "check"}]`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: Math.min(4000, 400 + cantidadPedida * 120),
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const texto = (data.content || []).map((b) => b.text || "").join("\n").trim();

  let crudo;
  try {
    const inicio = texto.indexOf("[");
    const fin = texto.lastIndexOf("]");
    if (inicio === -1 || fin === -1 || fin < inicio) throw new Error("sin array JSON");
    crudo = JSON.parse(texto.slice(inicio, fin + 1));
  } catch (e) {
    const cortada = data.stop_reason === "max_tokens";
    const err = new Error(cortada
      ? "La respuesta de la IA fue demasiado larga y se cortó a la mitad. Pide menos ítems e intenta de nuevo."
      : "La IA no devolvió un formato válido, intenta de nuevo.");
    err.statusCode = 502;
    throw err;
  }
  if (!Array.isArray(crudo)) {
    const err = new Error("La IA no devolvió un formato válido, intenta de nuevo.");
    err.statusCode = 502;
    throw err;
  }

  const sugerencias = crudo
    .slice(0, cantidadPedida)
    .map((it) => ({
      text: (it && String(it.text || "").trim()) || "",
      tipo: it && TIPOS_ITEM_FORMATO_VALIDOS.has(String(it.tipo || "").toLowerCase()) ? String(it.tipo).toLowerCase() : "check",
    }))
    .filter((it) => it.text);

  return sugerencias;
}

// ---------- redacción de un hallazgo/observación con IA ----------
// A partir de una nota breve/informal que el inspector ya escribió en
// terreno, le da forma de descripción formal. A diferencia de las otras
// dos funciones de IA, no necesita el perfil de riesgos completo de la
// empresa: es una redacción puntual de lo que el inspector ya observó, no
// un documento que deba cubrir todo el perfil de riesgo.
async function redactarHallazgoConIA(companyId, { notaBreve, nivel, areaNombre, tipoRegistro, formatoNombre, descripcionInspeccion }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("La redacción con IA no está configurada en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const notaTexto = String(notaBreve || "").trim();
  if (!notaTexto) {
    const err = new Error("Escribe primero una nota breve del hallazgo (aunque sea informal) para que la IA la redacte en forma más formal.");
    err.statusCode = 400;
    throw err;
  }
  const [empresa] = await Promise.all([dbGetAll(companyId, "empresa")]);
  const razonSocial = (empresa[0] && empresa[0].razonSocial) || "la empresa";
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  const NIVEL_LABEL_IA = { bajo: "Bajo", medio: "Medio", alto: "Alto", critico: "Muy alto" };
  const tipoRegistroTexto = tipoRegistro === "observacion" ? "una Observación" : "una Inspección";

  const prompt = `Eres un prevencionista de riesgos experto en normativa chilena (DS N°44/2024, DS N°594, Ley N°16.744). Redacta en español de Chile la descripción formal de un hallazgo detectado durante ${tipoRegistroTexto} de seguridad en ${razonSocial} (rubro: ${rubro})${formatoNombre ? `, formato "${formatoNombre}"` : ""}${areaNombre ? `, área "${areaNombre}"` : ""}.
${descripcionInspeccion ? `Contexto general de esta visita: ${descripcionInspeccion}\n` : ""}Nivel de riesgo asignado por el inspector: ${NIVEL_LABEL_IA[nivel] || "Bajo"}.
Nota breve/informal escrita por el inspector en terreno: "${notaTexto}"

Redacta la descripción del hallazgo en 2 a 4 frases, en tono técnico y objetivo, lista para quedar registrada formalmente. No inventes datos que la nota no menciona (no agregues números, nombres ni fechas que no estén en la nota) -- solo dale forma clara y profesional a lo que el inspector ya escribió. Responde únicamente con el texto de la descripción, sin títulos, comillas ni texto adicional.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 600,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch (e) {}
    const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
    err.statusCode = 502;
    throw err;
  }
  const data = await res.json();
  const descripcion = limpiarMarkdownIA((data.content || []).map((b) => b.text || "").join("\n").trim());
  if (!descripcion) {
    const err = new Error("El servicio de IA no devolvió contenido.");
    err.statusCode = 502;
    throw err;
  }
  return descripcion;
}

// ---------- Asistente del Protocolo TME: análisis de fotos con IA ----------
// Apoya la identificación de factores de riesgo de trastornos musculoesqueléticos
// (Protocolo TME V3 del MINSAL y Guía Técnica MMC): observa las fotos de una tarea,
// estima ángulos de postura como referencia (las medidas del goniómetro / Angle Meter
// del evaluador siempre mandan) y propone medidas de control jerarquizadas.
// Usa salida estructurada (JSON Schema) para no depender de rescatar JSON a mano.
const TME_IA_MODEL = "claude-opus-5-6";
const TME_IA_FACTORES = {
  repetitivo: "Trabajo repetitivo de miembros superiores",
  postura: "Posturas de trabajo estáticas o forzadas",
  mmcLev: "Manejo manual de carga: levantamiento, descenso o transporte",
  mmcEmp: "Manejo manual de carga: empuje o arrastre",
  pacientes: "Manejo manual de personas o pacientes",
  vibCuerpo: "Vibración de cuerpo completo",
  vibMano: "Vibración del segmento mano-brazo",
};
const TME_IA_SEGMENTOS = {
  troncoFlex: "flexión de tronco (inclinación hacia adelante respecto a la vertical)",
  cuelloFlex: "flexión de cuello (cabeza inclinada hacia adelante respecto al tronco)",
  brazoElev: "elevación del brazo respecto al tronco (miembro con más exigencia)",
  rodillaSentadoAng: "ángulo interno de la rodilla estando sentado (90° = muslo y pierna en ángulo recto)",
};
const TME_IA_ESQUEMA = {
  type: "object",
  additionalProperties: false,
  required: ["observaciones", "factores", "angulos", "medidas"],
  properties: {
    observaciones: { type: "string" },
    factores: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["factor", "observacion", "posiblesCriticas"],
        properties: {
          factor: { type: "string", enum: Object.keys(TME_IA_FACTORES) },
          observacion: { type: "string" },
          posiblesCriticas: { type: "array", items: { type: "string" } },
        },
      },
    },
    angulos: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["segmento", "grados", "foto", "confianza", "nota"],
        properties: {
          segmento: { type: "string", enum: Object.keys(TME_IA_SEGMENTOS) },
          grados: { type: "integer" },
          foto: { type: "integer" },
          confianza: { type: "string", enum: ["alta", "media", "baja"] },
          nota: { type: "string" },
        },
      },
    },
    medidas: {
      type: "array",
      items: {
        type: "object", additionalProperties: false,
        required: ["factor", "jerarquia", "texto", "justificacion"],
        properties: {
          factor: { type: "string", enum: Object.keys(TME_IA_FACTORES) },
          jerarquia: { type: "string", enum: ["A", "B", "C", "D", "E"] },
          texto: { type: "string" },
          justificacion: { type: "string" },
        },
      },
    },
  },
};
const recortarTextoIA = (v, n) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, n);

async function analizarTareaTmeConIA(companyId, { imagenes, puesto, tarea, descripcion, horasDia, factores, datos, medidasActuales }) {
  if (!ANTHROPIC_API_KEY) {
    const err = new Error("El análisis con IA no está configurado en este servidor: falta la variable de entorno ANTHROPIC_API_KEY.");
    err.statusCode = 500;
    throw err;
  }
  const fotos = Array.isArray(imagenes) ? imagenes : [];
  if (!fotos.length) { const err = new Error("Agrega al menos una foto de la tarea."); err.statusCode = 400; throw err; }
  if (fotos.length > FOTOS_IA_MAX) { const err = new Error(`Puedes enviar como máximo ${FOTOS_IA_MAX} fotos por análisis.`); err.statusCode = 400; throw err; }
  for (const f of fotos) {
    if (!f || !FOTOS_IA_TIPOS.has(String(f.tipo)) || typeof f.data !== "string" || !/^[A-Za-z0-9+/=]+$/.test(f.data) || f.data.length < 100) {
      const err = new Error("Alguna de las fotos no tiene un formato válido (se aceptan JPG, PNG o WEBP)."); err.statusCode = 400; throw err;
    }
    if (f.data.length > 7 * 1024 * 1024) { const err = new Error("Una de las fotos pesa demasiado; súbela más liviana."); err.statusCode = 400; throw err; }
  }
  const fs = (Array.isArray(factores) ? factores : []).filter((k) => TME_IA_FACTORES[k]);
  if (!fs.length) { const err = new Error("Marca primero en la identificación inicial qué factores de riesgo tiene la tarea."); err.statusCode = 400; throw err; }
  const [empresa] = await Promise.all([dbGetAll(companyId, "empresa")]);
  const rubro = (empresa[0] && empresa[0].rubro) || "no especificado";
  // Datos que el evaluador ya midió (solo valores simples, acotados).
  const datosTexto = fs.map((k) => {
    const d = datos && typeof datos[k] === "object" && datos[k] ? datos[k] : {};
    const pares = Object.entries(d).slice(0, 40).map(([c, v]) => `${recortarTextoIA(c, 40)}=${recortarTextoIA(v, 40)}`).join(", ");
    return `- ${TME_IA_FACTORES[k]}: ${pares || "sin datos aún"}`;
  }).join("\n");
  const yaMedidas = (Array.isArray(medidasActuales) ? medidasActuales : []).map((t) => recortarTextoIA(t, 200)).filter(Boolean).slice(0, 30).map((t) => `- ${t}`).join("\n");

  const prompt = `Eres un ergónomo y prevencionista de riesgos que apoya la identificación de factores de riesgo de trastornos musculoesqueléticos según el Protocolo de Vigilancia Ocupacional TME V3 del MINSAL (Res. Ex. 1697) y la Guía Técnica para la Evaluación y Control de Riesgos asociados al Manejo Manual de Carga (Chile).

Te adjunto ${fotos.length} foto(s) de una tarea, numeradas desde 1 en el orden recibido.
- Rubro de la empresa: ${recortarTextoIA(rubro, 120)}
- Puesto de trabajo: ${recortarTextoIA(puesto, 120) || "no indicado"}
- Tarea: ${recortarTextoIA(tarea, 150) || "no indicada"}${horasDia ? ` (duración: ${recortarTextoIA(horasDia, 10)} horas por jornada)` : ""}
- Descripción del evaluador: ${recortarTextoIA(descripcion, 800) || "sin descripción"}
- Factores de riesgo marcados por el evaluador en la identificación inicial: ${fs.map((k) => `${k} (${TME_IA_FACTORES[k]})`).join("; ")}
Datos que el evaluador ya registró:
${datosTexto}
Medidas de control que ya tiene la tarea (no las repitas):
${yaMedidas || "- ninguna"}

Qué debes entregar:
1. "observaciones": 2 a 4 frases sobre lo que se ve en las fotos que importa para estos factores, y qué no se puede evaluar con ellas (tiempos, frecuencia, peso real, fuerza). Máximo 80 palabras.
2. "factores": uno por cada factor marcado, con lo observado ("observacion", máximo 40 palabras, indicando la foto) y "posiblesCriticas": condiciones de la tabla de condición crítica que parecen estar presentes según las fotos (por ejemplo "flexión de tronco de 60° o más", "manos bajo 20 cm del suelo al inicio del levantamiento", "codo sobre el nivel del hombro"). Lista vacía si no ves ninguna.
3. "angulos": solo si el factor "postura" está marcado o la postura se ve claramente. Estima los ángulos de los segmentos visibles en la postura más exigente: ${Object.entries(TME_IA_SEGMENTOS).map(([k, v]) => `${k} = ${v}`).join("; ")}. Usa "confianza" baja si la foto no es de perfil, el segmento está tapado o la perspectiva distorsiona. No inventes segmentos que no se ven. "nota" breve (máximo 15 palabras) con qué se midió.
4. "medidas": 3 a 6 medidas de control concretas para ESTA tarea, para los factores con riesgo, siguiendo la jerarquía del DS 44 (A eliminación, B sustitución, C ingeniería, D administrativa, E EPP), priorizando A, B y C; nunca dejes el EPP como única medida. "texto" en una frase de máximo 25 palabras; "justificacion" en máximo 20 palabras, indicando qué se ve en la foto que la motiva.

Reglas:
- Basa todo en lo que realmente se ve. Si algo es un supuesto, dilo.
- No identifiques ni describas a las personas (rostros, rasgos, edad aparente, sexo); habla solo de la postura, la carga, el puesto y el entorno.
- Escribe en español de Chile, claro y técnico.`;

  const contenido = fotos.map((f) => ({ type: "image", source: { type: "base64", media_type: String(f.tipo), data: f.data } }));
  contenido.push({ type: "text", text: prompt });
  const cuerpo = {
    model: TME_IA_MODEL,
    max_tokens: 8000,
    // Fallback del lado del servidor: si el modelo rechaza la solicitud, la API la reintenta con otro modelo.
    fallbacks: "default",
    output_config: { effort: "medium", format: { type: "json_schema", schema: TME_IA_ESQUEMA } },
    messages: [{ role: "user", content: contenido }],
  };
  let data = null;
  for (let intento = 0; intento < 2; intento++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "server-side-fallback-2026-07-01",
      },
      body: JSON.stringify(cuerpo),
    });
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).error?.message || ""; } catch (e) {}
      const err = new Error(detail || `El servicio de IA respondió con un error (${res.status}).`);
      err.statusCode = 502;
      throw err;
    }
    data = await res.json();
    // Si la salida no calzó con el esquema, la respuesta se descarta y se reintenta una vez.
    if (data.stop_reason !== "schema_enforcement_failed") break;
  }
  if (data.stop_reason === "refusal") { const err = new Error("El servicio de IA no pudo analizar estas fotos. Intenta con otras fotos de la tarea."); err.statusCode = 502; throw err; }
  if (data.stop_reason === "schema_enforcement_failed") { const err = new Error("La IA no entregó una respuesta válida. Intenta de nuevo."); err.statusCode = 502; throw err; }
  if (data.stop_reason === "max_tokens") { const err = new Error("La respuesta de la IA se cortó. Intenta con menos fotos."); err.statusCode = 502; throw err; }
  const textos = (data.content || []).filter((b) => b.type === "text");
  let r;
  try { r = JSON.parse(textos.length ? textos[textos.length - 1].text : ""); }
  catch (e) { const err = new Error("La IA no entregó una respuesta válida. Intenta de nuevo."); err.statusCode = 502; throw err; }
  // Se acota todo lo que vuelve: solo factores marcados, ángulos plausibles y fotos existentes.
  const factorOk = (k) => fs.includes(k);
  return {
    observaciones: recortarTextoIA(r.observaciones, 800),
    factores: (r.factores || []).filter((x) => x && factorOk(x.factor)).map((x) => ({
      factor: x.factor, observacion: recortarTextoIA(x.observacion, 400),
      posiblesCriticas: (x.posiblesCriticas || []).map((t) => recortarTextoIA(t, 200)).filter(Boolean).slice(0, 8),
    })),
    angulos: (r.angulos || []).filter((x) => x && TME_IA_SEGMENTOS[x.segmento] && Number.isFinite(x.grados) && x.grados >= 0 && x.grados <= 180).map((x) => ({
      segmento: x.segmento, grados: Math.round(x.grados), foto: Number.isInteger(x.foto) && x.foto >= 1 && x.foto <= fotos.length ? x.foto : null,
      confianza: ["alta", "media", "baja"].includes(x.confianza) ? x.confianza : "baja", nota: recortarTextoIA(x.nota, 150),
    })),
    medidas: (r.medidas || []).filter((x) => x && factorOk(x.factor) && /^[A-E]$/.test(x.jerarquia) && recortarTextoIA(x.texto, 10)).slice(0, 8).map((x) => ({
      factor: x.factor, jerarquia: x.jerarquia, texto: recortarTextoIA(x.texto, 300), justificacion: recortarTextoIA(x.justificacion, 250),
    })),
    modelo: data.model || TME_IA_MODEL,
  };
}

// ---------- siembra de datos por defecto de una empresa nueva ----------
// Reproduce lo que antes había que hacer a mano (desplegar un servidor y una
// base de datos nuevos en Render): crea los perfiles de acceso estándar, el
// primer usuario administrador, el catálogo de protocolos de vigilancia de
// salud y el checklist de compromisos, todo ya asociado al company_id de la
// empresa recién creada.
//
// Sin adminNombre/adminEmail/adminClave (el flujo interno de Configuración,
// ahora exclusivo de superAdmin), sigue sembrando el usuario/clave fijos de
// siempre ("Administrador del sistema" / admin123) para no cambiar ese flujo.
// Con esos datos (el registro público nuevo), siembra al administrador que
// la empresa recién creada eligió, con SU correo y SU clave desde el
// principio -- nunca la clave fija, porque acá nadie sabe de antemano que
// tiene que cambiarla. Devuelve {usuarioId, nombreAdmin, claveAdmin} para
// que cada caller arme la respuesta/token que necesite.
async function sembrarEmpresaNueva(companyId, { rut, rubro, adminNombre, adminEmail, adminClave } = {}) {
  const perfilAdminId = crypto.randomUUID();
  const perfilPrevId = crypto.randomUUID();
  const perfilSupervisorId = crypto.randomUUID();
  const perfilTrabajadorId = crypto.randomUUID();
  const TODAS_LAS_VISTAS = ["dashboard", "diagnostico", "objetivos", "realizar-inspecciones", "inspecciones", "matriz", "vigilancia", "programa", "capacitacion", "accidentabilidad", "seguridad", "epp", "cumplimiento", "riohys", "documentos", "cphys", "emergencia", "compromisos", "config"];
  await dbUpsert(companyId, "accesoPerfiles", { id: perfilAdminId, nombre: "Administrador", esAdmin: true, vistas: TODAS_LAS_VISTAS.slice() });
  await dbUpsert(companyId, "accesoPerfiles", { id: perfilPrevId, nombre: "Prevencionista de Riesgos", esAdmin: false, vistas: TODAS_LAS_VISTAS.filter((v) => v !== "config") });
  await dbUpsert(companyId, "accesoPerfiles", { id: perfilSupervisorId, nombre: "Jefe de Obra / Supervisor", esAdmin: false, vistas: ["dashboard", "realizar-inspecciones", "inspecciones", "matriz", "programa", "capacitacion", "accidentabilidad", "emergencia", "compromisos"] });
  await dbUpsert(companyId, "accesoPerfiles", { id: perfilTrabajadorId, nombre: "Trabajador", esAdmin: false, descargaDashboard: false, vistas: ["dashboard", "realizar-inspecciones"] });
  const usuarioId = crypto.randomUUID();
  const nombreAdmin = (adminNombre && String(adminNombre).trim()) || "Administrador del sistema";
  const claveAdmin = adminClave || "admin123";
  const usuarioAdmin = { id: usuarioId, nombre: nombreAdmin, cargo: "Administrador", perfilId: perfilAdminId, claveHash: hashPassword(claveAdmin), activo: true };
  if (adminEmail) usuarioAdmin.email = String(adminEmail).trim().toLowerCase();
  await dbUpsert(companyId, "accesoUsuarios", usuarioAdmin);

  const PROTOCOLOS_DEFECTO = [
    { id: "prexor", nombre: "PREXOR", agente: "Ruido (exposición ocupacional)", periodicidadMeses: 12 },
    { id: "planesi", nombre: "PLANESI", agente: "Sílice", periodicidadMeses: 12 },
    { id: "tmert", nombre: "TMERT", agente: "Trastornos musculoesqueléticos por trabajo repetitivo", periodicidadMeses: 12 },
    { id: "psicosocial", nombre: "Riesgos psicosociales", agente: "Factores de riesgo psicosocial (CEAL-SM / SUSESO)", periodicidadMeses: 24 },
    { id: "uv", nombre: "Radiación UV", agente: "Radiación solar (trabajo en exteriores)", periodicidadMeses: 12 },
    { id: "hipobaria", nombre: "Hipobaria / hiperbaria", agente: "Altitud geográfica o condiciones hiperbáricas", periodicidadMeses: 12 },
  ];
  for (const p of PROTOCOLOS_DEFECTO) await dbUpsert(companyId, "protocolos", p);

  const ITEMS_DEFECTO = [
    "Estadística Mensual", "Reporte de Gestión",
    "Reunión del Comité Paritario de Higiene y Seguridad",
    "Reunión del Comité de Emergencias y Desastres",
  ];
  for (const nombre of ITEMS_DEFECTO) {
    await dbUpsert(companyId, "compromisosItems", { id: crypto.randomUUID(), nombre, metaMensual: 1, mesesRevision: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
  }

  const empresaRow = await dbGetEmpresa(companyId);
  await dbUpsert(companyId, "empresa", { id: "empresa-1", razonSocial: (empresaRow && empresaRow.nombre) || "", rut: rut || "Por definir", rubro: rubro || "" });
  return { usuarioId, nombreAdmin, claveAdmin };
}

// ---------- arranque: garantiza que exista al menos una empresa y un admin ----------
// Solo actúa como salvavidas ante una base de datos totalmente vacía (una
// instalación nueva desde cero); en la práctica, las empresas reales de
// esta instalación se crean una vez y luego se migran sus datos, así que
// esto casi nunca se ejecuta.
async function seedIfEmpty() {
  const empresas = await dbListEmpresas();
  if (empresas.length === 0) {
    const empresa = await dbCreateEmpresa("Empresa demo");
    await sembrarEmpresaNueva(empresa.id, {});
    console.log(`Sembrada empresa inicial "${empresa.nombre}" (id: ${empresa.id}) con usuario "Administrador del sistema" y clave inicial admin123 (cámbiala luego de tu primer ingreso).`);
  }
}

// ---------- servidor HTTP ----------
// ---------- Conector MCP para claude.ai (ver mcp/ y MCP.md) ----------
// Atiende solo /mcp, /oauth/* y /.well-known/*; no toca ninguna ruta /api.
// Se activa en main() únicamente si sus tablas (mcp/schema.sql) quedaron
// listas -- si no, la app funciona exactamente igual, sin conector.
const { crearConector } = require("./mcp");
let conectorMcp = null;

const server = http.createServer(async (req, res) => {
  setCors(req, res);
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }

  const url = new URL(req.url, "http://localhost");
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "matriz", ...]

  try {
    if (url.pathname === "/health") { sendJson(res, 200, { ok: true }); return; }

    if (conectorMcp && (await conectorMcp.manejar(req, res, url))) return;

    if (parts[0] !== "api") { sendJson(res, 404, { error: "No encontrado." }); return; }

    // --- Endpoints públicos (sin autenticación) ---
    // NOTA: ya NO existe un listado público de empresas ni de usuarios --
    // desde que Pehuén vende acceso directo a empresas sin relación entre
    // sí, ninguna solicitud sin sesión puede enterarse de qué otras
    // empresas o usuarios existen en la instalación. El login por correo
    // de abajo es la única consulta que cruza empresas, y solo compara
    // contraseñas (nunca devuelve nombres antes de validar la clave).

    // Login: acepta DOS formas.
    // 1) {email, clave} (nueva, recomendada): busca ese correo en TODA la
    //    instalación (dbFindUsuariosPorEmail) y valida la clave contra cada
    //    candidato encontrado -- si calza en más de una empresa (un mismo
    //    correo puede administrar varias, caso real), no emite token: pide
    //    elegir cuál con {requiereSeleccion:true, empresas:[...]} usando
    //    SOLO esas empresas ya autenticadas por clave, nunca el listado
    //    completo. El cliente reenvía {email, clave, empresaId} para
    //    terminar de iniciar sesión en esa empresa puntual.
    // 2) {empresaId, usuarioId, clave} (la de siempre, SIN cambios): se
    //    mantiene para que los clientes reales de hoy, que todavía no
    //    tienen correo cargado, sigan entrando exactamente igual.
    if (req.method === "POST" && parts[1] === "auth" && parts[2] === "login") {
      const body = (await readBody(req)) || {};
      const MSG_PENDIENTE = "Tu empresa todavía está pendiente de aprobación. Te avisaremos apenas esté activa.";
      if (body.email) {
        const email = String(body.email).trim().toLowerCase();
        const clave = body.clave || "";
        const candidatos = await dbFindUsuariosPorEmail(email);
        const conClaveOk = candidatos.filter((c) => c.data.activo !== false && verifyPassword(clave, c.data.claveHash));
        if (!conClaveOk.length) { sendJson(res, 401, { error: "Correo o clave incorrectos." }); return; }
        // Resolver la empresa de cada candidato válido y quedarse solo con
        // las activas -- las pendientes de aprobación se filtran acá mismo
        // (no tiene sentido ofrecerlas en el selector de "elige cuál").
        const conEmpresa = [];
        for (const c of conClaveOk) {
          const e = await dbGetEmpresa(c.companyId);
          if (e && e.activo !== false) conEmpresa.push({ ...c, empresa: e });
        }
        if (!conEmpresa.length) { sendJson(res, 401, { error: "Correo o clave incorrectos." }); return; }
        const aprobadas = conEmpresa.filter((c) => c.empresa.aprobada !== false);
        if (!aprobadas.length) {
          // Ya probó que la clave es correcta -- informar el motivo real
          // no es una filtración de datos ajenos.
          sendJson(res, 403, { error: MSG_PENDIENTE, pendiente: true });
          return;
        }
        let elegido = aprobadas[0];
        if (aprobadas.length > 1) {
          elegido = body.empresaId ? aprobadas.find((v) => v.companyId === body.empresaId) : null;
          if (!elegido) {
            sendJson(res, 200, { requiereSeleccion: true, empresas: aprobadas.map((v) => ({ id: v.empresa.id, nombre: v.empresa.nombre })) });
            return;
          }
        }
        const token = signToken({ sub: elegido.data.id, companyId: elegido.companyId });
        await registrarIngreso(elegido.companyId, elegido.data.id, 0);
        sendJson(res, 200, { token, usuario: sanitizeUsuario(elegido.data), empresa: { id: elegido.empresa.id, nombre: elegido.empresa.nombre }, superAdmin: await esSuperAdmin(email) });
        return;
      }
      const companyId = body.empresaId || "";
      const empresa = companyId ? await dbGetEmpresa(companyId) : null;
      if (!empresa || empresa.activo === false) { sendJson(res, 401, { error: "Empresa no encontrada." }); return; }
      const usuario = await dbGetOne(companyId, "accesoUsuarios", body.usuarioId);
      if (!usuario || usuario.activo === false || !verifyPassword(body.clave || "", usuario.claveHash)) {
        sendJson(res, 401, { error: "Usuario o clave incorrectos." });
        return;
      }
      if (empresa.aprobada === false) { sendJson(res, 403, { error: MSG_PENDIENTE, pendiente: true }); return; }
      const token = signToken({ sub: usuario.id, companyId });
      await registrarIngreso(companyId, usuario.id, 0);
      sendJson(res, 200, { token, usuario: sanitizeUsuario(usuario), empresa: { id: empresa.id, nombre: empresa.nombre }, superAdmin: await esSuperAdmin(usuario.email) });
      return;
    }

    // Alta pública de empresa (autoservicio, sin sesión previa): crea la
    // empresa y su primer usuario administrador con el correo/clave que
    // ESA persona eligió (nunca la clave fija admin123 -- acá nadie sabe de
    // antemano que tiene que cambiarla), pero NACE PENDIENTE DE APROBACIÓN
    // (aprobada=false) -- no emite token ni deja entrar todavía, para que
    // el dueño de la plataforma decida quién puede empezar a usarla de
    // verdad. Un superAdmin la aprueba con POST /api/empresas/:id/aprobar.
    // Rate-limit simple por IP para frenar abuso trivial.
    if (req.method === "POST" && parts[1] === "public" && parts[2] === "empresas" && parts[3] === "registro") {
      const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || (req.socket && req.socket.remoteAddress) || "desconocida";
      if (!permitirRegistroPublico(ip)) {
        sendJson(res, 429, { error: "Demasiados intentos de registro desde esta conexión. Intenta de nuevo más tarde." });
        return;
      }
      const body = (await readBody(req)) || {};
      const nombreEmpresa = String(body.nombre || "").trim();
      const adminNombre = String(body.adminNombre || "").trim();
      const adminEmail = String(body.adminEmail || "").trim().toLowerCase();
      const adminClave = String(body.adminClave || "");
      if (!nombreEmpresa) { sendJson(res, 400, { error: "Indica el nombre de tu empresa." }); return; }
      if (!adminNombre) { sendJson(res, 400, { error: "Indica tu nombre." }); return; }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) { sendJson(res, 400, { error: "Indica un correo válido." }); return; }
      if (adminClave.length < 8) { sendJson(res, 400, { error: "La clave debe tener al menos 8 caracteres." }); return; }
      // A propósito NO se rechaza un correo ya usado en otra empresa: un
      // mismo correo puede administrar varias empresas (ver login por
      // correo más arriba) -- cada empresa guarda su propio usuario/clave
      // para ese correo, de forma independiente.
      const nueva = await dbCreateEmpresa(nombreEmpresa, false);
      await sembrarEmpresaNueva(nueva.id, { rut: body.rut, rubro: body.rubro, adminNombre, adminEmail, adminClave });
      sendJson(res, 200, { pendiente: true, empresa: { id: nueva.id, nombre: nueva.nombre } });
      return;
    }

    // --- A partir de aquí, todo requiere sesión válida; companyId sale
    //     siempre del token firmado, nunca de lo que mande el navegador. ---
    const payload = verifyToken(getBearerToken(req));
    if (!payload) { sendJson(res, 401, { error: "Sesión inválida o expirada. Vuelve a iniciar sesión." }); return; }
    const companyId = payload.companyId;

    // Estado de la sesión actual: a qué usuario/empresa pertenece este
    // token (así el frontend no necesita cachear nada en localStorage más
    // que el token mismo -- la fuente de verdad es siempre el servidor) y
    // si es superAdmin frente a la plataforma. superAdmin se recalcula en
    // cada llamada contra platform_admins, nunca se mete en el token -- así
    // revocarlo es inmediato, sin esperar 14 días a que expire un token ya
    // emitido.
    if (req.method === "GET" && parts[1] === "me") {
      await registrarIngreso(companyId, payload.sub, 30);
      const empresaActual = await dbGetEmpresa(companyId);
      const email = await getCallerEmail(companyId, payload);
      sendJson(res, 200, {
        usuarioId: payload.sub,
        empresa: empresaActual ? { id: empresaActual.id, nombre: empresaActual.nombre } : null,
        superAdmin: await esSuperAdmin(email),
      });
      return;
    }

    // Registro de ingresos (solo lectura): exclusivo de superAdmin. Antes del listado de empresas, por el mismo motivo.
    if (req.method === "GET" && parts[1] === "empresas" && parts[2] === "ingresos") {
      const email = await getCallerEmail(companyId, payload);
      if (!(await esSuperAdmin(email))) {
        sendJson(res, 403, { error: "Solo el administrador de la plataforma puede ver los ingresos." });
        return;
      }
      try {
        sendJson(res, 200, await dbIngresos());
      } catch (err) {
        sendJson(res, 500, { error: "No se pudo leer el registro de ingresos." });
      }
      return;
    }

    // Uso de almacenamiento por empresa (solo lectura): exclusivo de superAdmin. Va ANTES del listado de
    // empresas de abajo, que atiende cualquier GET /api/empresas/... sin mirar parts[2].
    if (req.method === "GET" && parts[1] === "empresas" && parts[2] === "uso") {
      const email = await getCallerEmail(companyId, payload);
      if (!(await esSuperAdmin(email))) {
        sendJson(res, 403, { error: "Solo el administrador de la plataforma puede ver el uso de almacenamiento." });
        return;
      }
      try {
        sendJson(res, 200, await dbUsoPorEmpresa());
      } catch (err) {
        sendJson(res, 500, { error: "No se pudo calcular el uso de almacenamiento." });
      }
      return;
    }

    // Listado completo de empresas: reemplaza al antiguo GET /api/public/empresas
    // (ahora cerrado) para la tabla de Configuración -- exclusivo de
    // superAdmin, igual criterio que crear/eliminar cualquier empresa.
    if (req.method === "GET" && parts[1] === "empresas") {
      const email = await getCallerEmail(companyId, payload);
      if (!(await esSuperAdmin(email))) {
        sendJson(res, 403, { error: "Solo el administrador de la plataforma puede ver el listado completo de empresas." });
        return;
      }
      const lista = await dbListEmpresas();
      let contactos = new Map();
      try { contactos = await dbContactosPorEmpresa(); } catch (err) { /* el listado sigue funcionando sin la columna Contacto */ }
      sendJson(res, 200, lista.map((e) => ({ ...e, contactos: contactos.get(e.id) || [] })));
      return;
    }

    // Aprobar una empresa registrada desde afuera (POST /api/public/empresas/registro
    // la crea pendiente -- ver ahí): exclusivo de superAdmin. Se chequea
    // ANTES que "crear empresa" de abajo porque ese otro bloque solo mira
    // parts[1]==="empresas" sin más, y matchearía esta ruta también.
    if (req.method === "POST" && parts[1] === "empresas" && parts[2] && parts[3] === "aprobar") {
      const email = await getCallerEmail(companyId, payload);
      if (!(await esSuperAdmin(email))) {
        sendJson(res, 403, { error: "Solo el administrador de la plataforma puede aprobar una empresa." });
        return;
      }
      const objetivo = await dbGetEmpresa(parts[2]);
      if (!objetivo) { sendJson(res, 404, { error: "Esa empresa no existe." }); return; }
      await pool.query("UPDATE empresas SET aprobada = true WHERE id = $1", [parts[2]]);
      sendJson(res, 200, { ok: true, empresa: { id: objetivo.id, nombre: objetivo.nombre } });
      return;
    }

    // Crear una empresa nueva DESDE ADENTRO de la app (Configuración): a
    // diferencia del registro público (que es la puerta de entrada para
    // clientes nuevos), esto es un privilegio de alcance de toda la
    // plataforma -- crear una empresa no es "gestionar la mía propia" --
    // así que ahora es exclusivo de superAdmin, no de cualquier esAdmin.
    if (req.method === "POST" && parts[1] === "empresas") {
      const email = await getCallerEmail(companyId, payload);
      if (!(await esSuperAdmin(email))) {
        sendJson(res, 403, { error: "Solo el administrador de la plataforma puede crear una empresa nueva desde aquí." });
        return;
      }
      const body = (await readBody(req)) || {};
      if (!body.nombre || !String(body.nombre).trim()) { sendJson(res, 400, { error: "Debes indicar el nombre de la nueva empresa." }); return; }
      const nueva = await dbCreateEmpresa(String(body.nombre).trim());
      // El superAdmin que crea la empresa queda como su administrador inicial
      // (mismo correo con el que ya inició sesión) -- así la empresa nueva
      // aparece sola en su listado de empresas la próxima vez que entre con
      // su correo, sin depender de la clave inicial genérica.
      const { nombreAdmin, claveAdmin } = await sembrarEmpresaNueva(nueva.id, { rut: body.rut, rubro: body.rubro, adminEmail: email });
      sendJson(res, 200, { empresa: nueva, usuarioInicial: nombreAdmin, claveInicial: claveAdmin });
      return;
    }

    // Eliminar una empresa por completo. Es IRREVERSIBLE -- borra en
    // cascada absolutamente todos los datos de esa empresa. Exclusivo de
    // superAdmin: un administrador normal de empresa ya no puede eliminar
    // ni siquiera su propia empresa (antes podía, vía "Eliminar mi
    // empresa" en Configuración -- se retiró para que dar de baja una
    // empresa sea siempre una decisión del dueño de la plataforma).
    if (req.method === "DELETE" && parts[1] === "empresas" && parts[2]) {
      const targetId = parts[2];
      const email = await getCallerEmail(companyId, payload);
      if (!(await esSuperAdmin(email))) {
        sendJson(res, 403, { error: "Solo el administrador de la plataforma puede eliminar una empresa." });
        return;
      }
      const objetivo = await dbGetEmpresa(targetId);
      if (!objetivo) { sendJson(res, 404, { error: "Esa empresa no existe (puede que ya se haya eliminado)." }); return; }
      await dbDeleteEmpresa(targetId);
      sendJson(res, 200, { ok: true, eliminada: { id: objetivo.id, nombre: objetivo.nombre } });
      return;
    }

    // Exportar (respaldo) todos los stores de la empresa activa como un solo
    // JSON, y luego importarlo dentro de otra empresa/instalación -- es el
    // mecanismo pensado para trasladar los datos reales de una empresa que
    // hoy vive en un servidor/BD separado hacia esta instalación única.
    if (req.method === "GET" && parts[1] === "admin" && parts[2] === "export") {
      const out = {};
      for (const store of STORES) out[store] = await dbGetAll(companyId, store);
      sendJson(res, 200, { companyId, exportadoEl: new Date().toISOString(), stores: out });
      return;
    }
    if (req.method === "POST" && parts[1] === "admin" && parts[2] === "import") {
      const perfiles = await dbGetAll(companyId, "accesoPerfiles");
      const usuarioActual = await dbGetOne(companyId, "accesoUsuarios", payload.sub);
      const perfilActual = usuarioActual && perfiles.find((p) => p.id === usuarioActual.perfilId);
      if (!perfilActual || perfilActual.esAdmin !== true) {
        sendJson(res, 403, { error: "Solo un administrador puede importar un respaldo." });
        return;
      }
      const body = (await readBody(req)) || {};
      const stores = body.stores || {};
      let importados = 0;
      let claveTemporalAsignada = 0;
      // Por seguridad, un respaldo exportado desde la app NUNCA incluye la
      // clave real de los usuarios (ni siquiera su hash: el servidor la
      // quita antes de mandar accesoUsuarios al navegador). Sin este caso
      // especial, un usuario importado así quedaría con una cuenta rota
      // (sin claveHash, imposible de validar) sin ningún aviso. En vez de
      // eso, se le asigna una clave temporal conocida para que el
      // administrador se la entregue y el usuario la cambie en Configuración.
      const CLAVE_TEMPORAL_IMPORTACION = "cambiar123";
      for (const store of Object.keys(stores)) {
        if (!STORES_SET.has(store)) continue;
        const registros = Array.isArray(stores[store]) ? stores[store] : [];
        for (const rec of registros) {
          if (!rec || !rec.id) continue;
          let toStore = rec;
          if (store === "accesoUsuarios") {
            toStore = Object.assign({}, rec);
            delete toStore.clave;
            if (!toStore.claveHash || !String(toStore.claveHash).startsWith("scrypt:")) {
              toStore.claveHash = hashPassword(CLAVE_TEMPORAL_IMPORTACION);
              claveTemporalAsignada++;
            }
          }
          await dbUpsert(companyId, store, toStore);
          importados++;
        }
      }
      sendJson(res, 200, { importados, claveTemporalAsignada, claveTemporalUsada: claveTemporalAsignada > 0 ? CLAVE_TEMPORAL_IMPORTACION : undefined });
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "redactar-documento") {
      const body = (await readBody(req)) || {};
      if (!body.tipo || !body.nombre) { sendJson(res, 400, { error: "Debes indicar el tipo y el nombre del documento." }); return; }
      try {
        const contenido = await redactarDocumentoConIA(companyId, body);
        sendJson(res, 200, { contenido });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "redactar-irl") {
      const body = (await readBody(req)) || {};
      if (!body.cargo) { sendJson(res, 400, { error: "Debes indicar el cargo." }); return; }
      try {
        const contenido = await redactarIrlConIA(companyId, body);
        sendJson(res, 200, { contenido });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "sugerir-matriz") {
      const body = (await readBody(req)) || {};
      try {
        const sugerencias = await sugerirMatrizConIA(companyId, body);
        sendJson(res, 200, { sugerencias });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "tme-analizar") {
      const body = (await readBody(req)) || {};
      try {
        const resultado = await analizarTareaTmeConIA(companyId, body);
        sendJson(res, 200, resultado);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "evaluar-fotos") {
      const body = (await readBody(req)) || {};
      try {
        const resultado = await evaluarFotosConIA(companyId, body);
        sendJson(res, 200, resultado);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "revisar-controles") {
      const body = (await readBody(req)) || {};
      if (!body.matrizId) { sendJson(res, 400, { error: "Debes indicar la línea de la matriz a revisar." }); return; }
      try {
        const revision = await revisarControlesConIA(companyId, body);
        sendJson(res, 200, revision);
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "sugerir-formato-inspeccion") {
      const body = (await readBody(req)) || {};
      try {
        const sugerencias = await sugerirFormatoInspeccionConIA(companyId, body);
        sendJson(res, 200, { sugerencias });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    if (req.method === "POST" && parts[1] === "ia" && parts[2] === "redactar-hallazgo") {
      const body = (await readBody(req)) || {};
      try {
        const descripcion = await redactarHallazgoConIA(companyId, body);
        sendJson(res, 200, { descripcion });
      } catch (err) {
        sendJson(res, err.statusCode || 500, { error: err.message });
      }
      return;
    }

    // Catálogo de Proceso/Actividad/Categoría/Peligro compartido por Rubro
    // (tabla catalogos_rubro, deliberadamente NO aislada por company_id --
    // ver el comentario en schema.sql). El rubro nunca viaja desde el
    // cliente: siempre se lee del store "empresa" de la empresa del token.
    if (req.method === "GET" && parts[1] === "catalogo-rubro") {
      const empresaRows = await dbGetAll(companyId, "empresa");
      const rubroNorm = normRubro(empresaRows[0] && empresaRows[0].rubro);
      const { rows } = await pool.query("SELECT tipo, valor FROM catalogos_rubro WHERE rubro_norm = $1 ORDER BY tipo, valor", [rubroNorm]);
      const porTipo = {};
      for (const r of rows) { (porTipo[r.tipo] = porTipo[r.tipo] || []).push(r.valor); }
      sendJson(res, 200, Object.entries(porTipo).map(([tipo, valores]) => ({ tipo, valores })));
      return;
    }
    if (req.method === "POST" && parts[1] === "catalogo-rubro") {
      const body = (await readBody(req)) || {};
      const tipo = String(body.tipo || "").trim();
      const valor = String(body.valor || "").trim();
      // Importación masiva: "valores" es un arreglo de opciones (hasta 3.000, de 200 caracteres como máximo cada una).
      const valores = Array.isArray(body.valores) ? Array.from(new Set(body.valores.map((v) => String(v == null ? "" : v).trim().slice(0, 200)).filter(Boolean))).slice(0, 3000) : null;
      if (!tipo || (!valor && !(valores && valores.length))) { sendJson(res, 400, { error: "Debes indicar tipo y valor." }); return; }
      const empresaRows = await dbGetAll(companyId, "empresa");
      const rubroNorm = normRubro(empresaRows[0] && empresaRows[0].rubro);
      if (valores && valores.length) {
        await pool.query("INSERT INTO catalogos_rubro (rubro_norm, tipo, valor) SELECT $1::text, $2::text, v FROM unnest($3::text[]) AS v ON CONFLICT DO NOTHING", [rubroNorm, tipo, valores]);
      } else {
        await pool.query("INSERT INTO catalogos_rubro (rubro_norm, tipo, valor) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [rubroNorm, tipo, valor]);
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    const store = parts[1];
    if (!STORES_SET.has(store)) { sendJson(res, 404, { error: `Store desconocido: ${store}` }); return; }

    if (req.method === "GET" && parts.length === 2) {
      const rows = await dbGetAll(companyId, store);
      sendJson(res, 200, rows);
      return;
    }

    if (req.method === "POST" && parts.length === 2) {
      const body = await readBody(req);
      if (!body || typeof body !== "object" || !body.id) { sendJson(res, 400, { error: "El registro debe incluir un id." }); return; }
      let toStore = body;
      if (store === "accesoUsuarios") {
        const existing = await dbGetOne(companyId, store, body.id);
        toStore = Object.assign({}, body);
        delete toStore.clave;
        delete toStore.superAdmin; // nunca escribible desde este endpoint genérico, bajo ninguna circunstancia
        if (toStore.email) {
          toStore.email = String(toStore.email).trim().toLowerCase();
          const otros = await dbGetAll(companyId, store);
          if (otros.some((u) => u.id !== body.id && u.email === toStore.email)) {
            sendJson(res, 400, { error: "Ya hay otro usuario de esta empresa con ese correo." });
            return;
          }
        }
        if (body.clave) {
          toStore.claveHash = hashPassword(body.clave);
        } else if (existing && existing.claveHash) {
          toStore.claveHash = existing.claveHash;
        } else {
          sendJson(res, 400, { error: "Debes indicar una clave para un usuario nuevo." });
          return;
        }
      }
      await dbUpsert(companyId, store, toStore);
      sendJson(res, 200, store === "accesoUsuarios" ? sanitizeUsuario(toStore) : toStore);
      return;
    }

    if (req.method === "DELETE" && parts.length === 3) {
      const idBorrar = decodeURIComponent(parts[2]);
      if (store === "accesoUsuarios") {
        // Un administrador normal de la empresa no puede eliminar al usuario
        // del superAdmin de la plataforma (identificado por su correo en
        // platform_admins), aunque tenga el perfil de Administrador -- solo
        // el propio superAdmin puede hacerlo.
        const objetivo = await dbGetOne(companyId, store, idBorrar);
        if (objetivo && objetivo.email && (await esSuperAdmin(objetivo.email))) {
          const callerEmail = await getCallerEmail(companyId, payload);
          if (!(await esSuperAdmin(callerEmail))) {
            sendJson(res, 403, { error: "No puedes eliminar al administrador de la plataforma." });
            return;
          }
        }
      }
      await dbDeleteOne(companyId, store, idBorrar);
      res.writeHead(204); res.end();
      return;
    }

    if (req.method === "DELETE" && parts.length === 2) {
      await dbClearStore(companyId, store);
      res.writeHead(204); res.end();
      return;
    }

    sendJson(res, 404, { error: "Ruta no encontrada." });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: "Error interno del servidor.", detail: String((err && err.message) || err) });
  }
});

async function main() {
  await pool.query(require("fs").readFileSync(require("path").join(__dirname, "schema.sql"), "utf8"));
  // Tabla del registro de ingresos (solo la escribe/lee este servidor). Va aparte y protegida: si algo fallara aquí, la
  // API igual arranca y solo se pierde el registro de ingresos. No guarda IP ni claves; se limpia a los 13 meses.
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS login_log (
      id BIGSERIAL PRIMARY KEY,
      company_id TEXT NOT NULL REFERENCES empresas(id) ON DELETE CASCADE,
      usuario_id TEXT NOT NULL,
      nombre TEXT,
      email TEXT,
      momento TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await pool.query("CREATE INDEX IF NOT EXISTS login_log_momento_idx ON login_log (momento DESC)");
    await pool.query("CREATE INDEX IF NOT EXISTS login_log_usuario_idx ON login_log (company_id, usuario_id, momento DESC)");
  } catch (err) {
    console.error("No se pudo preparar la tabla login_log (el registro de ingresos queda desactivado):", err.message);
  }
  // Conector MCP: tablas propias en mcp/schema.sql, protegidas igual que login_log.
  try {
    await pool.query(require("fs").readFileSync(require("path").join(__dirname, "mcp", "schema.sql"), "utf8"));
    if (!JWT_SECRET) throw new Error("falta JWT_SECRET");
    conectorMcp = crearConector({ pool, dbFindUsuariosPorEmail, dbGetEmpresa, verifyPassword, secreto: JWT_SECRET });
    console.log(`Conector MCP activo en /mcp (${conectorMcp.herramientas.length} herramientas).`);
  } catch (err) {
    console.error("No se pudo activar el conector MCP (la app sigue funcionando sin él):", err.message);
  }
  await seedIfEmpty();
  // Solo en STAGING: siembra datos de prueba inventados (ver scripts/datos-prueba.js,
  // que además se niega a correr si la base ya tiene datos reales).
  if (process.env.SEMBRAR_DATOS_PRUEBA === "true") {
    try { await require("./scripts/datos-prueba").sembrarSiCorresponde(pool, { hashPassword }); }
    catch (err) { console.error("No se sembraron datos de prueba:", err.message); }
  }
  server.listen(PORT, () => console.log(`API de Prevención de Riesgos (multi-empresa) escuchando en el puerto ${PORT}`));
}
main().catch((err) => { console.error("No se pudo iniciar el servidor:", err); process.exit(1); });
