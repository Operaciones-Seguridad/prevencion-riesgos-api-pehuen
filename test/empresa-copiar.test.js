"use strict";
// empresa_copiar_desde: copia de datos entre dos empresas del mismo
// Administrador (preparar un traspaso), con datos inventados.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const A = require("./ayudantes");

const hash = (c) => { const s = crypto.randomBytes(16).toString("hex"); return `scrypt:${s}:${crypto.scryptSync(c, s, 64).toString("hex")}`; };
const MAIL = "dueno@copia.pehuen-prueba.example";
const OTRO = "otro@copia.pehuen-prueba.example";
const ORI = "origen-ficticio", DES = "destino-ficticio";
const PDF = "data:application/pdf;base64," + Buffer.from("x".repeat(3000)).toString("base64");

let pool, srv, base, tokDes, tokOtro;
async function reg(c, store, data) { await pool.query("INSERT INTO records (company_id, store, id, data) VALUES ($1,$2,$3,$4)", [c, store, data.id, data]); }
async function todos(c, store) { return (await pool.query("SELECT data FROM records WHERE company_id=$1 AND store=$2 ORDER BY id", [c, store])).rows.map((r) => r.data); }
const H = (tok, name, args) => A.herramienta(base, tok, name, args);

test.before(async () => {
  pool = await A.prepararBase();
  srv = await A.arrancarServidor();
  base = srv.base;
  await pool.query("INSERT INTO empresas (id, nombre) VALUES ($1,'Origen Ficticio Ltda'),($2,'Destino Ficticio SpA'),('tercera-ficticia','Tercera Ficticia')", [ORI, DES]);
  for (const c of [ORI, DES, "tercera-ficticia"]) {
    await reg(c, "accesoPerfiles", { id: "p-admin", nombre: "Administrador", esAdmin: true });
    await reg(c, "empresa", { id: "empresa-1", razonSocial: c });
  }
  await reg(ORI, "accesoUsuarios", { id: "u1", nombre: "Dueño", email: MAIL, claveHash: hash(A.CLAVE), activo: true, perfilId: "p-admin" });
  await reg(DES, "accesoUsuarios", { id: "u9", nombre: "Dueño", email: MAIL, claveHash: hash(A.CLAVE), activo: true, perfilId: "p-admin" });
  await reg(DES, "accesoUsuarios", { id: "u8", nombre: "Otro", email: OTRO, claveHash: hash(A.CLAVE), activo: true, perfilId: "p-admin" });
  // Origen
  await reg(ORI, "areas", { id: "o-adm", nombre: "Administración" });
  await reg(ORI, "areas", { id: "o-tra", nombre: "Trasnporte" });
  await reg(ORI, "areas", { id: "o-man", nombre: "Mantención" });
  await reg(ORI, "trabajadores", { id: "o-t1", nombre: "Dueño Ficticio", rut: "1.111.111-1", areaId: "o-adm" });
  await reg(ORI, "trabajadores", { id: "o-t2", nombre: "Conductor Ficticio", rut: "2.222.222-2", areaId: "o-tra" });
  await reg(ORI, "matriz", { id: "o-m1", areaId: "o-tra", peligro: "Volcamiento", riesgo: "Choque" });
  await reg(ORI, "planAccionMatriz", { id: "o-p1", matrizId: "o-m1", actividad: "Charla", responsable: "Dueño" });
  await reg(ORI, "programa", { id: "o-g1", nombre: "Inspección noviembre", areaId: "o-tra", fechaProgramada: "2026-11-20" });
  await reg(ORI, "programa", { id: "o-g2", nombre: "Inspección diciembre", areaId: "o-tra", fechaProgramada: "2026-12-02" });
  await reg(ORI, "programaPersonas", { id: "o-pp1", nombre: "Dueño Ficticio", trabajadorId: "o-t1" });
  await reg(ORI, "programaCargo", { id: "o-pc11", anio: 2026, mes: 11, personaId: "o-pp1", actividades: [] });
  await reg(ORI, "programaCargo", { id: "o-pc12", anio: 2026, mes: 12, personaId: "o-pp1", actividades: [] });
  await reg(ORI, "trabajadorDocumentos", { id: "o-d1", trabajadorId: "o-t2", nombre: "Acreditación", archivoData: PDF });
  await reg(ORI, "checklists", { id: "cl-epp", nombre: "EPP" });
  await reg(ORI, "ds44Obligaciones", { id: "o-ds1", texto: "Obligación base" });
  await reg(ORI, "accidentes", { id: "o-acc", fecha: "2026-09-29" });
  await reg(ORI, "accesoUsuarios", { id: "u-solo-origen", nombre: "X", email: "x@copia.pehuen-prueba.example", activo: true });
  // Destino
  await reg(DES, "areas", { id: "d-adm", nombre: "ADMINISTRACION" });
  await reg(DES, "areas", { id: "d-tra", nombre: "Transporte" });
  await reg(DES, "trabajadores", { id: "d-t1", nombre: "DUEÑO FICTICIO COMPLETO", rut: "1111111-1", areaId: "d-adm" });
  await reg(DES, "matriz", { id: "d-m1", areaId: "d-tra", peligro: "Viejo" });
  await reg(DES, "planAccionMatriz", { id: "d-p1", matrizId: "d-m1", actividad: "Vieja" });
  await reg(DES, "checklists", { id: "cl-epp", nombre: "EPP" });
  await reg(DES, "ds44Obligaciones", { id: "d-ds1", texto: "Obligación base" });
  tokDes = (await A.conectar(base, MAIL, { empresaId: DES })).token;
  tokOtro = (await A.conectar(base, OTRO)).token;
});
test.after(async () => { if (srv) await srv.detener(); if (pool) await pool.end(); });

test("copiar empresa: exige ser Administrador también en el origen y no permite la misma empresa", async () => {
  let r = await H(tokOtro, "empresa_copiar_desde", { empresa_origen: ORI });
  assert.ok(r.error); assert.match(r.texto, /no es Administrador activo/);
  r = await H(tokDes, "empresa_copiar_desde", { empresa_origen: DES });
  assert.ok(r.error); assert.match(r.texto, /misma/);
  r = await H(tokDes, "empresa_copiar_desde", { empresa_origen: "no-existe" });
  assert.ok(r.error);
});

test("copiar empresa: simulación no guarda y luego copia con referencias, adjuntos y reemplazo de MIPER", async () => {
  const args = { empresa_origen: "origen-ficticio-ltda", mapa_areas: { Trasnporte: "Transporte" }, programa_desde: "2026-12-01", reemplazar_miper: true };
  const antes = (await pool.query("SELECT count(*)::int n FROM records WHERE company_id=$1", [DES])).rows[0].n;
  const s = await H(tokDes, "empresa_copiar_desde", args);
  assert.ok(!s.error, s.texto);
  assert.match(s.datos.mensaje, /Simulación/);
  assert.deepEqual(s.datos.eliminarAntes, { matriz: 1, planAccionMatriz: 1 });
  assert.equal(s.datos.porModulo.programa.omitidosPorFecha, 1);
  assert.equal((await pool.query("SELECT count(*)::int n FROM records WHERE company_id=$1", [DES])).rows[0].n, antes, "simular no guarda");

  const r = await H(tokDes, "empresa_copiar_desde", Object.assign({ simular: false }, args));
  assert.ok(!r.error, r.texto);
  // áreas: Administración y Transporte calzan; Mantención se crea con el mismo id
  assert.deepEqual((await todos(DES, "areas")).map((a) => a.id), ["d-adm", "d-tra", "o-man"]);
  // trabajadores: el dueño calza por RUT (formato distinto), el conductor se crea apuntando al área del destino
  const tr = await todos(DES, "trabajadores");
  assert.equal(tr.length, 2);
  assert.equal(tr.find((t) => t.id === "o-t2").areaId, "d-tra");
  // MIPER reemplazada y plan apuntando a la línea copiada
  assert.deepEqual((await todos(DES, "matriz")).map((m) => [m.id, m.areaId]), [["o-m1", "d-tra"]]);
  assert.deepEqual((await todos(DES, "planAccionMatriz")).map((p) => [p.id, p.matrizId]), [["o-p1", "o-m1"]]);
  // programa desde diciembre; programa por cargo con la persona remapeada al trabajador del destino
  assert.deepEqual((await todos(DES, "programa")).map((g) => g.id), ["o-g2"]);
  assert.deepEqual((await todos(DES, "programaCargo")).map((p) => p.id), ["o-pc12"]);
  assert.equal((await todos(DES, "programaPersonas"))[0].trabajadorId, "d-t1");
  // el adjunto viaja completo
  assert.equal((await todos(DES, "trabajadorDocumentos"))[0].archivoData, PDF);
  assert.equal((await todos(DES, "trabajadorDocumentos"))[0].trabajadorId, "o-t2");
  // no duplica lo idéntico ni copia accidentes, usuarios ni datos de la empresa
  assert.equal((await todos(DES, "checklists")).length, 1);
  assert.equal((await todos(DES, "ds44Obligaciones")).length, 1);
  assert.equal((await todos(DES, "accidentes")).length, 0);
  assert.deepEqual((await todos(DES, "accesoUsuarios")).map((u) => u.id).sort(), ["u8", "u9"]);
  assert.equal((await todos(DES, "empresa"))[0].razonSocial, DES);
  // el origen queda intacto
  assert.equal((await todos(ORI, "matriz")).length, 1);
  assert.equal((await todos(ORI, "programa")).length, 2);
  // auditoría: eliminaciones respaldadas y adjuntos omitidos
  const aud = (await pool.query("SELECT * FROM auditoria_escrituras WHERE company_id=$1 AND herramienta='empresa_copiar_desde' ORDER BY id", [DES])).rows;
  assert.deepEqual(aud.filter((x) => x.operacion === "eliminar").map((x) => x.registro_id), ["d-p1", "d-m1"]);
  const audDoc = aud.find((x) => x.store === "trabajadorDocumentos");
  assert.equal(audDoc.valor_nuevo.archivoData.adjuntoOmitido, true);
  assert.equal(aud.filter((x) => x.operacion === "crear").length, r.datos.registrosACopiar);
  // la línea eliminada se puede restaurar
  const rest = await H(tokDes, "miper_restaurar_linea", { id: "d-m1" });
  assert.ok(!rest.error, rest.texto);

  // repetir la copia no duplica nada
  const otra = await H(tokDes, "empresa_copiar_desde", { empresa_origen: ORI, mapa_areas: { Trasnporte: "Transporte" }, programa_desde: "2026-12-01" });
  assert.equal(otra.datos.registrosACopiar, 0, JSON.stringify(otra.datos.porModulo));
});
