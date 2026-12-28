"use strict";
// Vigilancia de salud: integrantes del Comité de Aplicación (CDA) por protocolo.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const A = require("./ayudantes");
const { construirEmpresas, insertar, hoyChile } = require("../scripts/datos-prueba");
const V = require("../mcp/dominio/vigilancia");

const hash = (c) => { const s = crypto.randomBytes(16).toString("hex"); return `scrypt:${s}:${crypto.scryptSync(c, s, 64).toString("hex")}`; };
let pool, srv, base;
const tok = {};
const H = (rol, n, a) => A.herramienta(base, tok[rol], n, a);
async function registro(id) { const { rows } = await pool.query("SELECT data FROM records WHERE company_id='prueba-andes' AND store='vsCdaIntegrantes' AND id=$1", [id]); return rows[0] ? rows[0].data : null; }
async function cuantos() { return (await pool.query("SELECT count(*)::int n FROM records WHERE company_id='prueba-andes' AND store='vsCdaIntegrantes'")).rows[0].n; }

test.before(async () => {
  pool = await A.prepararBase();
  srv = await A.arrancarServidor(); base = srv.base;
  await insertar(pool, construirEmpresas(hoyChile(), hash(A.CLAVE)));
  for (const r of ["admin", "prevencionista", "capacitacion"]) tok[r] = (await A.conectar(base, A.correo(r))).token;
  tok.lectura = (await A.conectar(base, A.correo("prevencionista"), { escritura: false })).token;
  tok.sur = (await A.conectar(base, A.correo("admin", "sur"))).token;
});
test.after(async () => { await srv.detener(); await pool.end(); });

test("dominio: vigencia por fecha de término, protocolo por id o nombre y orden por función", () => {
  const hoy = "2026-12-01";
  assert.equal(V.integranteVigente({ hasta: null }, hoy), true);
  assert.equal(V.integranteVigente({ hasta: "2026-12-01" }, hoy), true, "el último día todavía es integrante");
  assert.equal(V.integranteVigente({ hasta: "2026-11-30" }, hoy), false);
  const protos = [{ id: "prexor", nombre: "PREXOR" }, { id: "psicosocial", nombre: "Riesgos psicosociales" }];
  assert.equal(V.buscarProtocolo(protos, "PREXOR (ruido)").id, "prexor");
  assert.equal(V.buscarProtocolo(protos, "riesgos PSICOSOCIALES").id, "psicosocial");
  assert.equal(V.buscarProtocolo(protos, "planesi"), null);
  const l = [{ protocoloId: "p", nombre: "B", funcion: "integrante" }, { protocoloId: "p", nombre: "A", funcion: "secretario" }, { protocoloId: "p", nombre: "C", funcion: "presidente" }, { protocoloId: "p", nombre: "D", hasta: "2020-01-01" }];
  assert.deepEqual(V.integrantesVigentes(l, "p", hoy).map((x) => x.nombre), ["C", "A", "B"]);
  assert.equal(V.clavePersona({ nombre: " Juan  PÉREZ " }), V.clavePersona({ nombre: "juan perez" }));
});

test("permisos: requiere la vista Vigilancia de salud", async () => {
  const lista = async (rol) => new Set((await A.rpc(base, tok[rol], "tools/list", {})).body.result.tools.map((t) => t.name));
  const prev = await lista("prevencionista");
  for (const n of ["vigilancia_protocolos_listar", "cda_integrantes_listar", "cda_integrantes_registrar", "cda_integrante_actualizar"]) assert.ok(prev.has(n), n);
  assert.ok(!(await lista("capacitacion")).has("cda_integrantes_listar"));
  const lect = await lista("lectura");
  assert.ok(lect.has("cda_integrantes_listar") && !lect.has("cda_integrantes_registrar"));
  assert.match((await H("capacitacion", "cda_integrantes_listar", {})).texto, /no tiene acceso/);
  const con = (await H("prevencionista", "conexion_actual", {})).datos;
  assert.ok(con.modulos.find((m) => /integrantes del CDA/.test(m.modulo)).acceso);
});

test("listar: protocolos con cantidad de integrantes, vigentes por defecto e historial a pedido", async () => {
  const protos = (await H("prevencionista", "vigilancia_protocolos_listar", {})).datos;
  assert.deepEqual(protos.map((p) => [p.id, p.nombre, p.integrantesCdaVigentes]), [["prexor", "PREXOR (ruido)", 1], ["tmert", "TMERT", 0], ["psicosocial", "Riesgos psicosociales", 3]]);
  let r = (await H("prevencionista", "cda_integrantes_listar", { protocolo: "psicosocial" })).datos;
  assert.equal(r.total, 3);
  assert.deepEqual(r.integrantes.map((x) => x.nombre).sort(), ["Ana Ejemplo Uno", "Elena Ejemplo Cinco", "Experta Mutualidad Ficticia"]);
  const ext = r.integrantes.find((x) => x.externo);
  assert.equal(ext.representa, "Mutualidad / OAL");
  assert.equal(r.integrantes.find((x) => x.nombre === "Ana Ejemplo Uno").cargo, "Maestro", "toma el cargo de la nómina");
  assert.ok(r.integrantes.every((x) => x._version));
  r = (await H("prevencionista", "cda_integrantes_listar", { protocolo: "Riesgos psicosociales", incluir_anteriores: true })).datos;
  assert.equal(r.total, 4);
  assert.equal(r.integrantes[3].nombre, "Bruno Ejemplo Dos");
  assert.equal(r.integrantes[3].estado, "Anterior");
  assert.match((await H("prevencionista", "cda_integrantes_listar", { protocolo: "planesi" })).texto, /No existe el protocolo/);
});

test("registrar: varios protocolos a la vez, todo o nada, sin duplicar a quien ya es integrante vigente", async () => {
  const antes = await cuantos();
  let r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [
    { trabajador_id: "trab-6-andes", protocolos: ["prexor", "TMERT"], representa: "trabajadores", desde: "2026-03-10" },
    { trabajador_id: "trab-5-andes", protocolos: ["prexor"], representa: "empleador" }, // ya integra PREXOR
  ] });
  assert.equal(r.error, true);
  assert.match(r.texto, /Elena Ejemplo Cinco ya integra el CDA de PREXOR \(ruido\) \(id cdaint-5-andes\)/);
  assert.equal(await cuantos(), antes, "todo o nada");
  r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [{ protocolos: ["prexor"], representa: "oal" }] });
  assert.match(r.texto, /indica trabajador_id o el nombre/);
  r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [{ trabajador_id: "no-existe", protocolos: ["prexor"], representa: "oal" }] });
  assert.match(r.texto, /no existe el trabajador/);
  r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [{ nombre: "X", protocolos: ["prexor"], representa: "jefatura" }] });
  assert.match(r.texto, /valor no permitido/);
  r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [{ nombre: "X", protocolos: ["inexistente"], representa: "otro" }] });
  assert.match(r.texto, /No existe el protocolo/);
  assert.equal(await cuantos(), antes);

  r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [
    { trabajador_id: "trab-6-andes", protocolos: ["prexor", "TMERT"], representa: "trabajadores", desde: "2026-03-10", observacion: "Designado en asamblea" },
    { nombre: "  Experto   Externo Ficticio ", cargo: "Mutualidad Ficticia", protocolos: ["tmert"], representa: "oal", funcion: "secretario" },
  ] });
  assert.equal(r.error, false, r.texto);
  assert.equal(r.datos.integrantes.length, 3, "una persona en dos protocolos = dos registros");
  const ext = await registro(r.datos.integrantes[2].id);
  assert.equal(ext.nombre, "Experto Externo Ficticio");
  assert.equal(ext.trabajadorId, null);
  assert.equal(ext.funcion, "secretario");
  const f = await registro(r.datos.integrantes[0].id);
  assert.deepEqual([f.protocoloId, f.trabajadorId, f.nombre, f.representa, f.funcion, f.desde, f.hasta], ["prexor", "trab-6-andes", "Felipe Ejemplo Seis", "trabajadores", "integrante", "2026-03-10", null]);
  // el mismo externo con otro espaciado o mayúsculas es la misma persona
  r = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [{ nombre: "experto externo FICTICIO", protocolos: ["tmert"], representa: "oal" }] });
  assert.match(r.texto, /ya integra el CDA de TMERT/);
  const aud = (await pool.query("SELECT count(*)::int n FROM auditoria_escrituras WHERE herramienta='cda_integrantes_registrar' AND store='vsCdaIntegrantes'")).rows[0].n;
  assert.equal(aud, 3);
});

test("actualizar: dar de baja deja historial, exige versión y valida fechas", async () => {
  const lista = (await H("prevencionista", "cda_integrantes_listar", { protocolo: "psicosocial" })).datos.integrantes;
  const ana = lista.find((x) => x.nombre === "Ana Ejemplo Uno");
  let r = await H("prevencionista", "cda_integrante_actualizar", { id: ana.id, version_esperada: "2000-01-01T00:00:00.000Z", hasta: "2026-11-01" });
  assert.match(r.texto, /modificado por otra persona/);
  r = await H("prevencionista", "cda_integrante_actualizar", { id: ana.id, version_esperada: ana._version, hasta: "2000-01-01" });
  assert.match(r.texto, /no puede ser anterior a la fecha de inicio/);
  r = await H("prevencionista", "cda_integrante_actualizar", { id: ana.id, version_esperada: ana._version, hasta: "2026-11-01", funcion: "secretario" });
  assert.equal(r.error, false, r.texto);
  assert.match(r.datos.mensaje, /dado de baja/);
  const g = await registro(ana.id);
  assert.equal(g.hasta, "2026-11-01");
  assert.equal(g.funcion, "secretario");
  assert.equal((await H("prevencionista", "cda_integrantes_listar", { protocolo: "psicosocial" })).datos.total, 2);
  // reactivar con hasta=null
  r = await H("prevencionista", "cda_integrante_actualizar", { id: ana.id, version_esperada: r.datos._version, hasta: null });
  assert.equal(r.error, false, r.texto);
  assert.equal((await registro(ana.id)).hasta, null);
  // reactivar a Bruno no choca con nadie; reactivar un duplicado sí
  const dupl = await H("prevencionista", "cda_integrantes_registrar", { integrantes: [{ trabajador_id: "trab-2-andes", protocolos: ["psicosocial"], representa: "trabajadores" }] });
  assert.equal(dupl.error, false, "Bruno ya no era vigente: se puede volver a agregar");
  const bruno = (await H("prevencionista", "cda_integrantes_listar", { protocolo: "psicosocial", incluir_anteriores: true })).datos.integrantes.find((x) => x.id === "cdaint-4-andes");
  r = await H("prevencionista", "cda_integrante_actualizar", { id: bruno.id, version_esperada: bruno._version, hasta: null });
  assert.match(r.texto, /ya tiene otro registro vigente/);
});

test("aislamiento, alcance de lectura y compatibilidad con la API de la app", async () => {
  assert.equal((await H("sur", "cda_integrantes_listar", {})).datos.total, 4, "la otra empresa solo ve los suyos");
  assert.match((await H("lectura", "cda_integrantes_registrar", { integrantes: [{ nombre: "X", protocolos: ["prexor"], representa: "otro" }] })).texto, /solo para lectura/);
  const login = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: A.correo("admin"), clave: A.CLAVE }) });
  const { token } = await login.json();
  const r = await fetch(base + "/api/vsCdaIntegrantes", { headers: { authorization: "Bearer " + token } });
  assert.equal(r.status, 200);
  const regs = await r.json();
  assert.ok(regs.some((x) => x.nombre === "Experto Externo Ficticio"));
  assert.ok(regs.every((x) => x._version === undefined));
});
