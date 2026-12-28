"use strict";
// Vigilancia de salud: protocolos e integrantes del Comité de Aplicación
// (CDA) de cada uno. Sin borrado: quien deja el CDA queda con fecha de
// término (historial), igual que «Dar de baja» en la app.

const V = require("../dominio/vigilancia");
const { hoyIso, uid, fallar, soloFecha } = require("../util");
const { PERMISOS } = require("../contexto");
const { mapaPorId, esquemaVersion, herramienta } = require("./comun");

const permiso = PERMISOS.vigilancia;
const REPRESENTA = Object.keys(V.CDA_REPRESENTA), FUNCION = Object.keys(V.CDA_FUNCION);
const norm = (s) => String(s || "").trim().replace(/\s+/g, " ");

function resumen(x, tm, pm, hoy) {
  const t = x.trabajadorId ? tm[x.trabajadorId] : null;
  return {
    id: x.id, protocoloId: x.protocoloId, protocolo: pm[x.protocoloId] ? V.etiquetaProtocolo(pm[x.protocoloId]) : x.protocoloId,
    nombre: (t && t.nombre) || x.nombre || "—", trabajadorId: x.trabajadorId || null, externo: !x.trabajadorId,
    cargo: x.cargo || (t && t.cargo) || "", representa: V.CDA_REPRESENTA[x.representa] || x.representa || "", funcion: V.CDA_FUNCION[x.funcion] || "",
    desde: soloFecha(x.desde), hasta: soloFecha(x.hasta), estado: V.integranteVigente(x, hoy) ? "Vigente" : "Anterior", observacion: x.observacion || "",
  };
}
async function resolverProtocolos(datos, ctx, lista) {
  const protos = await datos.leerTodos(ctx.companyId, "protocolos");
  return lista.map((txt) => {
    const p = V.buscarProtocolo(protos, txt);
    if (!p) fallar(`No existe el protocolo ${JSON.stringify(txt)}.`, { protocolos_disponibles: V.protocolosOrdenados(protos).map((x) => ({ id: x.id, nombre: V.etiquetaProtocolo(x) })) });
    return p;
  });
}

module.exports = function herramientasVigilancia(datos) {
  return [
    herramienta({
      name: "vigilancia_protocolos_listar", title: "Vigilancia de salud: protocolos", permiso,
      description: "Protocolos de vigilancia de la salud de la empresa (PREXOR, PLANESI, TMERT, psicosocial, etc.) con su id y la cantidad de integrantes vigentes de su Comité de Aplicación (CDA).",
      async run(ctx) {
        const s = await datos.leerStores(ctx.companyId, ["protocolos", "vsCdaIntegrantes"]);
        const hoy = hoyIso();
        return V.protocolosOrdenados(s.protocolos).map((p) => ({ id: p.id, nombre: V.etiquetaProtocolo(p), agente: p.agente || "", integrantesCdaVigentes: V.integrantesVigentes(s.vsCdaIntegrantes, p.id, hoy).length }));
      },
    }),
    herramienta({
      name: "cda_integrantes_listar", title: "Vigilancia de salud: integrantes del CDA", permiso,
      description: "Integrantes del Comité de Aplicación (CDA) de cada protocolo: nombre, cargo, a quién representa, función y fechas. Por defecto solo los vigentes; con incluir_anteriores=true también quienes ya dejaron el comité.",
      inputSchema: { properties: { protocolo: { type: "string", description: "Id o nombre del protocolo (ver vigilancia_protocolos_listar)." }, incluir_anteriores: { type: "boolean" } } },
      async run(ctx, a) {
        const s = await datos.leerStores(ctx.companyId, ["protocolos", "vsCdaIntegrantes", "trabajadores"]);
        const p = a.protocolo ? (await resolverProtocolos(datos, ctx, [a.protocolo]))[0] : null;
        const tm = mapaPorId(s.trabajadores), pm = mapaPorId(s.protocolos), hoy = hoyIso();
        const ordenP = new Map(V.protocolosOrdenados(s.protocolos).map((x, i) => [x.id, i]));
        const lista = s.vsCdaIntegrantes.filter((x) => (!p || x.protocoloId === p.id) && (a.incluir_anteriores || V.integranteVigente(x, hoy)))
          .map((x) => Object.assign(resumen(x, tm, pm, hoy), { _version: x._version }))
          .sort((x, y) => (ordenP.get(x.protocoloId) ?? 99) - (ordenP.get(y.protocoloId) ?? 99) || (x.estado === y.estado ? 0 : x.estado === "Vigente" ? -1 : 1) || x.nombre.localeCompare(y.nombre));
        return { total: lista.length, integrantes: lista };
      },
    }),
    herramienta({
      name: "cda_integrantes_registrar", title: "Vigilancia de salud: agregar integrantes al CDA", permiso, escritura: true,
      description: "Agrega integrantes al Comité de Aplicación (CDA) de uno o varios protocolos (todo o nada). Cada integrante es un trabajador de la nómina (trabajador_id) o una persona externa (nombre, p. ej. el experto de la mutualidad). Si la persona ya integra vigente el CDA de un protocolo, se rechaza.",
      inputSchema: { required: ["integrantes"], properties: {
        integrantes: { type: "array", minItems: 1, maxItems: 100, items: { type: "object", additionalProperties: false, required: ["protocolos", "representa"], properties: {
          trabajador_id: { type: "string", description: "Trabajador de la nómina (ver trabajadores_listar)." },
          nombre: { type: "string", maxLength: 200, description: "Nombre de una persona externa (si no hay trabajador_id)." },
          cargo: { type: "string", maxLength: 200, description: "Cargo o institución (opcional; para trabajadores se usa su cargo de la nómina)." },
          protocolos: { type: "array", minItems: 1, maxItems: 20, items: { type: "string" }, description: "Ids o nombres de los protocolos cuyo CDA integra." },
          representa: { type: "string", enum: REPRESENTA, description: "empleador, trabajadores, cphs (Comité Paritario), sindicato, prevencion (experto en prevención), oal (mutualidad), otro." },
          funcion: { type: "string", enum: FUNCION },
          desde: { type: "string", format: "date" },
          observacion: { type: "string", maxLength: 500 },
        } } },
      } },
      async run(ctx, a) {
        const s = await datos.leerStores(ctx.companyId, ["trabajadores", "vsCdaIntegrantes", "protocolos"]);
        const tm = mapaPorId(s.trabajadores), pm = mapaPorId(s.protocolos), hoy = hoyIso();
        const { resultado } = await datos.transaccion(ctx, "cda_integrantes_registrar", async (tx) => {
          const existentes = s.vsCdaIntegrantes.slice(), creados = [];
          for (const [i, it] of a.integrantes.entries()) {
            const t = it.trabajador_id ? tm[it.trabajador_id] : null;
            if (it.trabajador_id && !t) fallar(`integrantes[${i}]: no existe el trabajador ${it.trabajador_id}.`);
            const nombre = norm(t ? t.nombre : it.nombre);
            if (!nombre) fallar(`integrantes[${i}]: indica trabajador_id o el nombre de la persona externa.`);
            const protos = await resolverProtocolos(datos, ctx, it.protocolos);
            for (const p of protos) {
              const rec = { id: uid(), protocoloId: p.id, trabajadorId: t ? t.id : null, nombre, cargo: norm(it.cargo), representa: it.representa, funcion: it.funcion || "integrante", desde: it.desde || null, hasta: null, observacion: (it.observacion || "").trim(), fechaCreacion: new Date().toISOString() };
              const dup = existentes.find((x) => x.protocoloId === p.id && V.integranteVigente(x, hoy) && V.clavePersona(x) === V.clavePersona(rec));
              if (dup) fallar(`integrantes[${i}]: ${nombre} ya integra el CDA de ${V.etiquetaProtocolo(p)} (id ${dup.id}).`);
              existentes.push(rec);
              creados.push(resumen(await tx.guardar("vsCdaIntegrantes", rec, null), tm, pm, hoy));
            }
          }
          return creados;
        });
        return { mensaje: `${resultado.length} integrante(s) agregado(s) al CDA.`, integrantes: resultado };
      },
    }),
    herramienta({
      name: "cda_integrante_actualizar", title: "Vigilancia de salud: actualizar o dar de baja un integrante del CDA", permiso, escritura: true,
      description: "Corrige cargo, representación, función, fechas u observación de un integrante del CDA (solo los campos enviados). Para darlo de baja, envía hasta (fecha en que deja el comité): queda en el historial. hasta=null lo reactiva. Requiere version_esperada (el _version que devuelve cda_integrantes_listar).",
      inputSchema: { required: ["id", "version_esperada"], properties: {
        id: { type: "string" }, version_esperada: esquemaVersion,
        cargo: { type: "string", maxLength: 200 }, representa: { type: "string", enum: REPRESENTA }, funcion: { type: "string", enum: FUNCION },
        desde: { type: ["string", "null"], format: "date" }, hasta: { type: ["string", "null"], format: "date" }, observacion: { type: "string", maxLength: 500 },
      } },
      async run(ctx, a) {
        const s = await datos.leerStores(ctx.companyId, ["trabajadores", "protocolos", "vsCdaIntegrantes"]);
        const tm = mapaPorId(s.trabajadores), pm = mapaPorId(s.protocolos), hoy = hoyIso();
        const { resultado } = await datos.transaccion(ctx, "cda_integrante_actualizar", async (tx) => {
          const ant = await tx.leerBloqueando("vsCdaIntegrantes", a.id);
          if (!ant) fallar(`No existe el integrante ${a.id}.`);
          tx.verificarVersion(ant, a.version_esperada);
          const rec = Object.assign({}, ant);
          if (a.cargo !== undefined) rec.cargo = norm(a.cargo);
          for (const k of ["representa", "funcion", "observacion"]) if (a[k] !== undefined) rec[k] = typeof a[k] === "string" ? a[k].trim() : a[k];
          if (a.desde !== undefined) rec.desde = a.desde || null;
          if (a.hasta !== undefined) rec.hasta = a.hasta || null;
          if (rec.desde && rec.hasta && rec.hasta < rec.desde) fallar("La fecha de término no puede ser anterior a la fecha de inicio.");
          if (a.hasta === null && V.integranteVigente(rec, hoy)) {
            const dup = s.vsCdaIntegrantes.find((x) => x.id !== rec.id && x.protocoloId === rec.protocoloId && V.integranteVigente(x, hoy) && V.clavePersona(x) === V.clavePersona(rec));
            if (dup) fallar(`La persona ya tiene otro registro vigente en este CDA (id ${dup.id}).`);
          }
          return tx.guardar("vsCdaIntegrantes", rec, ant);
        });
        return { mensaje: resultado.hasta && !V.integranteVigente(resultado, hoy) ? "Integrante dado de baja: queda en el historial del CDA." : "Integrante actualizado.", integrante: resumen(resultado, tm, pm, hoy), _version: resultado._version };
      },
    }),
  ];
};
