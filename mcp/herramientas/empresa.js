"use strict";
// Copia de datos entre empresas (preparar el traspaso de una empresa a otra).
// Se ejecuta en la empresa DESTINO (la de esta conexión) y lee la empresa
// ORIGEN directo en la base, sin que los datos pasen por Claude: así viajan
// también los archivos adjuntos (vienen dentro de cada registro).
//
// Reglas:
//  - Solo Administrador en la empresa destino Y en la de origen (mismo correo,
//    usuario activo y perfil Administrador). La empresa de origen tiene que
//    estar habilitada para el conector.
//  - Los registros se copian con el MISMO id: como la clave es
//    (empresa, store, id), las referencias entre módulos (área, trabajador,
//    línea de matriz...) siguen calzando sin reescribirlas.
//  - Lo que ya existe en el destino no se duplica ni se sobrescribe: áreas
//    por nombre (o mapa_areas), trabajadores por RUT, personas del programa y
//    cursos obligatorios por nombre, registros idénticos por contenido. En esos
//    casos las referencias del origen se reescriben al id del destino.
//  - No se copian: datos de la empresa, usuarios y perfiles de acceso, ni
//    accidentabilidad (accidentes, investigaciones, árboles de causas,
//    horas-hombre, DS 67), porque son historia de la empresa de origen.
//  - Todo o nada, en una transacción; cada registro queda en la auditoría.
//  - simular (por defecto true) solo cuenta.

const { fallar } = require("../util");
const { herramienta } = require("./comun");
const { empresaHabilitada, empresaCalzaAlias } = require("../contexto");

const EXCLUIDOS = ["empresa", "accesoPerfiles", "accesoUsuarios", "accidentes", "accInvestigaciones", "arbolesCausales",
  "transitoInvestigaciones", "horasHombre", "ds67Evaluaciones", "matrizVersiones"];
const ORDEN_CLAVES = ["areas", "trabajadores", "programaPersonas", "cursosObligatorios"];

const norm = (s) => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const normRut = (s) => String(s || "").toUpperCase().replace(/[^0-9K]/g, "").replace(/^0+/, "");
const indiceMes = (r) => (+r.anio || 0) * 12 + (+r.mes || 0);

// Clave natural para no duplicar lo que el destino ya tiene.
const CLAVES = {
  areas: (r) => norm(r.nombre),
  trabajadores: (r) => normRut(r.rut),
  programaPersonas: (r) => norm(r.nombre),
  cursosObligatorios: (r) => norm(r.nombre),
  programaPlantillas: (r) => `${r.anio}|${r.mes}|${norm(r.cargo)}`,
  programaCargo: (r) => `${r.anio}|${r.mes}|${r.personaId || norm(r.nombre)}`,
};

function sinId(r) { const c = Object.assign({}, r); delete c.id; delete c._version; return JSON.stringify(c); }
// Reemplaza en todo el registro los strings que sean un id remapeado.
function remapear(valor, mapa) {
  if (typeof valor === "string") return mapa.has(valor) ? mapa.get(valor) : valor;
  if (Array.isArray(valor)) return valor.map((x) => remapear(x, mapa));
  if (valor && typeof valor === "object") {
    const out = {};
    for (const [k, v] of Object.entries(valor)) out[k] = remapear(v, mapa);
    return out;
  }
  return valor;
}

module.exports = function herramientasEmpresa(datos, pool) {
  async function empresaOrigen(alias) {
    const a = String(alias || "").trim().toLowerCase();
    const { rows } = await pool.query("SELECT id, nombre, activo, aprobada FROM empresas");
    return rows.find((e) => empresaCalzaAlias(e, a)) || null;
  }
  async function esAdminEn(companyId, email) {
    const e = norm(email);
    if (!e) return false;
    const usuarios = await datos.leerTodos(companyId, "accesoUsuarios");
    for (const u of usuarios.filter((x) => norm(x.email) === e && x.activo !== false)) {
      const p = u.perfilId ? await datos.leerUno(companyId, "accesoPerfiles", u.perfilId) : null;
      if (p && p.esAdmin) return true;
    }
    return false;
  }

  return [
    herramienta({
      name: "empresa_copiar_desde", title: "Empresa: copiar los datos de otra empresa", escritura: true, destructiva: true,
      permiso: (c) => c.esAdmin,
      description: "Copia a ESTA empresa los datos de otra empresa (para preparar un traspaso): áreas, trabajadores, MIPER y Plan de acción, Programa de seguridad, programa por cargo, Capacitación, cursos obligatorios, Control documental, Documentos del trabajador, inspecciones y demás módulos, con sus archivos adjuntos. No copia datos de la empresa, usuarios ni accidentabilidad. No duplica lo que ya existe (áreas por nombre, trabajadores por RUT, registros idénticos). Con reemplazar_miper elimina antes la MIPER y el Plan de acción de esta empresa (quedan respaldados en la auditoría). Solo Administrador en ambas empresas. Llama primero con simular=true, muestra el resumen al usuario y pide su confirmación antes de simular=false.",
      inputSchema: { required: ["empresa_origen"], properties: {
        empresa_origen: { type: "string", minLength: 2, maxLength: 120, description: "Id o nombre en URL de la empresa de origen (p. ej. transportes-pola-ltda)." },
        mapa_areas: { type: "object", additionalProperties: { type: "string" }, description: "Nombre de área del origen → nombre de área de esta empresa, para las que no se llaman igual (p. ej. {\"Trasnporte\": \"Transporte\"}). Las áreas sin par se crean." },
        programa_desde: { type: "string", format: "date", description: "Copiar del Programa de seguridad solo actividades con fecha programada desde este día, y del programa por cargo solo los meses desde ese mes. Sin este dato se copian todas." },
        reemplazar_miper: { type: "boolean", description: "true: elimina la MIPER y el Plan de acción actuales de esta empresa antes de copiar los del origen." },
        excluir: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 80, description: "Módulos (stores) adicionales que no se copian." },
        simular: { type: "boolean", description: "Por defecto true: solo muestra lo que se haría." },
      } },
      async run(ctx, a) {
        const simular = a.simular !== false;
        const origen = await empresaOrigen(a.empresa_origen);
        if (!origen) fallar(`No encontré la empresa «${a.empresa_origen}».`);
        if (origen.id === ctx.companyId) fallar("La empresa de origen es la misma de esta conexión.");
        if (origen.activo === false || origen.aprobada === false || !empresaHabilitada(origen)) fallar(`La empresa «${origen.nombre}» no está habilitada para el conector.`);
        if (!(await esAdminEn(origen.id, ctx.usuario.email))) fallar(`Tu usuario (${ctx.usuario.email}) no es Administrador activo en «${origen.nombre}». Solo un Administrador de ambas empresas puede copiar sus datos.`);

        const excluidos = new Set(EXCLUIDOS.concat(a.excluir || []));
        const { rows: st } = await pool.query("SELECT DISTINCT store FROM records WHERE company_id = $1 ORDER BY store", [origen.id]);
        const stores = st.map((r) => r.store).filter((s) => !excluidos.has(s));
        stores.sort((x, y) => (ORDEN_CLAVES.indexOf(x) + 1 || 99) - (ORDEN_CLAVES.indexOf(y) + 1 || 99) || x.localeCompare(y));

        const mesDesde = a.programa_desde ? (+a.programa_desde.slice(0, 4)) * 12 + (+a.programa_desde.slice(5, 7)) : 0;
        const mapaAreas = new Map(Object.entries(a.mapa_areas || {}).map(([k, v]) => [norm(k), norm(v)]));
        const mapa = new Map(); // id del origen → id del destino
        const plan = []; // { store, registro }
        const resumen = {};
        const fila = (s) => (resumen[s] = resumen[s] || { copiar: 0, yaExisten: 0, omitidosPorFecha: 0 });

        const miperDestino = a.reemplazar_miper ? {
          matriz: await datos.leerTodos(ctx.companyId, "matriz"),
          planAccionMatriz: await datos.leerTodos(ctx.companyId, "planAccionMatriz"),
        } : null;

        for (const store of stores) {
          const fuente = await datos.leerTodos(origen.id, store);
          let destino = await datos.leerTodos(ctx.companyId, store);
          if (miperDestino && miperDestino[store]) destino = [];
          const idsDestino = new Set(destino.map((r) => r.id));
          const clave = CLAVES[store];
          const porClave = new Map();
          if (clave) destino.forEach((r) => { const k = clave(r); if (k && !porClave.has(k)) porClave.set(k, r.id); });
          const porContenido = new Map(destino.map((r) => [sinId(r), r.id]));
          for (const original of fuente) {
            const f = fila(store);
            if (store === "programa" && a.programa_desde && String(original.fechaProgramada || "") < a.programa_desde) { f.omitidosPorFecha++; continue; }
            if ((store === "programaCargo" || store === "programaPlantillas") && mesDesde && indiceMes(original) < mesDesde) { f.omitidosPorFecha++; continue; }
            const r = remapear(original, mapa);
            let k = clave ? clave(r) : null;
            if (store === "areas" && mapaAreas.has(k)) k = mapaAreas.get(k);
            const existente = (k && porClave.get(k)) || porContenido.get(sinId(r)) || (idsDestino.has(r.id) ? r.id : null);
            if (existente) {
              if (existente !== r.id) mapa.set(original.id, existente);
              f.yaExisten++;
              continue;
            }
            f.copiar++;
            plan.push({ store, registro: r });
          }
        }
        // Los registros copiados antes de conocer un remapeo posterior (p. ej.
        // una plantilla que nombra a una persona) se vuelven a remapear.
        for (const p of plan) p.registro = remapear(p.registro, mapa);

        const totalCopiar = plan.length;
        const eliminar = miperDestino ? { matriz: miperDestino.matriz.length, planAccionMatriz: miperDestino.planAccionMatriz.length } : null;
        const salida = {
          origen: { id: origen.id, nombre: origen.nombre }, destino: ctx.empresa,
          registrosACopiar: totalCopiar,
          eliminarAntes: eliminar,
          porModulo: resumen,
          noSeCopian: [...excluidos].sort(),
          referenciasReasignadas: mapa.size,
        };
        if (simular) return Object.assign({ mensaje: `Simulación: se copiarían ${totalCopiar} registro(s) de «${origen.nombre}» a «${ctx.empresa.nombre}»${eliminar ? ` y antes se eliminarían ${eliminar.matriz} línea(s) de la MIPER y ${eliminar.planAccionMatriz} acción(es) del Plan de acción de esta empresa` : ""}. No se guardó nada.` }, salida);

        const motivo = `Reemplazo por la MIPER de ${origen.nombre} (copia de empresa)`;
        await datos.transaccion(ctx, "empresa_copiar_desde", async (tx) => {
          if (miperDestino) {
            for (const store of ["planAccionMatriz", "matriz"]) {
              for (const r of miperDestino[store]) {
                const actual = await tx.leerBloqueando(store, r.id);
                if (actual) await tx.eliminar(store, actual, motivo);
              }
            }
          }
          for (const p of plan) {
            if (await tx.leerBloqueando(p.store, p.registro.id)) fallar(`Ya existe ${p.store}/${p.registro.id} en esta empresa; no se copió nada.`);
            await tx.guardar(p.store, p.registro, null, "crear");
          }
        });
        return Object.assign({ mensaje: `Listo: se copiaron ${totalCopiar} registro(s) de «${origen.nombre}» a «${ctx.empresa.nombre}»${eliminar ? `; antes se eliminaron ${eliminar.matriz} línea(s) de la MIPER y ${eliminar.planAccionMatriz} acción(es) del Plan de acción (respaldadas en la auditoría)` : ""}. Recarga la app para verlos.` }, salida);
      },
    }),
  ];
};
