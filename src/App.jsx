import { useState, useEffect, useCallback, useRef } from "react";
import { createClient } from "@supabase/supabase-js";
import QRCode from "qrcode";

const supabase = createClient(
  import.meta.env.VITE_SUPABASE_URL,
  import.meta.env.VITE_SUPABASE_ANON_KEY
);

const LOGO_SRC = "/logo.png";

// Fecha local (Argentina UTC-3) — evita el bug de toISOString() que usa UTC
const fechaLocal = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;

// Día de negocio: corte a las 06:00 AM. De 00:00 a 05:59 cuenta como el día anterior.
// Así la caja sigue "abierta" aunque sean las 00:30 y el cajero pueda cerrarla sin perder los datos del día.
const BUSINESS_DAY_CUTOFF_HOUR = 6;
const fechaNegocio = (d = new Date()) => {
  const ref = new Date(d);
  if (ref.getHours() < BUSINESS_DAY_CUTOFF_HOUR) ref.setDate(ref.getDate() - 1);
  return fechaLocal(ref);
};
// Timestamp del inicio (06:00) del día de negocio que contiene d.
const inicioNegocio = (d = new Date()) => {
  const ref = new Date(d);
  if (ref.getHours() < BUSINESS_DAY_CUTOFF_HOUR) ref.setDate(ref.getDate() - 1);
  ref.setHours(BUSINESS_DAY_CUTOFF_HOUR, 0, 0, 0);
  return ref.getTime();
};
// [inicio, fin) del día de negocio identificado por "YYYY-MM-DD" (06:00 de ese día a 06:00 del siguiente).
const rangoNegocio = (fechaStr) => {
  const [y, mo, d] = fechaStr.split("-").map(Number);
  const ini = new Date(y, mo-1, d, BUSINESS_DAY_CUTOFF_HOUR, 0, 0).getTime();
  const fin = new Date(y, mo-1, d+1, BUSINESS_DAY_CUTOFF_HOUR, 0, 0).getTime();
  return [ini, fin];
};
// "2026-10-02" → "viernes 2/10"
const fechaCorta = (f) => { const d = new Date(f+"T12:00:00"); return d.toLocaleDateString("es-AR",{weekday:"long"})+" "+d.getDate()+"/"+(d.getMonth()+1); };
// Estados de un pedido que todavía no terminó
const ESTADOS_ACTIVOS = ["pendiente_pago","nuevo","preparando","listo"];
// Pedido cargado para otro día (ej: el 18 se toma un pedido para el 24): se guarda con la fecha de ese día
// y hasta entonces no aparece en los pedidos de hoy ni en la caja, solo en "Programados".
const esProgramado = (o) => Number(o.created_at) >= rangoNegocio(fechaNegocio())[1];
// "HH:MM" de ahora
const horaAhora = () => { const n = new Date(); return n.getHours().toString().padStart(2,"0")+":"+n.getMinutes().toString().padStart(2,"0"); };

// ── Cálculos de caja (los usan el panel, el cierre y el historial: así todos dan lo mismo) ──
// Monto de un pedido cobrado con un método. Soporta pago mixto (pago_detalle).
const montoPorMetodo = (o, metodo) => {
  if (Array.isArray(o.pago_detalle) && o.pago_detalle.length) {
    const d = o.pago_detalle.find(d => d.metodo === metodo);
    return d ? Number(d.monto) : 0;
  }
  return o.pago === metodo ? Number(o.total||0) : 0;
};
// Un pedido de mesa recién se cobra cuando se cierra la cuenta (la mesa pasa a la sesión siguiente).
const sesionMesaCerrada = (o, mesas) => {
  if (!o.mesa_id) return true;
  const m = mesas.find(x => x.id === o.mesa_id);
  return m ? (m.session_num||1) > (o.mesa_session||1) : true;
};
// Pedidos cobrados dentro de la ventana [ini, fin): entregados y, si son de mesa, con la cuenta cerrada.
const pedidosCobrados = (orders, mesas, [ini, fin]) => orders.filter(o => {
  const ts = Number(o.created_at);
  return ts >= ini && ts < fin && o.status === "entregado" && sesionMesaCerrada(o, mesas);
});
// Pedidos del día que todavía no entraron a la caja (sin entregar o mesa sin cobrar).
const pedidosSinCobrar = (orders, mesas, [ini, fin]) => orders.filter(o => {
  const ts = Number(o.created_at);
  if (ts < ini || ts >= fin || o.status === "eliminado") return false;
  return o.status !== "entregado" || !sesionMesaCerrada(o, mesas);
});
const resumenVentas = (cobrados) => ({
  total:         cobrados.reduce((s,o)=>s+Number(o.total||0),0),
  efectivo:      cobrados.reduce((s,o)=>s+montoPorMetodo(o,"efectivo"),0),
  transferencia: cobrados.reduce((s,o)=>s+montoPorMetodo(o,"transferencia"),0),
  tarjeta:       cobrados.reduce((s,o)=>s+montoPorMetodo(o,"tarjeta"),0),
});
const totalMovimientos = (movs, tipo) => (movs||[]).filter(m=>m.tipo===tipo).reduce((s,m)=>s+Number(m.monto||0),0);
// Efectivo que tendría que haber en la caja: inicial + ventas en efectivo + entradas - retiros.
const efectivoEsperado = (caja, ventasEfectivo) =>
  Number(caja?.monto_apertura||0) + ventasEfectivo + totalMovimientos(caja?.movimientos,"entrada") - totalMovimientos(caja?.movimientos,"salida");
const COLS_CAJA_ORDERS = "id,created_at,status,pago,pago_detalle,total,mesa_id,mesa_session";
// Calcula las ventas de un día de negocio directo desde Supabase (no depende de lo que tenga cargado la pantalla).
const ventasDelDiaDB = async (fecha) => {
  const rango = rangoNegocio(fecha);
  const [{data:ords, error:e1}, {data:mesas, error:e2}] = await Promise.all([
    supabase.from("orders").select(COLS_CAJA_ORDERS).gte("created_at", rango[0]).lt("created_at", rango[1]).limit(2000),
    supabase.from("mesas").select("id,session_num"),
  ]);
  if (e1 || e2) throw new Error((e1||e2).message);
  return { ventas: resumenVentas(pedidosCobrados(ords||[], mesas||[], rango)), sinCobrar: pedidosSinCobrar(ords||[], mesas||[], rango) };
};

const CONFIG = {
  nombre: "Shako Sushi", adminPin: "1234",
  ubicacion: "Hudson Plaza Comercial, Berazategui", horario: "16:30 a 23:30", abreH:16, abreM:30, cierraH:23, cierraM:30,
  aliasBanco: "CHACRA.BARRA.OSO",
  aliasMP: "turo22.mp",
  titular: "Juan Agusto Zaro",
  whatsapp: "5491124832305",
  recargoMP: 0.0868, // 8.68% para cubrir comision MP al instante
  tarjetaHabilitada: false, // cambiar a true para habilitar tarjeta/MP en el checkout
  repartidores: ["Marcos", "Lucas", "Nico", "Santiago"], // nombres de los repartidores
  webHabilitada: true, // false = web cerrada manualmente
  promociones: [], // ids de items en promocion: [{itemId, precioPromo, etiqueta}]
};

// ── Grupos de opciones reutilizables ─────────────────────────────────────
const SALSAS_COMUNES = [
  {id:"sc1",nombre:"Buenos Aires",precio:3000},
  {id:"sc2",nombre:"Teriyaki",precio:3000},
  {id:"sc3",nombre:"Tonkatzu",precio:3000},
  {id:"sc4",nombre:"Maracuyá",precio:3000},
  {id:"sc5",nombre:"Agridulce Spring Roll",precio:3000},
  {id:"sc6",nombre:"Soja extra",precio:3000},
];
const INGREDIENTES_WOK = [
  {id:"iw1",nombre:"Pollo",precio:3000},
  {id:"iw2",nombre:"Lomo",precio:4000},
  {id:"iw3",nombre:"Cerdo",precio:0,disponible:false},
  {id:"iw4",nombre:"Camarones",precio:6000},
  {id:"iw5",nombre:"Salmón",precio:7800},
  {id:"iw6",nombre:"Almendras",precio:2000},
  {id:"iw7",nombre:"Hongos",precio:6000},
  {id:"iw8",nombre:"Huevo",precio:1800},
];

const MENU_DEFAULT = [
  { id:"rolls", nombre:"Rolls", emoji:"🍣", desc:"Clásicos, Especiales y Calientes", items:[
    {id:"r1", nombre:"Namazake (10u.)",              desc:"Makis de Salmón.",                                                                precio:16000,imagen:"/imgs/rolls-r1.webp"},
    {id:"r2", nombre:"Maki Philadelphia (10u.)",      desc:"Makis de Salmón y queso Philadelphia.",                                        precio:17000,imagen:"/imgs/rolls-r2.webp"},
    {id:"r3", nombre:"Futo Maki (8u.)",               desc:"Langostinos, Tamagoyaki, Zanahoria, Hongos Shitake y Pepino.",                 precio:17000,imagen:"/imgs/rolls-r3.webp"},
    {id:"r4", nombre:"Philadelphia (8u.)",             desc:"Arroz por fuera, Salmón, Palta y Philadelphia.",                              precio:17000,imagen:"/imgs/rolls-r4.webp"},
    {id:"r5", nombre:"California (8u.)",               desc:"Arroz por fuera, Kanikama y Palta.",                                          precio:15000,imagen:"/imgs/rolls-r5.webp"},
    {id:"r6", nombre:"New York (8u.)",                 desc:"Arroz por fuera, Salmón y Palta.",                                            precio:17000,imagen:"/imgs/rolls-r6.webp"},
    {id:"r7", nombre:"California Especial (8u.)",      desc:"Kanikama, Palta y Philadelphia.",                                             precio:15000,imagen:"/imgs/rolls-r7.webp"},
    {id:"r8", nombre:"Philadelphia Especial (8u.)",    desc:"Salmón, Palta y Philadelphia. Cubierto con ciboulette.",                      precio:17000,imagen:"/imgs/rolls-r8.webp"},
    {id:"r9", nombre:"Ebi Philadelphia (8u.)",         desc:"Langostinos, Palta y queso Philadelphia.",                                    precio:17000,imagen:"/imgs/rolls-r9.webp"},
    {id:"r10",nombre:"Ebi Pinku (8u.)",                desc:"Langostinos, Palta, envuelto en Salmón Rosado.",                              precio:17000,imagen:"/imgs/rolls-r10.webp"},
    {id:"r11",nombre:"Ebi Butterfly (8u.)",            desc:"Langostinos, Pepino, cubierto por Salmón crudo y Palta.",                     precio:17000,imagen:"/imgs/rolls-r11.webp"},
    {id:"r12",nombre:"Magetzu Roll (8u.)",             desc:"Langostinos, Kanikama y Pepino, envuelto en Salmón ahumado.",                 precio:17000,imagen:"/imgs/rolls-r12.webp"},
    {id:"r13",nombre:"Guacamole Roll (8u.)",           desc:"Salmón, Echalotte y Guacamole. Crocante de Won Ton.",                         precio:17000,imagen:"/imgs/rolls-r13.webp"},
    {id:"r14",nombre:"Ginger Roll (8u.)",              desc:"Salmón cocido, Ciboulette, Pepino, Philadelphia. Sésamo.",                    precio:17000,imagen:"/imgs/rolls-r14.webp"},
    {id:"r15",nombre:"Tuna Roll (8u.)",                desc:"Atún cocido, Ciboulette, Pepino, Philadelphia. Sésamo.",                      precio:17000,imagen:"/imgs/rolls-r15.webp"},
    {id:"r16",nombre:"Supremo Roll (8u.)",             desc:"Salmón Rosado, Palta, Philadelphia. Praliné Almendras, Caviar. Maracuyá.",    precio:18000,imagen:"/imgs/rolls-r16.webp"},
    {id:"r17",nombre:"Vegetariano (8u.)",              desc:"Palta, Philadelphia, Pepino, Zanahoria. Sésamo.",                             precio:15000,imagen:"/imgs/rolls-r17.webp"},
    {id:"r18",nombre:"Samurai Roll (8u.)",             desc:"Langostinos, Philadelphia, Berenjena grillada, Bonito y salsa Teriyaki.",      precio:17000,imagen:"/imgs/rolls-r18.webp"},
    {id:"r19",nombre:"Ceviche Roll (8u.)",             desc:"Langostino, Palta, Atún Rojo y Ceviche de Salmón Rosado.",                    precio:19000,imagen:"/imgs/rolls-r19.webp"},
    {id:"r20",nombre:"Crocante Sake (8u.)",            desc:"Salmón Rosado, Salmón ahumado, Pepino, Palta, Philadelphia. Panko. Teriyaki.", precio:19000,imagen:"/imgs/rolls-r20.webp"},
    {id:"r21",nombre:"Crocante Passion (8u.)",         desc:"Salmón Rosado, Langostino, Tamagoyaki, Pepino. Panko, Coco, Almendras. Maracuyá.",precio:19000,imagen:"/imgs/rolls-r21.webp"},
    {id:"r22",nombre:"Kamikaze (8u.)",                 desc:"Langostino frito en Panko. Sésamo tostado. Salsa Tonkatsu.",                  precio:17000},
    {id:"r23",nombre:"Spicy (8u.)",                    desc:"Langostino frito, Palta, Salmón grillado, Shishito Garashi y Teriyaki.",       precio:19000},
    {id:"r24",nombre:"Dragon Sake (8u.)",              desc:"Salmón en pasta de tempura, Philadelphia, Pepino. Envuelto en Tamagoyaki.",    precio:19000},
    {id:"r25",nombre:"Avocado Roll (8u.)",             desc:"Arroz, Alga Nori, Philadelphia y Langostinos. Envuelto en Palta.",             precio:17000},
    {id:"r26",nombre:"Buenos Aires Smoke Roll (8u.)",  desc:"Palta, Salmón, Langostinos, Philadelphia. Salmón Ahumado y Salsa Buenos Aires.",precio:19000},
    {id:"r27",nombre:"Tempura Phila (8u.)",            desc:"Salmón, Palta, Philadelphia. Masa de Tempura frita.",                         precio:18000},
    {id:"r28",nombre:"Roll Lenguado Acevichado (8u.)", desc:"Langostino, Philadelphia de albaca y Ají Amarillo. Lenguado curado y Ceviche.",precio:19000},
  ]},
  { id:"nigiri", nombre:"Nigiri, Geisha & Sashimi", emoji:"🐟", desc:"Bocados premium", items:[
    {id:"n1",nombre:"Nigiri (6u.)",   desc:"Diferentes sabores sobre bocadito de arroz.",                precio:14000,
    opciones:[{id:"og1",nombre:"Elegí la variedad",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Sake (Salmón)",precio:14000},{id:"c2",nombre:"Ebi (Langostinos)",precio:14000},{id:"c3",nombre:"Tako (Pulpo)",precio:23000},{id:"c4",nombre:"Salmón Ahumado",precio:19000},{id:"c5",nombre:"Atún Rojo",precio:22000},{id:"c6",nombre:"Mixto (Salmón, Langostinos y Atún Rojo)",precio:19000}]}]},
    {id:"n2",nombre:"Geishas (6u.)",  desc:"Rolls sin arroz, varios sabores.",                           precio:16000,
    opciones:[{id:"og2",nombre:"Elegí la variante",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Sake (Salmón)",precio:17000},{id:"c2",nombre:"Ebi (Langostinos envueltos en salmón crudo)",precio:17000},{id:"c3",nombre:"Atún Rojo",precio:22000},{id:"c4",nombre:"Vegetariana",precio:16000},{id:"c5",nombre:"Mixta (Salmón, Langostinos y Atún Rojo)",precio:20000}]}]},
    {id:"n3",nombre:"Sashimi (15u.)", desc:"Cortes de Salmón crudo, Pulpo, Atún Rojo y/o Langostinos.", precio:50000,
    opciones:[{id:"og3",nombre:"Elegí la variedad",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Sake (Salmón)",precio:57000},{id:"c2",nombre:"Tako (Pulpo)",precio:72000},{id:"c3",nombre:"Ebi (Langostinos)",precio:50000},{id:"c4",nombre:"Atún Rojo",precio:67000},{id:"c5",nombre:"Mixto (Sake y Tako)",precio:65000},{id:"c6",nombre:"Mixto (Sake y Atún Rojo)",precio:61000}]}]},
  ]},
  { id:"combinados", nombre:"Combinados", emoji:"🎁", desc:"Combinados de Sushi", items:[
    {id:"c1",nombre:"Premium",      desc:"Nigiris de Salmón y Atún. Sashimi. Ceviche Roll. Pinku Ahumado. Supremo Roll.", precio:46000,
    opciones:[{id:"og4",nombre:"Elegí el tamaño",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"20 Unidades",precio:46000},{id:"c2",nombre:"30 Unidades",precio:73000},{id:"c3",nombre:"40 Unidades",precio:79000}]},{id:"og5",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES}]},
    {id:"c2",nombre:"Cocido+Crudo", desc:"Nigiris de Salmón y Langostinos, Philadelphia Roll, Ebi Philadelphia + 1 a elección.", precio:37000,
    opciones:[{id:"og6",nombre:"Elegí el tamaño",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"16 Unidades",precio:37000},{id:"c2",nombre:"30 Unidades",precio:64000},{id:"c3",nombre:"40 Unidades",precio:70000}]},{id:"og7",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES},{id:"og8",nombre:"Sabor de las piezas a elección",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Ginger",precio:0},{id:"c2",nombre:"Tuna",precio:0},{id:"c3",nombre:"Kanikama",precio:0}]}]},
    {id:"c3",nombre:"Todo Salmón",  desc:"Sashimi, Nigiris, Geishas, Philadelphia Roll, New York.", precio:41000,
    opciones:[{id:"og9",nombre:"Elegí el tamaño",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"15 Unidades",precio:41000},{id:"c2",nombre:"20 Unidades",precio:46000},{id:"c3",nombre:"30 Unidades",precio:68000},{id:"c4",nombre:"40 Unidades",precio:74000}]},{id:"og10",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES}]},
  ]},
  { id:"temaki", nombre:"Temaki y Chirashi", emoji:"🌮", desc:"Cono o ensalada", items:[
    {id:"tm1",nombre:"Temaki",  desc:"Sake: Salmón crudo, Philadelphia, Palta. / Ebi: Langostinos, Pepino, Palta.", precio:9500,
    opciones:[{id:"og11",nombre:"Elegí la variante",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Sake (Salmón, 2u.)",precio:20000},{id:"c2",nombre:"Ebi (Langostinos, 2u.)",precio:19000},{id:"c3",nombre:"Sake (Salmón, 1u.)",precio:10000},{id:"c4",nombre:"Ebi (Langostinos, 1u.)",precio:9500}]}]},
    {id:"tm2",nombre:"Poke Bowl",     desc:"Arroz, Atún rojo, Palta, Cebolla morada, Tomate, Pepino.", precio:48000},
    {id:"tm3",nombre:"Chirashi",      desc:"Arroz, Salmón ahumado, Salmón crudo, Kanikama, Langostinos, Tamagoyaki...", precio:44000},
    {id:"tm4",nombre:"Ensalada Sake", desc:"Arroz, Salmón, Palta y Queso Philadelphia.", precio:38000},
  ]},
  { id:"teppan", nombre:"Teppan", emoji:"🍳", desc:"Cocina a la plancha", items:[
    {id:"tp1",nombre:"Yakimeshi",       desc:"Arroz a la plancha con vegetales e ingredientes a elección.", precio:23000,
    opciones:[{id:"og12",nombre:"Elegí la variante",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Yakimeshi de Pollo",precio:25000},{id:"c2",nombre:"Yakimeshi de Pollo y Almendras",precio:27000},{id:"c3",nombre:"Yakimeshi de Cerdo",precio:25000},{id:"c4",nombre:"Yakimeshi de Lomo",precio:27000},{id:"c5",nombre:"Yakimeshi de Camarones",precio:30000},{id:"c6",nombre:"Yakimeshi de Salmón y Pesca Blanca",precio:32000},{id:"c7",nombre:"Yakimeshi Umi",precio:30000},{id:"c8",nombre:"Yakimeshi de Vegetales",precio:23000}]},{id:"og13",nombre:"Agregá ingredientes",tipo:"checkbox",obligatorio:false,choices:INGREDIENTES_WOK}]},
    {id:"tp2",nombre:"Salmón Teriyaki", desc:"Salmón a la plancha laqueado con teriyaki, arroz y vegetales.", precio:52000},
    {id:"tp3",nombre:"Oishi",           desc:"Langostinos rebozados en panko. Arroz yamani, verduras y hongos.", precio:38000},
    {id:"tp4",nombre:"Cerdo Tonkatsu",  desc:"Cerdo rebozado en panko, salsa tonkatsu y sésamo. Repollo y nabo.", precio:44000},
  ]},
  { id:"ceviche", nombre:"Ceviche", emoji:"🍋", desc:"", items:[
    {id:"cv1",nombre:"Ceviche", desc:"Pescado o marisco crudo marinado en jugo de lima, rocoto, cebolla morada y cilantro.", precio:42000},
  ]},
  { id:"wok", nombre:"Wok", emoji:"🥢", desc:"Platos al Wok", items:[
    {id:"w1",nombre:"Yakisoba",   desc:"Fideos soba salteados con vegetales e ingredientes a elección.", precio:23000,
    opciones:[{id:"og14",nombre:"Elegí la variante",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Yakisoba de Pollo",precio:25000},{id:"c2",nombre:"Yakisoba de Pollo y Almendras",precio:27000},{id:"c3",nombre:"Yakisoba de Cerdo",precio:0,disponible:false},{id:"c4",nombre:"Yakisoba de Lomo",precio:27000},{id:"c5",nombre:"Yakisoba de Camarones",precio:30000},{id:"c6",nombre:"Yakisoba de Pescado",precio:32000},{id:"c7",nombre:"Yakisoba Mizu",precio:30000},{id:"c8",nombre:"Yakisoba de Vegetales",precio:23000}]},{id:"og15",nombre:"Agregá ingredientes",tipo:"checkbox",obligatorio:false,choices:INGREDIENTES_WOK}]},
    {id:"w2",nombre:"Chop Suey", desc:"Vegetales salteados al wok con salsa de soja e ingredientes a elección.", precio:23000,
    opciones:[{id:"og16",nombre:"Elegí la variante",tipo:"radio",obligatorio:true,choices:[{id:"c1",nombre:"Chop Suey de Vegetales y Hongos",precio:25000},{id:"c2",nombre:"Chop Suey de Pollo",precio:25000},{id:"c3",nombre:"Chop Suey de Vegetales",precio:23000}]},{id:"og17",nombre:"Agregá ingredientes",tipo:"checkbox",obligatorio:false,choices:INGREDIENTES_WOK}]},
    {id:"w3",nombre:"Chap Chae", desc:"Fideos de arroz, lomo, pollo, vegetales, huevo y hongos salteados al wok.", precio:25000,
    opciones:[{id:"og18",nombre:"Agregá ingredientes",tipo:"checkbox",obligatorio:false,choices:INGREDIENTES_WOK}]},
  ]},
  { id:"aperitivos", nombre:"Aperitivos Calientes", emoji:"🔥", desc:"", items:[
    {id:"a1",nombre:"Ika Rabas",                        desc:"Aros fritos de Calamar.", precio:21000},
    {id:"a2",nombre:"Gyozas (5u.)",                     desc:"5 Empanadas de cerdo y vegetales a la plancha.", precio:8000,
    opciones:[{id:"og19",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES}]},
    {id:"a3",nombre:"Spring Rolls de Carne (2u.)",      desc:"2 Arrolladitos primavera de carne con Salsa agridulce.", precio:6000,
    opciones:[{id:"og20",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES}]},
    {id:"a4",nombre:"Spring Rolls Vegetarianos (2u.)",  desc:"2 Arrolladitos primavera vegetarianos con Salsa agridulce.", precio:6000,
    opciones:[{id:"og21",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES}]},
    {id:"a5",nombre:"Ebi Furai (9u.)",                  desc:"9 Langostinos apanados en Panko y Fritos.", precio:24000,
    opciones:[{id:"og22",nombre:"Salsas",tipo:"checkbox",obligatorio:false,choices:SALSAS_COMUNES}]},
    {id:"a6",nombre:"Ostras Frescas Flambée (5u.)",     desc:"5 Ostras frescas, estilo Acevichadas y Flambeadas.", precio:15000},
    {id:"a7",nombre:"Ostras Empanadas (5u.)",            desc:"5 Ostras empanadas en Panko, con Salsa de miel y Mostaza.", precio:15000},
  ]},
  { id:"vegetarianos", nombre:"Vegetarianos", emoji:"🥑", desc:"Sushi vegetariano", items:[
    {id:"v1",nombre:"Roll Vegetariano",     desc:"Arroz, Alga nori, Philadelphia, Pepino, Palta y Zanahoria.", precio:15000},
    {id:"v2",nombre:"Maki Vegetariano",     desc:"Alga Nori, Arroz, Palta, Pepino, Tomate, Cebolla morada y Tamago.", precio:16000},
    {id:"v3",nombre:"Geishas Vegetarianas", desc:"Berenjena grill, Tamago, Philadelphia, Palta, Pepino, Zanahoria y Ciboulette.", precio:16000},
  ]},
  { id:"salsas", nombre:"Salsas", emoji:"🫙", desc:"", items:[
    {id:"s1",nombre:"Soja Extra",         desc:"", precio:3000},
    {id:"s2",nombre:"Salsa Agridulce",    desc:"Para Spring Rolls.", precio:2000},
    {id:"s3",nombre:"Salsa Teriyaki",     desc:"A base de salsa de soja agridulce y Sake.", precio:3000},
    {id:"s4",nombre:"Salsa Buenos Aires", desc:"Soja, miel y semillas de sésamo.", precio:3000},
    {id:"s5",nombre:"Salsa Tonkatzu",     desc:"", precio:3000},
    {id:"s6",nombre:"Salsa Maracuyá",     desc:"", precio:3000},
  ]},
  { id:"adicionales", nombre:"Adicionales", emoji:"➕", desc:"", items:[
    {id:"ad1",nombre:"Wasabi extra",       desc:"", precio:4000},
    {id:"ad2",nombre:"Gari (Jengibre)",    desc:"Jengibre encurtido para limpiar paladar.", precio:4000},
    {id:"ad3",nombre:"Pepinos encurtidos", desc:"Pepinos encurtidos en sushizu.", precio:4000},
  ]},
  { id:"bebidas", nombre:"Bebidas", emoji:"🥤", desc:"", items:[
    {id:"be1",nombre:"Coca Cola (1,5L)",       desc:"",precio:6000},{id:"be2",nombre:"Coca Cola Zero (1,5L)",desc:"",precio:6000},
    {id:"be3",nombre:"Coca Cola (500ml)",       desc:"",precio:4000},{id:"be4",nombre:"Coca Cola Zero (500ml)",desc:"",precio:4000},
    {id:"be5",nombre:"Sprite (1L)",             desc:"",precio:6000},{id:"be6",nombre:"Sprite (500ml)",       desc:"",precio:4000},
    {id:"be7",nombre:"Agua Gasificada (500ml)", desc:"",precio:4000},{id:"be8",nombre:"Agua Sin Gas (500ml)", desc:"",precio:4000},
  ]},
  { id:"cervezas", nombre:"Cervezas", emoji:"🍺", desc:"Cervezas Goyeneche", items:[
    {id:"ce1", nombre:"Goyeneche APA (500ml)",       desc:"",precio:5000},{id:"ce2", nombre:"Goyeneche Blonde (500ml)",   desc:"",precio:5000},
    {id:"ce3", nombre:"Goyeneche Doble IPA (500ml)", desc:"",precio:7000},{id:"ce4", nombre:"Goyeneche Golden (500ml)",  desc:"",precio:4000},
    {id:"ce5", nombre:"Goyeneche Hazy (500ml)",      desc:"",precio:8000},{id:"ce6", nombre:"Goyeneche Honey (500ml)",   desc:"",precio:4000},
    {id:"ce7", nombre:"Goyeneche IPA (500ml)",        desc:"",precio:6000},{id:"ce8", nombre:"Goyeneche Neipa (500ml)",  desc:"",precio:7000},
    {id:"ce9", nombre:"Goyeneche Porter (500ml)",     desc:"",precio:5000},{id:"ce10",nombre:"Goyeneche Scottish (500ml)",desc:"",precio:5000},
    {id:"ce11",nombre:"Goyeneche Tripel (500ml)",     desc:"",precio:6000},
  ]},
  { id:"postres", nombre:"Postres", emoji:"🍫", desc:"", items:[
    {id:"po1",nombre:"Franui — Chocolate con frambuesa",desc:"",precio:10000},
    {id:"po2",nombre:"Franui — Chocolate de leche",     desc:"",precio:10000},
    {id:"po3",nombre:"Franui — Chocolate amargo",       desc:"",precio:10000},
  ]},
];

const fmt     = (n) => `$${Number(n).toLocaleString("es-AR")}`;
const genId   = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);
const timeAgo = (ts) => { const d=Math.floor((Date.now()-Number(ts))/1000);
  if (d<0) { const f=new Date(Number(ts)), hh=f.toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false});
    return fechaNegocio(f)===fechaNegocio() ? `para las ${hh}` : `para el ${f.toLocaleDateString("es-AR",{weekday:"short"})} ${f.getDate()}/${f.getMonth()+1} ${hh}`; }
  return d<60?`${d}s`:d<3600?`${Math.floor(d/60)}min`:`${Math.floor(d/3600)}h`; };

// Parse Argentine address into parts (handles La Plata/GBA formats)
const parseDireccion = (dir) => {
  if (!dir) return {calle:"", nro:"", entreCalle:"", barrio:""};
  // New structured format: calle|numero|barrio|entreCalle|piso
  if (dir.includes("|")) {
    const [calle, nro, barrio, entreCalle, piso] = dir.split("|");
    return {calle:calle||"", nro:nro||"", entreCalle:entreCalle||"", barrio:barrio||""};
  }
  dir = dir.trim().replace(/^[!%#@$,./]+/, "").trim();
  // CASE 1: Barrio privado / fincas / lotes — put everything in calle
  if (/\b(FINCA|ALTOS|LOTE|MZN|MZAN|MANZANA|MNA|UF|TORRE\d|RESERVA|CARMENCITO|VILLALOBOS|GREEN)\b/i.test(dir)) {
    return {calle:dir, nro:"", entreCalle:"", barrio:""};
  }
  // CASE 2: "X N NRO E/ A Y B  BARRIO" — most common La Plata format
  let m = dir.match(/^(.*?)\s+N(?:RO|°|º|\.?)?\s*(\d{3,5})\s+(?:E[/ ]|ENTRE)\s*(.+?)\s{2,}([\w][\w\s]*)$/i);
  if (m) return {calle:m[1].trim(), nro:m[2], entreCalle:m[3].trim(), barrio:m[4].trim()};
  // CASE 2b: "X N NRO E/ A Y B" without barrio
  m = dir.match(/^(.*?)\s+N(?:RO|°|º|\.?)?\s*(\d{3,5})\s+(?:E[/ ]|ENTRE)\s*(.+)$/i);
  if (m) return {calle:m[1].trim(), nro:m[2], entreCalle:m[3].trim(), barrio:""};
  // CASE 3: "X N NRO BARRIO" — no entre calles
  m = dir.match(/^(.*?)\s+N(?:RO|°|º|\.?)?\s*(\d{3,5})\s*(.*)$/i);
  if (m) return {calle:m[1].trim(), nro:m[2], entreCalle:"", barrio:m[3].trim()};
  // CASE 4: "NUM1 NUM2 BARRIO" — La Plata short "471 1470 City Bell"
  m = dir.match(/^(\d{1,4})\s+(\d{3,5})\s*(.*)$/);
  if (m) return {calle:m[1], nro:m[2], entreCalle:"", barrio:m[3].trim()};
  // CASE 5: "X E/ A Y B" — intersection, no house number
  m = dir.match(/^(.*?)\s+(?:E[/ ]|ENTRE|ESQ\.?)\s*(.+)$/i);
  if (m) return {calle:m[1].trim(), nro:"", entreCalle:m[2].trim(), barrio:""};
  // CASE 6: anything else — all in calle
  return {calle:dir, nro:"", entreCalle:"", barrio:""};
};





const ESTADOS = {
  pendiente_pago:{label:"Pend. pago", next:"nuevo",   nextLabel:"✓ Confirmar pago",      color:"#D97706", bg:"rgba(217,119,6,.1)",   ring:"#D97706"},
  nuevo:    {label:"Nuevo",      next:"preparando", nextLabel:"Empezar preparación",  color:"#CC1F1F", bg:"rgba(204,31,31,.1)",   ring:"#CC1F1F"},
  preparando:{label:"Preparando", next:"listo",      nextLabel:"Marcar como listo ✓",  color:"#D97706", bg:"rgba(217,119,6,.1)",   ring:"#D97706"},
  listo:     {label:"Listo ✓",   next:"entregado",  nextLabel:"Entregar / Despachar",  color:"#16A34A", bg:"rgba(22,163,74,.1)",   ring:"#16A34A"},
  entregado: {label:"Entregado",  next:null,         nextLabel:null,                    color:"#9CA3AF", bg:"rgba(156,163,175,.1)", ring:"#9CA3AF"},
};

const isOpen = (cfg=CONFIG) => {
  const now = new Date();
  const mins = now.getHours()*60 + now.getMinutes();
  const abre  = cfg.abreH*60  + cfg.abreM;
  const cierra= cfg.cierraH*60+ cfg.cierraM;
  return mins >= abre && mins < cierra;
};

// ¿Hay caja abierta ahora mismo? Devuelve "abierta" | "cerrada" | null.
// null = no se pudo determinar (red caída / error) → en ese caso NO se bloquea al cliente,
// porque si Supabase no responde el insert del pedido tampoco va a andar.
// Solo cuenta la caja del día de negocio actual. Una caja de otro día reabierta para corregir
// algo NO habilita pedidos de clientes (antes quedaba la web abierta todos los días).
const fetchCajaStatus = async () => {
  try {
    const hoy = fechaNegocio();
    const {data, error} = await supabase.from("caja")
      .select("fecha").eq("estado","abierta").limit(10);
    if (error) return null;
    const hayAbierta = (data||[]).some(c => c.fecha === hoy);
    return hayAbierta ? "abierta" : "cerrada";
  } catch { return null; }
};

const GS = () => (
  <style>{`
    @import url('https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@400;600;700;800;900&family=Barlow:wght@300;400;500;600;700&family=Jost:wght@400;500&display=swap');
    @import url('https://fonts.googleapis.com/css2?family=Cormorant+Garamond:wght@600&text=Shako%20Sushi&display=swap');
    @import url('https://fonts.googleapis.com/css2?family=Shippori+Mincho:wght@700&text=%E5%AF%BF%E5%8F%B8&display=swap');
    *{box-sizing:border-box;margin:0;padding:0;}
    :root{
      --red:#CC1F1F; --red-light:rgba(204,31,31,0.08); --red-border:rgba(204,31,31,0.25); --red-glow:rgba(204,31,31,0.2);
      --bg:#FFFFFF; --bg2:#F8F8F8; --surface:#FFFFFF; --surface2:#F3F3F3;
      --border:#E5E5E5; --border2:#D4D4D4;
      --text:#1A1A1A; --text2:#404040; --text3:#737373; --text4:#A3A3A3;
    }
    body,#root{background:var(--bg2);color:var(--text);font-family:'Barlow',sans-serif;min-height:100vh;}
    ::-webkit-scrollbar{width:3px;height:3px;}
    ::-webkit-scrollbar-track{background:var(--bg2);}
    ::-webkit-scrollbar-thumb{background:var(--border2);border-radius:2px;}
    .fade-in{animation:fadeIn .25s ease forwards;}
    .slide-up{animation:slideUp .35s cubic-bezier(.22,1,.36,1) forwards;}
    .scale-in{animation:scaleIn .3s cubic-bezier(.22,1,.36,1) forwards;}
    .pulse-new{animation:pulseNew 2s ease-in-out infinite;}
    @keyframes fadeIn{from{opacity:0}to{opacity:1}}
    @keyframes slideUp{from{transform:translateY(28px);opacity:0}to{transform:translateY(0);opacity:1}}
    @keyframes scaleIn{from{transform:scale(.93);opacity:0}to{transform:scale(1);opacity:1}}
    @keyframes pulseNew{0%,100%{box-shadow:0 0 0 0 rgba(204,31,31,.4)}60%{box-shadow:0 0 0 10px rgba(204,31,31,0)}}
    .btn{cursor:pointer;border:none;outline:none;transition:all .18s;font-family:'Barlow',sans-serif;}.btn:active{transform:scale(.95);}
    input,textarea{outline:none;border:none;background:transparent;color:var(--text);font-family:'Barlow',sans-serif;}
    input::placeholder,textarea::placeholder{color:var(--text4);}
    .upload-btn{cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;border:1.5px dashed var(--border2);border-radius:10px;background:transparent;color:var(--text3);font-size:13px;padding:10px;width:100%;transition:all .2s;font-family:'Barlow',sans-serif;}
    .upload-btn:hover{border-color:var(--red);color:var(--red);}
    .sh{font-family:'Barlow Condensed',sans-serif;font-weight:800;}
    /* Panel admin: tipografía sobria (sin la letra angosta de la web de clientes) */
    .adm .sh{font-family:'Barlow',sans-serif!important;font-weight:700!important;letter-spacing:-.01em;}
    .adm [style*="Barlow Condensed"]{font-family:'Barlow',sans-serif!important;}
    .leaflet-container { font-family: 'Barlow', sans-serif !important; }
    @media print {
      * { margin:0; padding:0; box-sizing:border-box; }
      body { background:#fff !important; }
      .no-print { display:none !important; }
      .ticket-print {
        display:block !important;
        font-family: 'Courier New', monospace;
        font-size: 11px;
        width: 72mm;
        max-width: 72mm;
        color: #000;
        background: #fff;
      }
      @page { margin: 2mm; size: 80mm auto; }
    }
    .ticket-print { display:none; }
    /* Encabezado del menú de clientes: foto de fondo (en celu la liviana, en compu la grande) y oscurecido */
    .cv-hero{position:relative;overflow:hidden;padding:26px 20px 20px;border-bottom:3px solid var(--red);background:#0E0E0E;}
    .cv-hero-foto{position:absolute;inset:0;background:url(/imgs/hero-shako-1200.webp) center 45%/cover no-repeat;}
    .cv-hero-velo{position:absolute;inset:0;background:linear-gradient(180deg,rgba(8,8,8,.42) 0%,rgba(8,8,8,.70) 55%,rgba(8,8,8,.92) 100%);}
    .cv-hero-txt{position:relative;}
    /* letras del encabezado: nombre en serifa elegante + sello rojo 寿司 ("sushi"), datos en letra fina */
    .cv-fila-nombre{display:flex;align-items:center;gap:10px;}
    .cv-nombre{font-family:'Cormorant Garamond',serif;font-weight:600;font-size:36px;letter-spacing:.02em;line-height:1;color:#fff;white-space:nowrap;text-shadow:0 2px 12px rgba(0,0,0,.5);}
    .cv-sello{font-family:'Shippori Mincho',serif;font-weight:700;background:var(--red);color:#fff;font-size:12px;line-height:1.05;padding:4px;border-radius:3px;writing-mode:vertical-rl;letter-spacing:.1em;box-shadow:0 2px 8px rgba(0,0,0,.35);flex-shrink:0;}
    .cv-raya{width:34px;height:2px;background:var(--red);margin:6px 0 8px;}
    .cv-dir{font-family:'Jost',sans-serif;font-weight:400;font-size:9.5px;letter-spacing:.1em;text-transform:uppercase;color:rgba(255,255,255,.8);display:flex;align-items:center;gap:6px;}
    .cv-estado{font-family:'Jost',sans-serif;}
    @media(max-width:380px){.cv-dir{letter-spacing:.04em;}}
    @media(max-width:350px){.cv-nombre{font-size:32px;}}
    @media(min-width:700px){.cv-dir{font-size:10.5px;letter-spacing:.26em;}}
    @media(min-width:900px){.cv-nombre{font-size:48px;}.cv-sello{font-size:13px;}}
    @media(min-width:700px){.cv-hero-foto{background-image:url(/imgs/hero-shako-2000.webp);}}
    @media(min-width:900px){
      .cv-hero{padding:40px 36px 30px;}
      .cv-hero-velo{background:linear-gradient(90deg,rgba(8,8,8,.90) 0%,rgba(8,8,8,.62) 45%,rgba(8,8,8,.30) 100%);}
    }
    /* Animaciones suaves (se apagan si el teléfono tiene "reducir movimiento") */
    @media (prefers-reduced-motion: no-preference){
      .cv-hero-foto{animation:cvZoom 16s cubic-bezier(.2,.6,.2,1) both;}
      .cv-entra{animation:cvEntra .8s cubic-bezier(.22,1,.36,1) both;}
      .cv-entra-2{animation-delay:.12s;} .cv-entra-3{animation-delay:.24s;}
      .cv-pulso{animation:cvPulso 2.2s ease-out infinite;}
      .cv-thumb{transition:transform .6s cubic-bezier(.22,1,.36,1);}
      .cv-card:hover .cv-thumb{transform:scale(1.07);}
      /* los productos aparecen al bajar; si el navegador no lo soporta, se ven normal */
      @supports (animation-timeline: view()){
        .cv-card{animation:cvAparece linear both;animation-timeline:view();animation-range:entry 0% entry 35%;}
      }
    }
    @keyframes cvZoom{from{transform:scale(1.12)}to{transform:scale(1)}}
    @keyframes cvEntra{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
    @keyframes cvPulso{0%{box-shadow:0 0 0 0 rgba(74,222,128,.55)}70%{box-shadow:0 0 0 8px rgba(74,222,128,0)}100%{box-shadow:0 0 0 0 rgba(74,222,128,0)}}
    @keyframes cvAparece{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
    .cv-cart-panel{display:none;}
    .cv-menu-panel{padding-bottom:90px;}
    @media(min-width:900px){
      .cv-root{width:100%!important;max-width:100%!important;margin:0!important;display:flex!important;flex-direction:row;align-items:flex-start;min-height:100vh;}
      .cv-menu-panel{flex:1;min-width:0;padding-bottom:60px;}
      .cv-cart-panel{width:420px;flex-shrink:0;position:sticky;top:0;height:100vh;overflow-y:auto;border-left:1px solid var(--border);background:#fff;padding:28px 24px;display:flex!important;flex-direction:column;box-shadow:-4px 0 24px rgba(0,0,0,.04);}
      .cv-bottom-cart{display:none!important;}
      .cv-checkout-root{max-width:900px!important;margin:0 auto!important;}
    }
  `}</style>
);

const Card  = ({children, style={}}) => (
  <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14,boxShadow:"0 1px 4px rgba(0,0,0,.04)",...style}}>{children}</div>
);
// muted = estilo sobrio del panel admin (gris); sin muted = rojo de la web de clientes
const Label = ({children, muted}) => (
  <div style={{fontSize:11,fontWeight:700,color:muted?"var(--text3)":"var(--red)",letterSpacing:muted?1.5:2,marginBottom:12,fontFamily:"'Barlow Condensed',sans-serif",display:"flex",alignItems:"center",gap:6}}>{children}</div>
);

// ── Íconos de línea (trazos de Lucide, licencia ISC) — reemplazan a los emojis del panel ──
const ICON_PATHS = {
  efectivo:  ["M2 6h20v12H2z","M12 12m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0","M6 12h.01M18 12h.01"],
  transferencia: ["M8 3 4 7l4 4","M4 7h16","m16 21 4-4-4-4","M20 17H4"],
  tarjeta:   ["M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z","M2 10h20"],
  mixto:     ["m18 14 4 4-4 4","m18 2 4 4-4 4","M2 18h1.4c1.3 0 2.5-.6 3.3-1.7l6.1-8.6c.7-1.1 2-1.7 3.3-1.7H22","M2 6h1.9c1.5 0 2.9.9 3.6 2.2","M22 18h-5.9c-1.3 0-2.6-.7-3.3-1.8l-.5-.8"],
  delivery:  ["M5.5 17.5m-3.5 0a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0","M18.5 17.5m-3.5 0a3.5 3.5 0 1 0 7 0a3.5 3.5 0 1 0-7 0","M15 5m-1 0a1 1 0 1 0 2 0a1 1 0 1 0-2 0","M12 17.5V14l-3-3 4-3 2 3h2"],
  retiro:    ["M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z","M3 6h18","M16 10a4 4 0 0 1-8 0"],
  mesa:      ["M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2","M7 2v20","M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3Zm0 0v7"],
  imprimir:  ["M6 9V2h12v7","M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2","M6 14h12v8H6z"],
  editar:    ["M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z","m15 5 4 4"],
  borrar:    ["M3 6h18","M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6","M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2"],
  telefono:  ["M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"],
  nota:      ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  alerta:    ["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z","M12 9v4","M12 17h.01"],
  reloj:     ["M12 12m-10 0a10 10 0 1 0 20 0a10 10 0 1 0-20 0","M12 6v6l4 2"],
  buscar:    ["M11 11m-8 0a8 8 0 1 0 16 0a8 8 0 1 0-16 0","m21 21-4.3-4.3"],
  premio:    ["M12 8m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0","M15.477 12.89 17 22l-5-3-5 3 1.523-9.11"],
  grafico:   ["M3 3v18h18","M18 17V9","M13 17V5","M8 17v-3"],
  subir:     ["M22 7 13.5 15.5 8.5 10.5 2 17","M16 7h6v6"],
  candado:   ["M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z","M7 11V7a5 5 0 0 1 9.9-1"],
  usuario:   ["M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2","M12 7m-4 0a4 4 0 1 0 8 0a4 4 0 1 0-8 0"],
  imagen:    ["M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z","M9 9m-2 0a2 2 0 1 0 4 0a2 2 0 1 0-4 0","m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"],
  cargar:    ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4","M17 8l-5-5-5 5","M12 3v12"],
  balanza:   ["m16 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z","m2 16 3-8 3 8c-.87.65-1.92 1-3 1s-2.13-.35-3-1Z","M7 21h10","M12 3v18","M3 7h2c2 0 5-1 7-2 2 1 5 2 7 2h2"],
  prohibido: ["M12 12m-10 0a10 10 0 1 0 20 0a10 10 0 1 0-20 0","m4.9 4.9 14.2 14.2"],
  web:       ["M12 12m-10 0a10 10 0 1 0 20 0a10 10 0 1 0-20 0","M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20","M2 12h20"],
  etiqueta:  ["M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z","M7.5 7.5h.01"],
  caja:      ["M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1","M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"],
  pedidos:   ["M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z","M8 8h8","M8 12h8","M8 16h5"],
  nuevo:     ["M12 12m-10 0a10 10 0 1 0 20 0a10 10 0 1 0-20 0","M8 12h8","M12 8v8"],
  menu:      ["M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z","M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"],
  config:    ["M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z","M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0"],
  salir:     ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4","m16 17 5-5-5-5","M21 12H9"],
  check:     ["M20 6 9 17l-5-5"],
  flecha:    ["M5 12h14","m12 5 7 7-7 7"],
  archivo:   ["M22 12h-6l-2 3h-4l-2-3H2","M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"],
  moto:      ["M5 17m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0","M19 17m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0","M7.5 14h5l4-4H13l-2-3H8","M16 10l3 7"],
  refrescar: ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8","M21 3v5h-5","M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16","M8 16H3v5"],
};
const Icon = ({name, size=16, color="currentColor", stroke=2, style={}}) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round"
    style={{flexShrink:0,display:"inline-block",verticalAlign:"middle",...style}} aria-hidden="true">
    {(ICON_PATHS[name]||[]).map((d,i)=><path key={i} d={d}/>)}
  </svg>
);
// Medios de pago y tipos de pedido: un solo lugar para nombre, ícono y color
const PAGO_INFO = {
  efectivo:      {label:"Efectivo",      icon:"efectivo",      color:"#15803D"},
  transferencia: {label:"Transferencia", icon:"transferencia", color:"#B45309"},
  tarjeta:       {label:"Tarjeta",       icon:"tarjeta",       color:"#1D4ED8"},
  mixto:         {label:"Mixto",         icon:"mixto",         color:"#7E22CE"},
};
const PagoTag = ({pago, size=12, showLabel=true}) => {
  const p = PAGO_INFO[pago]; if (!p) return null;
  return <span style={{display:"inline-flex",alignItems:"center",gap:4,color:p.color,fontWeight:600}}><Icon name={p.icon} size={size} color={p.color}/>{showLabel&&p.label}</span>;
};
// Reparte un pago con varios medios entre varios pedidos (ej: los de una mesa), sin redondeos:
// llena cada pedido con lo que queda de cada medio. Devuelve {id, pago, pago_detalle} por pedido.
const repartirPago = (ords, detalle) => {
  const resto = detalle.map(d => ({ metodo: d.metodo, monto: Number(d.monto) }));
  return ords.map(o => {
    let falta = Number(o.total || 0); const det = [];
    for (const r of resto) {
      if (falta <= 0) break;
      const toma = Math.min(falta, r.monto);
      if (toma > 0) { det.push({ metodo: r.metodo, monto: toma }); r.monto -= toma; falta -= toma; }
    }
    if (det.length <= 1) return { id: o.id, pago: det[0]?.metodo || resto[0]?.metodo || "efectivo", pago_detalle: null };
    return { id: o.id, pago: "mixto", pago_detalle: det };
  });
};
// ── Descuentos ──
// Regla guardada en el pedido como texto: "10%" o "$5000"
const reglaTexto = (r) => r.tipo === "porcentaje" ? `${Number(r.valor)}%` : `$${Number(r.valor)}`;
const parseRegla = (t) => !t ? null : String(t).endsWith("%") ? { tipo: "porcentaje", valor: Number(String(t).slice(0, -1)) } : { tipo: "monto", valor: Number(String(t).replace("$", "")) };
// Precio del pedido antes del descuento
const totalSinDescuento = (o) => Number(o.total || 0) + Number(o.descuento || 0);
// Reparte un descuento entre varios pedidos (los de una mesa) según lo que vale cada uno, en pesos enteros.
// Devuelve el monto total descontado y, por pedido, {id, total, descuento, descuento_regla}. Valor 0 = quitar descuento.
const calcularDescuento = (ords, regla) => {
  const bases = ords.map(totalSinDescuento);
  const baseTotal = bases.reduce((s, b) => s + b, 0);
  let monto = regla.tipo === "porcentaje" ? Math.round(baseTotal * Number(regla.valor) / 100) : Number(regla.valor);
  monto = Math.max(0, Math.min(baseTotal, Math.round(monto || 0)));
  let asignado = 0;
  const cambios = ords.map((o, i) => {
    let d = i === ords.length - 1 ? monto - asignado : (baseTotal ? Math.round(monto * bases[i] / baseTotal) : 0);
    d = Math.max(0, Math.min(bases[i], d));
    asignado += d;
    return { id: o.id, total: bases[i] - d, descuento: d || null, descuento_regla: monto > 0 ? reglaTexto(regla) : null };
  });
  return { baseTotal, monto, cambios };
};

// Formulario para cobrar con varios medios: solo deja confirmar cuando la suma da justo el total
const PagoMixtoForm = ({ total, inicial = {}, onConfirm, onCancel, textoConfirmar = "Guardar" }) => {
  const [montos, setMontos] = useState({ efectivo: "", transferencia: "", tarjeta: "", ...inicial });
  const suma = ["efectivo","transferencia","tarjeta"].reduce((s,k) => s + (Number(montos[k]) || 0), 0);
  const falta = Number(total) - suma;
  const ok = suma > 0 && falta === 0;
  const fmtL = (n) => `$${Number(n||0).toLocaleString("es-AR")}`;
  return (
    <div style={{background:"var(--bg2)",border:"1px solid var(--border2)",borderRadius:10,padding:12}}>
      <div style={{fontSize:11,color:"var(--text3)",fontWeight:700,letterSpacing:.5,marginBottom:8}}>PAGO CON VARIOS MEDIOS</div>
      {["efectivo","transferencia","tarjeta"].map(k => (
        <div key={k} style={{display:"flex",alignItems:"center",gap:8,marginBottom:6}}>
          <span style={{fontSize:13,width:120}}><PagoTag pago={k} size={14}/></span>
          <input type="number" min="0" inputMode="numeric" value={montos[k]} placeholder="$ 0" aria-label={PAGO_INFO[k].label}
            onChange={e => setMontos(p => ({ ...p, [k]: e.target.value }))}
            style={{flex:1,minWidth:0,padding:"8px 10px",borderRadius:8,border:"1px solid var(--border)",fontSize:16,fontWeight:600,background:"var(--surface)",color:"var(--text)"}}/>
          {falta > 0 && !montos[k] && (
            <button className="btn" onClick={() => setMontos(p => ({ ...p, [k]: String(falta) }))}
              style={{padding:"7px 8px",borderRadius:7,border:"1px solid var(--border2)",background:"var(--surface)",fontSize:11,fontWeight:600,color:"var(--text2)",whiteSpace:"nowrap"}}>Resto</button>
          )}
        </div>
      ))}
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0 2px",borderTop:"1px solid var(--border)",marginTop:4,fontSize:12}}>
        <span style={{color:"var(--text3)"}}>Total: <strong style={{color:"var(--text)"}}>{fmtL(total)}</strong></span>
        <span style={{fontWeight:700,color:falta===0?"#15803D":"#DC2626"}}>
          {falta === 0 ? "Suma justa" : falta > 0 ? `Faltan ${fmtL(falta)}` : `Sobran ${fmtL(-falta)}`}
        </span>
      </div>
      <div style={{display:"flex",gap:6,marginTop:8}}>
        <button className="btn" onClick={onCancel}
          style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:13,fontWeight:600,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)"}}>Cancelar</button>
        <button className="btn" disabled={!ok}
          onClick={() => onConfirm(["efectivo","transferencia","tarjeta"].filter(k => Number(montos[k]) > 0).map(k => ({ metodo: k, monto: Number(montos[k]) })))}
          style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:13,fontWeight:600,background:"#18181B",border:"none",color:"#fff",opacity:ok?1:.4}}>{textoConfirmar}</button>
      </div>
    </div>
  );
};

// Pastilla neutra con ícono (Delivery, Retiro, Mesa, repartidor...)
const Tag = ({icon, children, color="var(--text2)", bg="var(--surface2)"}) => (
  <span style={{display:"inline-flex",alignItems:"center",gap:4,fontSize:11,fontWeight:600,color,background:bg,padding:"3px 8px",borderRadius:6,whiteSpace:"nowrap"}}>
    {icon&&<Icon name={icon} size={12} color={color}/>}{children}
  </span>
);

// Load QZ Tray script
if (typeof window !== "undefined" && !window._qzLoaded) {
  window._qzLoaded = true;
  const s = document.createElement("script");
  s.src = "https://cdn.jsdelivr.net/npm/qz-tray@2.2.4/qz-tray.js";
  document.head.appendChild(s);
}

export default function App() {
  const isAdmin = window.location.pathname === "/admin";
  const [menu,       setMenu]       = useState(MENU_DEFAULT);
  const menuLoaded = useRef(false);
  const [cajaStatus, setCajaStatus] = useState(null); // null=loading, 'abierta', 'cerrada'
  const [appConfig,  setAppConfig]  = useState({...CONFIG});

  const saveAppConfig = async (cfg) => {
    setAppConfig(cfg);
    supabase.from("menu_config").upsert({id:2, data:cfg}).then(()=>{});
  };

  useEffect(() => {
    supabase.from("menu_config").select("data").eq("id",2).maybeSingle()
      .then(({data}) => { if (data?.data) setAppConfig(prev=>({...prev,...data.data})); });

    supabase.from("menu_config").select("data").eq("id",1).maybeSingle()
      .then(({data}) => {
        if (!data?.data) { menuLoaded.current = true; return; }
        // Merge opciones from MENU_DEFAULT: if a stored item is missing option groups that
        // MENU_DEFAULT defines (by group id), add them — handles when code adds new groups
        // without requiring a manual menu resave in the admin panel.
        try {
          const defById = {};
          MENU_DEFAULT.forEach(cat => (cat.items||[]).forEach(it => { defById[it.id] = it; }));
          const merged = data.data.map(cat => ({
            ...cat,
            items: (cat.items||[]).map(item => {
              const def = defById[item.id];
              if (!def?.opciones?.length) return item;
              if (!item.opciones?.length) return {...item, opciones: def.opciones};
              const existingIds = new Set(item.opciones.map(g=>g.id));
              const missing = def.opciones.filter(g=>!existingIds.has(g.id));
              return missing.length ? {...item, opciones:[...item.opciones,...missing]} : item;
            })
          }));
          setMenu(merged);
        } catch (err) {
          // Defensive fallback: if merge fails for any reason, use raw stored menu so the
          // user never loses their custom menu and edits don't overwrite it with the default.
          console.error("Error merging menu, using raw stored menu:", err);
          setMenu(data.data);
        }
        menuLoaded.current = true;
      })
      .catch((err) => {
        // Don't mark menuLoaded if fetch failed, to prevent overwriting Supabase with the default
        console.error("Error loading menu from Supabase:", err);
      });
    // Check caja status - initial load
    const checkCaja = () => {
      fetchCajaStatus().then(st => { if (st) setCajaStatus(st); }); // null = error → conservar último estado conocido
    };
    checkCaja();
    // Poll de respaldo cada 2 min. Los cambios reales llegan por realtime; esto sólo cubre
    // el caso de que se caiga el websocket (y a 30s multiplicaba el egress por cada cliente).
    const iv = setInterval(checkCaja, 120000);
    // Al volver a la pestaña, revalidar (el móvil suspende timers y sockets en background)
    const onVis = () => { if (document.visibilityState === "visible") checkCaja(); };
    document.addEventListener("visibilitychange", onVis);
    // Also realtime
    const ch = supabase.channel("caja-status")
      .on("postgres_changes", {event:"*", schema:"public", table:"caja"}, checkCaja)
      .subscribe();
    return () => {
      clearInterval(iv);
      document.removeEventListener("visibilitychange", onVis);
      supabase.removeChannel(ch);
    };
  }, []);

  const saveMenu = async (m) => {
    if (!menuLoaded.current) return; // prevent saving default menu before Supabase loads
    setMenu(m);
    supabase.from("menu_config").upsert({id:1, data:m}).then(()=>{});
  };

  return (
    <>
      <GS/>
      {isAdmin
        ? <AdminLogin menu={menu} saveMenu={saveMenu} appConfig={appConfig} saveAppConfig={saveAppConfig} />
        : <CustomerView menu={menu} cajaStatus={cajaStatus} appConfig={appConfig}/>}
    </>
  );
}

function AdminLogin({ menu, saveMenu, appConfig, saveAppConfig }) {
  const [authed,  setAuthed]  = useState(false);
  const [pin,     setPin]     = useState("");
  const [pinErr,  setPinErr]  = useState(false);
  const [shake,   setShake]   = useState(false);

  const submitPin = () => {
    if (pin === CONFIG.adminPin) {
      setAuthed(true);
    } else {
      setPinErr(true);
      setShake(true);
      setPin("");
      setTimeout(() => { setPinErr(false); setShake(false); }, 700);
    }
  };

  if (authed) return <AdminView onExit={()=>{ window.location.href="/"; }} menu={menu} saveMenu={saveMenu} appConfig={appConfig} saveAppConfig={saveAppConfig} />;

  return (
    <div style={{minHeight:"100vh",display:"flex",alignItems:"center",justifyContent:"center",background:"var(--bg2)"}}>
      <div className="scale-in" style={{background:"#fff",borderRadius:24,padding:40,width:320,textAlign:"center",boxShadow:"0 20px 60px rgba(0,0,0,.1)",border:"1px solid var(--border)"}}>
        <img src={LOGO_SRC} alt="Shako Sushi" style={{width:80,height:80,borderRadius:"50%",objectFit:"cover",marginBottom:20,boxShadow:"0 4px 16px var(--red-glow)"}}/>
        <div className="sh" style={{fontSize:24,color:"var(--text)",marginBottom:4}}>Panel de Cocina</div>
        <div style={{fontSize:13,color:"var(--text3)",marginBottom:28}}>Ingresá tu PIN para continuar</div>
        <input
          type="password"
          inputMode="numeric"
          maxLength={6}
          value={pin}
          onChange={e=>setPin(e.target.value)}
          onKeyDown={e=>e.key==="Enter"&&submitPin()}
          autoFocus
          placeholder="• • • • • •"
          style={{
            width:"100%",padding:"16px 18px",
            background:pinErr?"rgba(204,31,31,.05)":"var(--bg2)",
            border:`2px solid ${pinErr?"var(--red)":"var(--border)"}`,
            borderRadius:14,fontSize:28,letterSpacing:12,textAlign:"center",
            marginBottom:14,transition:"all .2s",
            animation:shake?"shake .3s":"none",
            outline:"none",color:"var(--text)",fontFamily:"monospace"
          }}
        />
        {pinErr&&<div style={{fontSize:12,color:"var(--red)",marginBottom:10,fontWeight:600}}>PIN incorrecto</div>}
        <button
          className="btn"
          onClick={submitPin}
          style={{width:"100%",padding:"14px 0",background:"var(--red)",borderRadius:14,color:"#fff",fontSize:16,fontWeight:800,boxShadow:"0 6px 20px var(--red-glow)",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}
        >
          INGRESAR
        </button>
        <style>{`@keyframes shake{0%,100%{transform:translateX(0)}25%{transform:translateX(-8px)}75%{transform:translateX(8px)}}`}</style>
      </div>
    </div>
  );
}

// ── Helpers para opciones ─────────────────────────────────────────────────
const calcOpcionesPrice = (item, selecciones) => {
  if (!item.opciones?.length) return item.precio;
  // Check if there's any radio (obligatorio) group — that sets the base price
  const hasRadioBase = item.opciones.some(g => g.tipo === "radio" && g.obligatorio);
  let base = hasRadioBase ? 0 : item.precio; // if no obligatorio radio, use item.precio as base
  let extras = 0;
  (item.opciones||[]).forEach(grupo => {
    const sel = selecciones?.find(s => s.grupoId === grupo.id);
    if (!sel || !sel.choiceIds.length) return;
    if (grupo.tipo === "radio" && grupo.obligatorio) {
      const choice = grupo.choices.find(c => c.id === sel.choiceIds[0]);
      if (choice) base += choice.precio; // obligatorio radio contributes to base (additive for multiple groups)
    } else {
      sel.choiceIds.forEach(cid => {
        const choice = grupo.choices.find(c => c.id === cid);
        if (choice) extras += choice.precio;
      });
    }
  });
  return base + extras;
};

const getCartKey = (item, selecciones) => {
  if (!item.opciones?.length) return item.id;
  return item.id + "|" + (selecciones||[]).map(s=>s.grupoId+":"+s.choiceIds.join(",")).join("|");
};

const seleccionesLabel = (item, selecciones) => {
  if (!selecciones?.length) return "";
  const parts = [];
  item.opciones?.forEach(grupo => {
    const sel = selecciones.find(s=>s.grupoId===grupo.id);
    if (!sel || !sel.choiceIds.length) return;
    const names = sel.choiceIds.map(cid => grupo.choices.find(c=>c.id===cid)?.nombre).filter(Boolean);
    if (names.length) parts.push(names.join(", "));
  });
  return parts.join(" · ");
};

// Igual que seleccionesLabel pero devuelve un array (una línea por grupo) para tickets
const seleccionesLines = (item, selecciones) => {
  if (!selecciones?.length) return [];
  const lines = [];
  item.opciones?.forEach(grupo => {
    const sel = selecciones.find(s=>s.grupoId===grupo.id);
    if (!sel || !sel.choiceIds.length) return;
    const names = sel.choiceIds.map(cid => grupo.choices.find(c=>c.id===cid)?.nombre).filter(Boolean);
    if (names.length) lines.push(names.join(", "));
  });
  return lines;
};


// ── Zonas de envío con polígonos exactos del KMZ ─────────────────────────
const ZONAS_ENVIO = [
  {nombre:"abril", grupo:1, precio:4000, coords:[[-34.7998116,-58.1614657],[-34.8068593,-58.170907],[-34.823419,-58.1510801],[-34.8155271,-58.1418963]]},
  {nombre:"hudson park", grupo:1, precio:4000, coords:[[-34.8068593,-58.170907],[-34.8098711,-58.1747966],[-34.8199479,-58.1626945],[-34.8170589,-58.1587463]]},
  {nombre:"green ville", grupo:1, precio:4000, coords:[[-34.8008054,-58.1596622],[-34.8041884,-58.1554565],[-34.8010521,-58.1512078],[-34.8061969,-58.1442985],[-34.8024264,-58.1387624],[-34.7943211,-58.1509074]]},
  {nombre:"san juan chico", grupo:1, precio:4000, coords:[[-34.8061501,-58.1530532],[-34.8099204,-58.1485471],[-34.8065729,-58.1443414],[-34.8029434,-58.1488046]]},
  {nombre:"acacias", grupo:1, precio:4000, coords:[[-34.7910417,-58.1564877],[-34.79587,-58.1599209],[-34.7963634,-58.1593201],[-34.7924162,-58.1541703]]},
  {nombre:"ombues", grupo:1, precio:4000, coords:[[-34.8003106,-58.1682409],[-34.8016145,-58.1665672],[-34.7954474,-58.1605161],[-34.7946016,-58.1615032]]},
  {nombre:"altos de hudson 1", grupo:1, precio:4000, coords:[[-34.8024691,-58.1709874],[-34.8042663,-58.1688417],[-34.8023987,-58.1665242],[-34.8006719,-58.16867]]},
  {nombre:"altos de hudson 2", grupo:1, precio:4000, coords:[[-34.8043281,-58.173917],[-34.8069709,-58.1772644],[-34.8090498,-58.174904],[-34.8062661,-58.1714279]]},
  {nombre:"hudson chico", grupo:1, precio:4000, coords:[[-34.794787,-58.1483042],[-34.797254,-58.1442701],[-34.7958795,-58.1426822],[-34.7930954,-58.1466305]]},
  {nombre:"la portenia", grupo:1, precio:4000, coords:[[-34.7987832,-58.1615906],[-34.8005452,-58.1599598],[-34.794378,-58.1513767],[-34.7925101,-58.1538658]]},
  {nombre:"pueblo nuevo", grupo:1, precio:4000, coords:[[-34.7897788,-58.1558819],[-34.7947165,-58.1486045],[-34.7930249,-58.1469308],[-34.7956996,-58.1424923],[-34.7971835,-58.1445704],[-34.7984837,-58.1427069],[-34.7935146,-58.1375143],[-34.784492,-58.1512041]]},
  {nombre:"hudson", grupo:1, precio:4000, coords:[[-34.8065668,-58.1774498],[-34.7904618,-58.1574083],[-34.7830955,-58.169725],[-34.7932108,-58.1800247],[-34.7985675,-58.1729008],[-34.8044877,-58.1801964]]},
  {nombre:"platanos", grupo:1, precio:4000, coords:[[-34.783089,-58.1702389],[-34.7817496,-58.1683077],[-34.7780838,-58.1746163],[-34.7720912,-58.182899],[-34.7779076,-58.1873192],[-34.7853448,-58.1863322],[-34.7913717,-58.1787362]]},
  {nombre:"carmencito", grupo:2, precio:5000, coords:[[-34.8149144,-58.1801476],[-34.8195651,-58.1740536],[-34.8153372,-58.168818],[-34.810334,-58.1746544]]},
  {nombre:"barrancas de iraola", grupo:2, precio:5000, coords:[[-34.8224949,-58.1877339],[-34.8159066,-58.1792796],[-34.8149144,-58.1801476],[-34.8209448,-58.1878627]]},
  {nombre:"fincas de iraola 2", grupo:2, precio:5000, coords:[[-34.8248364,-58.1845153],[-34.8183892,-58.1763184],[-34.8159066,-58.1792796],[-34.8227226,-58.187691]]},
  {nombre:"fincas de iraola 1", grupo:2, precio:5000, coords:[[-34.8252944,-58.1838715],[-34.827232,-58.1810391],[-34.8212782,-58.1730998],[-34.8189529,-58.1756318]]},
  {nombre:"fincas de hudson", grupo:2, precio:5000, coords:[[-34.8200803,-58.1634438],[-34.82385,-58.1686366],[-34.8268445,-58.1650746],[-34.8232863,-58.1591523]]},
  {nombre:"maritimo", grupo:2, precio:5000, coords:[[-34.8092835,-58.1751626],[-34.7988883,-58.1879943],[-34.8125956,-58.2044309],[-34.8210162,-58.1905263]]},
  {nombre:"la reserva", grupo:2, precio:5000, coords:[[-34.8009838,-58.1398886],[-34.80486,-58.1343526],[-34.8023933,-58.1327647],[-34.7989398,-58.1378716]]},
  {nombre:"el carmen", grupo:3, precio:6000, coords:[[-34.8275072,-58.1803771],[-34.8294095,-58.1772872],[-34.8197919,-58.163683],[-34.8157754,-58.1683608],[-34.8199328,-58.1739398],[-34.8213068,-58.1723519]]},
  {nombre:"village del parque", grupo:3, precio:6000, coords:[[-34.833909,-58.16998],[-34.8360225,-58.1666326],[-34.8311614,-58.1608819],[-34.8286603,-58.1640148]]},
  {nombre:"barrio san juan", grupo:3, precio:6000, coords:[[-34.8371338,-58.1662905],[-34.8385075,-58.1680929],[-34.8429456,-58.15436],[-34.8387189,-58.1481373],[-34.8347738,-58.1532442],[-34.8394938,-58.161956]]},
  {nombre:"gutierrez", grupo:3, precio:6000, coords:[[-34.8227888,-58.1891603],[-34.8315959,-58.1915206],[-34.8385,-58.1711787],[-34.836457,-58.1670589]]},
  {nombre:"golondrinas", grupo:3, precio:6000, coords:[[-34.7765249,-58.1613324],[-34.7811073,-58.1663106],[-34.7853722,-58.1601737],[-34.7803671,-58.1555818]]},
  {nombre:"puerto nizuk", grupo:3, precio:6000, coords:[[-34.7795211,-58.152406],[-34.7509648,-58.1216357],[-34.7496248,-58.1391452],[-34.7720481,-58.1631349]]},
  {nombre:"magallanes", grupo:3, precio:6000, coords:[[-34.7761815,-58.1467772],[-34.7819975,-58.1391383],[-34.7784374,-58.1349326],[-34.7729031,-58.1430007]]},
  {nombre:"villalobos", grupo:3, precio:6000, coords:[[-34.774954,-58.138949],[-34.7679388,-58.1307093],[-34.7650832,-58.1344429],[-34.7721692,-58.1427256]]},
  {nombre:"gaboto", grupo:3, precio:6000, coords:[[-34.7751303,-58.1385199],[-34.7778093,-58.1345288],[-34.7709706,-58.1266752],[-34.7682209,-58.1304947]]},
  {nombre:"ranelagh", grupo:3, precio:6000, coords:[[-34.8100679,-58.2043894],[-34.7923073,-58.1820734],[-34.7875141,-58.1860216],[-34.7769398,-58.1923731],[-34.7968183,-58.2303102]]},
];

// Point-in-polygon (ray casting)
const puntoDentroDeZona = (lat, lng, coords) => {
  let inside = false;
  for (let i = 0, j = coords.length - 1; i < coords.length; j = i++) {
    const [yi, xi] = coords[i];
    const [yj, xj] = coords[j];
    if (((yi > lat) !== (yj > lat)) && (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
};

const detectarZona = (lat, lng) => {
  for (const zona of ZONAS_ENVIO) {
    if (puntoDentroDeZona(lat, lng, zona.coords)) return zona;
  }
  return null;
};

/* ══ MAP PICKER ════════════════════════════════════════════════ */
function MapPicker({ onSelect, onClose }) {
  const mapRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const markerRef = useRef(null);
  const [addr, setAddr] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    // Load Leaflet dynamically
    if (!window.L) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
      document.head.appendChild(link);
      const script = document.createElement("script");
      script.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
      script.onload = () => initMap();
      document.head.appendChild(script);
    } else {
      initMap();
    }
    return () => { mapInstanceRef.current?.remove(); };
  }, []);

  const initMap = () => {
    if (!mapRef.current || mapInstanceRef.current) return;
    const map = window.L.map(mapRef.current, { zoomControl: true }).setView([-34.7963, -58.1760], 14);
    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: "© OpenStreetMap"
    }).addTo(map);
    mapInstanceRef.current = map;

    // Try to get user location
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(pos => {
        map.setView([pos.coords.latitude, pos.coords.longitude], 16);
      }, () => {});
    }

    map.on("click", async (e) => {
      const { lat, lng } = e.latlng;
      if (markerRef.current) markerRef.current.remove();
      const zona = detectarZona(lat, lng);
      const icon = window.L.divIcon({
        html: `<div style="background:${zona?"#CC1F1F":"#6B7280"};width:20px;height:20px;border-radius:50% 50% 50% 0;transform:rotate(-45deg);border:3px solid #fff;box-shadow:0 2px 8px rgba(0,0,0,.3)"></div>`,
        iconSize: [20, 20], iconAnchor: [10, 20]
      });
      markerRef.current = window.L.marker([lat, lng], { icon }).addTo(map);
      setLoading(true);
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 5000); // 5s timeout
        const res = await fetch(`https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lng}&format=json&accept-language=es`, {signal: controller.signal});
        clearTimeout(timeout);
        const data = await res.json();
        const a = data.address || {};
        const calle = a.road || a.pedestrian || a.footway || "";
        const numero = a.house_number || "";
        const barrio = a.neighbourhood || a.suburb || a.city_district || a.town || a.city || "";
        setAddr({ calle, numero, barrio, lat, lng, zona, nominatimOk: true });
      } catch(e) {
        // Nominatim failed or timed out — let user fill manually
        setAddr({ calle:"", numero:"", barrio:"", lat, lng, zona, nominatimOk: false });
      }
      setLoading(false);
    });
  };

  return (
    <div style={{position:"fixed",inset:0,zIndex:300,display:"flex",flexDirection:"column",background:"#000"}}>
      {/* Header */}
      <div style={{background:"var(--red)",padding:"12px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",flexShrink:0}}>
        <div>
          <div className="sh" style={{fontSize:17,color:"#fff"}}>📍 ELEGÍ TU DIRECCIÓN</div>
          <div style={{fontSize:11,color:"rgba(255,255,255,.8)"}}>Tocá el mapa donde querés recibir tu pedido</div>
        </div>
        <button className="btn" onClick={onClose} style={{background:"rgba(255,255,255,.2)",borderRadius:10,padding:"7px 14px",color:"#fff",fontSize:13,fontWeight:600}}>✕ Cerrar</button>
      </div>
      {/* Map */}
      <div ref={mapRef} style={{flex:1}}/>
      {/* Bottom panel */}
      <div style={{background:"var(--surface)",padding:"14px 16px",flexShrink:0,boxShadow:"0 -4px 20px rgba(0,0,0,.15)"}}>
        {loading&&<div style={{textAlign:"center",color:"var(--text3)",fontSize:13,padding:"8px 0"}}>🔍 Buscando dirección...</div>}
        {!loading&&!addr&&<div style={{textAlign:"center",color:"var(--text4)",fontSize:13,padding:"8px 0"}}>Tocá un punto en el mapa para seleccionar tu dirección</div>}
        {!loading&&addr&&!addr.nominatimOk&&<div style={{background:"#FFFBEB",border:"1px solid #FDE68A",borderRadius:8,padding:"8px 12px",marginBottom:8,fontSize:12,color:"#92400E"}}>⚠ No pudimos detectar la dirección automáticamente. Completá los campos manualmente después de confirmar.</div>}
        {!loading&&addr&&(
          <>
            <div style={{background:"var(--bg2)",borderRadius:12,padding:"10px 14px",marginBottom:10,border:"1px solid var(--border)"}}>
              <div style={{fontSize:13,fontWeight:700,color:"var(--text)",marginBottom:2}}>
                {addr.calle}{addr.numero?` ${addr.numero}`:""}
              </div>
              <div style={{fontSize:12,color:"var(--text3)"}}>{addr.barrio}</div>
            </div>
            {addr.zona
              ? <div style={{background:"#F0FDF4",border:"1px solid #BBF7D0",borderRadius:10,padding:"8px 12px",marginBottom:10,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <div>
                    <div style={{fontSize:11,fontWeight:700,color:"#16A34A",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>✓ ZONA CON DELIVERY</div>
                    <div style={{fontSize:12,color:"#166534",marginTop:2,textTransform:"capitalize"}}>{addr.zona.nombre} — Grupo {addr.zona.grupo}</div>
                  </div>
                  <div style={{fontSize:18,fontWeight:800,color:"#16A34A",fontFamily:"'Barlow Condensed',sans-serif"}}>+${Number(addr.zona.precio).toLocaleString("es-AR")}</div>
                </div>
              : <div style={{background:"#FFF1F2",border:"1px solid #FECDD3",borderRadius:10,padding:"10px 12px",marginBottom:10}}>
                  <div style={{fontSize:11,fontWeight:700,color:"#CC1F1F",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>⚠ FUERA DE ZONA DE COBERTURA</div>
                  <div style={{fontSize:12,color:"#991B1B",marginTop:2,marginBottom:10}}>Tu dirección no está dentro de nuestras zonas de delivery.</div>
                  <a href={`https://wa.me/${CONFIG.whatsapp}?text=${encodeURIComponent("Hola! Quiero hacer un pedido pero mi zona no está dentro de la cobertura de envío. Mi dirección es: "+addr.calle+(addr.numero?" "+addr.numero:"")+", "+addr.barrio+". ¿Pueden ayudarme?")}`}
                    target="_blank" rel="noreferrer"
                    style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8,width:"100%",padding:"10px 0",borderRadius:10,background:"#16A34A",color:"#fff",fontSize:14,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif",textDecoration:"none"}}>
                    💬 Consultar por WhatsApp
                  </a>
                </div>
            }
            <button className="btn" onClick={()=>addr.zona&&onSelect(addr)}
              style={{width:"100%",padding:"14px 0",borderRadius:13,background:addr.zona?"var(--red)":"var(--border)",color:addr.zona?"#fff":"var(--text4)",fontSize:16,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5,boxShadow:addr.zona?"0 6px 20px var(--red-glow)":"none",cursor:addr.zona?"pointer":"not-allowed"}}>
              {addr.zona?"✓ USAR ESTA DIRECCIÓN":"Zona sin cobertura"}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function CustomerView({ menu, cajaStatus, appConfig=CONFIG }) {
  const menuVis = menu.map(c=>({...c,items:c.items.filter(i=>i.disponible!==false&&!i.soloAdmin)})).filter(c=>c.items.length>0);
  // Detect mesa from URL: ?mesa=m5
  const mesaQR = new URLSearchParams(window.location.search).get("mesa") || "";

  const pagoReturn = new URLSearchParams(window.location.search).get("pago") || "";
  const orderReturn = new URLSearchParams(window.location.search).get("order") || "";
  // If returning from MP payment
  const [returnHandled, setReturnHandled] = useState(false);
  useEffect(()=>{
    if (pagoReturn && orderReturn && !returnHandled) {
      setReturnHandled(true);
      setOrderId(orderReturn);
      if (pagoReturn === "ok") {
        setStep("confirm");
      } else if (pagoReturn === "pendiente") {
        setStep("confirm");
      } else {
        setStep("menu");
        alert("El pago no se pudo completar. Podés intentar de nuevo.");
      }
    }
  }, [pagoReturn, orderReturn, returnHandled]);
  const [activeCat,  setActiveCat]  = useState(menuVis[0]?.id);
  const [search,     setSearch]     = useState("");
  const [cart,       setCart]       = useState([]);
  const [step,       setStep]       = useState("menu");
  const [verMenuCerrado, setVerMenuCerrado] = useState(false);
  const [form,       setForm]       = useState({nombre:"",telefono:"",notas:"",tipo:"retiro",calle:"",numero:"",entreCalle:"",piso:"",barrio:"",pago:"efectivo",envio:0,zona_envio:"",horaEntrega:""});
  const [dniFound,   setDniFound]   = useState(false);
  const [loading,    setLoading]    = useState(false);
  const [orderId,    setOrderId]    = useState(null);
  const [orderTotal, setOrderTotal] = useState(0);
  const tabsRef = useRef(null);
  const sRefs   = useRef({});
  const [modalItem, setModalItem] = useState(null);
  const [showMap,   setShowMap]   = useState(false);
  const menuFiltered = search.trim()
    ? menuVis.map(c=>({...c,items:c.items.filter(i=>i.nombre.toLowerCase().includes(search.toLowerCase())||i.desc.toLowerCase().includes(search.toLowerCase()))}))
        .filter(c=>c.items.length>0)
    : menuVis;

  // Categoría marcada en la barra: se calcula al hacer scroll (sirve también para "Ver menú" con el local cerrado,
  // donde el menú aparece después). Es la última categoría cuyo título ya pasó por debajo de la barra fija.
  const stickyRef   = useRef(null);
  const ordenCats   = useRef([]);
  const bloqueoSpy  = useRef(0);
  ordenCats.current = menuFiltered.map(c => c.id);
  useEffect(() => {
    let raf = 0;
    const calcular = () => {
      raf = 0;
      if (Date.now() < bloqueoSpy.current) return;
      const ids = ordenCats.current;
      const tope = (stickyRef.current?.getBoundingClientRect().bottom || 0) + 40;
      const alFondo = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      let actual = ids[0];
      for (const id of ids) {
        const el = sRefs.current[id];
        if (!el || !el.isConnected) continue;
        if (el.getBoundingClientRect().top <= tope) actual = id; else break;
      }
      if (alFondo && window.scrollY > 0) {
        const ultimo = [...ids].reverse().find(id => sRefs.current[id]?.isConnected);
        if (ultimo) actual = ultimo;
      }
      if (actual) setActiveCat(a => a === actual ? a : actual);
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(calcular); };
    window.addEventListener("scroll", onScroll, { passive: true });
    calcular();
    return () => { window.removeEventListener("scroll", onScroll); if (raf) cancelAnimationFrame(raf); };
  }, []);
  // la pestaña marcada siempre queda a la vista en la barra (solo mueve la barra, no la página)
  useEffect(() => {
    const cont = tabsRef.current;
    const tab = cont?.querySelector(`[data-tid="${activeCat}"]`);
    if (!cont || !tab) return;
    cont.scrollTo({ left: Math.max(0, tab.offsetLeft - cont.clientWidth / 2 + tab.offsetWidth / 2), behavior: "smooth" });
  }, [activeCat]);

  // tocar una categoría: baja hasta su título dejándolo justo debajo de la barra fija y la marca enseguida
  const scrollTo = (id) => {
    const el = sRefs.current[id];
    setActiveCat(id);
    if (!el) return;
    const alto = stickyRef.current?.offsetHeight || 0;
    const y = el.getBoundingClientRect().top + window.scrollY - alto;
    bloqueoSpy.current = Date.now() + 1000;
    window.scrollTo({ top: Math.max(0, y), behavior: "smooth" });
  };
  const add = (item, selecciones=null, precioUnitario=null) => {
    const key = getCartKey(item, selecciones);
    const precio = precioUnitario ?? item.precio;
    setCart(p => { const ex=p.find(c=>c.cartKey===key); return ex?p.map(c=>c.cartKey===key?{...c,qty:c.qty+1}:c):[...p,{item,qty:1,selecciones,precioUnitario:precio,cartKey:key,catId:item.catId||""}]; });
  };
  const setQty = (key,q) => setCart(p => q<=0?p.filter(c=>c.cartKey!==key):p.map(c=>c.cartKey===key?{...c,qty:q}:c));
  const getQty = (item) => { if(!item.opciones?.length) return cart.find(c=>c.item.id===item.id&&!c.selecciones?.length)?.qty||0; return 0; };
  const handleAddItem = (item) => { if(item.opciones?.length) { setModalItem(item); } else { add(item); } };
  const total      = cart.reduce((s,c) => s+(c.precioUnitario??c.item.precio)*c.qty, 0);
  const totalConRecargo = form.pago==="tarjeta" ? Math.round(total*(1+appConfig.recargoMP)) : total;
  const count      = cart.reduce((s,c) => s+c.qty, 0);
  const canConfirm = mesaQR ? true : (form.nombre.trim() && form.telefono.trim() && (form.tipo==="retiro"||(form.calle.trim()&&(form.numero.trim()||form.entreCalle.trim())&&form.envio>0&&form.zona_envio)));

  const lookupDni = async (val) => {
    setForm(p=>({...p,telefono:val}));
    if (val.length < 6) { setDniFound(false); return; }
    const {data} = await supabase.from("customers")
      .select("*").or(`dni.eq.${val},telefono.eq.${val}`).limit(1);
    if (data && data.length > 0) {
      const c = data[0];
      setDniFound(true);
      const {calle:pc, nro:pn, entreCalle:pec, barrio:pb} = parseDireccion(c.direccion);
      // Try to detect zone from barrio name
      const barrioLower = (pb||"").toLowerCase();
      const zonaDetectada = pc ? ZONAS_ENVIO.find(z => barrioLower.includes(z.nombre.toLowerCase()) || z.nombre.toLowerCase().includes(barrioLower.split(" ")[0])) : null;
      setForm(p=>({...p,
        nombre:      p.nombre      || c.nombre   || "",
        telefono:    p.telefono    || c.telefono || "",
        calle:       p.calle       || pc  || "",
        numero:      p.numero      || pn  || "",
        entreCalle:  p.entreCalle  || pec || "",
        barrio:      p.barrio      || pb  || "",
        tipo:        pc ? "delivery" : p.tipo,
        envio:       p.envio || (zonaDetectada?.precio||0),
        zona_envio:   p.zona_envio || (zonaDetectada?`Grupo ${zonaDetectada.grupo}`:""),
      }));
    } else {
      setDniFound(false);
    }
  };

  const saveCustomer = async (order) => {
    if (!order.dni && !order.telefono) return;
    const key = `dni.eq.${order.dni||"NADA"},telefono.eq.${order.telefono||"NADA"}`;
    const {data} = await supabase.from("customers").select("id,direccion").or(key).limit(1);
    // Save structured: calle|numero|barrio|entreCalle|piso so it can be parsed reliably
    const hasAddress = !!(order.calle||order.numero||order.barrio||order.entrecalle||"").toString().trim();
    const direccion = hasAddress ? `${order.calle||""}|${order.numero||""}|${order.barrio||""}|${order.entrecalle||""}|${order.piso||""}` : "";
    const storedHasAddress = !!(data?.[0]?.direccion && data[0].direccion.replace(/\|/g,"").trim());
    if (!data || data.length === 0) {
      supabase.from("customers").insert({
        nombre: order.nombre, dni: order.dni||"", telefono: order.telefono||"", direccion
      }).then(()=>{});
    } else if (hasAddress && !storedHasAddress) {
      // Customer existía pero sin dirección real (o con "||||") — ahora tenemos una de verdad
      supabase.from("customers").update({direccion, nombre: order.nombre}).eq("id", data[0].id).then(()=>{});
    }
  };

  const placeOrder = async () => {
    if (!canConfirm || cart.length === 0) return;
    // Re-check if web is still open/enabled at confirm time
    if (!appConfig.webHabilitada || !isOpen(appConfig)) {
      alert("Lo sentimos, el local ya no está tomando pedidos en este momento.");
      return;
    }
    // Revalidar la caja contra Supabase, no contra el estado polleado: el cliente puede tener
    // la pantalla abierta desde hace rato y la caja haberse cerrado mientras tanto.
    const cajaAhora = await fetchCajaStatus();
    if (cajaAhora === "cerrada") {
      alert("Lo sentimos, el local ya cerró la caja y no está tomando más pedidos por hoy.");
      return;
    }
    setLoading(true);
    const {entreCalle, horaEntrega, ...formRest} = form;
    const notasCliente = [horaEntrega?`⏰ ${horaEntrega}`:"", formRest.notas].filter(Boolean).join(" | ");
    formRest.notas = notasCliente;
    // Get current mesa session number if ordering from a mesa
    let mesaSession = 1;
    if (mesaQR) {
      const {data:mesaData} = await supabase.from("mesas").select("session_num").eq("id",mesaQR).maybeSingle();
      mesaSession = mesaData?.session_num || 1;
    }
    const envioFinal = form.tipo==="delivery" ? (form.envio||0) : 0;
    const order = { id:genId(), ...formRest, entrecalle:entreCalle||"", items:cart, subtotal:total, total:totalConRecargo+(envioFinal), envio:envioFinal, source:"customer", status: (form.pago==="tarjeta"||form.pago==="transferencia") ? "pendiente_pago" : "nuevo", created_at:Date.now(), mesa_id: mesaQR, mesa_session: mesaSession };
    // Esperar confirmación de Supabase antes de mostrar éxito
    let error, retries = 0;
    while (retries < 3) {
      const result = await supabase.from("orders").insert(order);
      error = result.error;
      if (!error) break;
      retries++;
      if (retries < 3) await new Promise(r => setTimeout(r, 1000 * retries));
    }
    if (error) {
      console.error("Error guardando pedido:", error);
      setLoading(false);
      alert("No pudimos enviar tu pedido. Verificá tu conexión a internet e intentá de nuevo. Si el problema persiste, contactanos por WhatsApp.");
      return;
    }
    setOrderId(order.id);
    setOrderTotal(order.total);
    setCart([]);
    // Redirect to MP Checkout Pro for transferencia
    if (form.pago === "tarjeta") {
      setStep("mp_loading");
      try {
        const res = await fetch("https://dinylgezchbrojrszalt.supabase.co/functions/v1/mp-preference", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRpbnlsZ2V6Y2hicm9qcnN6YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM5NDYzODMsImV4cCI6MjA4OTUyMjM4M30.Su_sQBfU88BZpCQcrLX2SVpE22d9BMm4wWdJsAUzJpo",
            "apikey": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRpbnlsZ2V6Y2hicm9qcnN6YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzM5NDYzODMsImV4cCI6MjA4OTUyMjM4M30.Su_sQBfU88BZpCQcrLX2SVpE22d9BMm4wWdJsAUzJpo"
          },
          body: JSON.stringify({ orderId: order.id, items: cart, total: totalConRecargo, payer: {nombre: form.nombre, telefono: form.telefono} })
        });
        const data = await res.json();
        if (data.init_point) {
          window.location.href = data.init_point;
          return;
        }
      } catch(e) {
        console.error("MP error:", e);
      }
      // Fallback to manual transfer screen if MP fails
      setStep("transferencia");
      return;
    }
    setStep(form.pago === "transferencia" ? "transferencia" : "confirm");
    setLoading(false);
    saveCustomer(order);
  };

  const PAGOS_BASE = [
    {v:"efectivo",      l:"💵 Efectivo",      desc:"Pagás al recibir / retirar"},
    {v:"transferencia", l:"📲 Transferencia",  desc:"Alias bancario o MP"},
  ];
  if (appConfig.tarjetaHabilitada) PAGOS_BASE.push({v:"tarjeta", l:"💳 Tarjeta / MP", desc:`+${(appConfig.recargoMP*100).toFixed(2)}% recargo`});
  const PAGOS = PAGOS_BASE;

  // Local cerrado = web deshabilitada, fuera de horario, o caja cerrada.
  // cajaStatus null (todavía cargando o error de red) no bloquea: placeOrder revalida igual.
  const localCerrado = !appConfig.webHabilitada || !isOpen(appConfig) || cajaStatus === "cerrada";

  // Si el local vuelve a abrir mientras el cliente está en modo "sólo ver menú",
  // sacarlo de ese modo para que pueda pedir sin tener que recargar la página.
  useEffect(() => { if (!localCerrado) setVerMenuCerrado(false); }, [localCerrado]);

  // Caja cerrada — mostrar pantalla de local cerrado.
  // No se aplica si el cliente ya envió el pedido (confirm/transferencia/mp_loading): si la caja
  // cierra justo en ese momento no hay que borrarle la pantalla de confirmación.
  if (localCerrado && !verMenuCerrado && !["confirm","transferencia","mp_loading"].includes(step)) return (
    <div style={{minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:28,textAlign:"center",background:"var(--bg2)"}}>
      <img src={LOGO_SRC} alt="Shako Sushi" style={{width:90,height:90,borderRadius:"50%",objectFit:"cover",marginBottom:20,opacity:.7}}/>
      <div className="sh" style={{fontSize:30,color:"var(--text)",marginBottom:8}}>Estamos cerrados</div>
      <div style={{color:"var(--text3)",fontSize:15,marginBottom:16,lineHeight:1.7}}>
        Por el momento no estamos tomando pedidos.<br/>
        Volvemos pronto.
      </div>
      <div style={{display:"inline-flex",alignItems:"center",gap:8,background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:40,padding:"10px 22px",marginBottom:20}}>
        <div style={{width:7,height:7,borderRadius:"50%",background:"#DC2626",boxShadow:"0 0 6px #DC2626"}}/>
        <span style={{fontSize:13,color:"var(--text3)",fontWeight:600}}>Cerrado</span>
        <span style={{color:"var(--text4)"}}>·</span>
        <span style={{fontSize:13,color:"var(--text3)"}}>{appConfig.horario}</span>
      </div>
      <button className="btn" onClick={()=>setVerMenuCerrado(true)}
        style={{padding:"13px 28px",borderRadius:14,background:"var(--surface)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:15,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5}}>
        Ver Menú
      </button>
    </div>
  );

  if (step === "mp_loading") return (
    <div style={{minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:28,textAlign:"center",background:"var(--bg2)"}}>
      <div style={{fontSize:48,marginBottom:16}}>⏳</div>
      <div className="sh" style={{fontSize:22,color:"var(--text)",marginBottom:8}}>Preparando pago...</div>
      <div style={{color:"var(--text3)",fontSize:14}}>Te redirigimos a Mercado Pago</div>
    </div>
  );

  if (step === "transferencia") return (
    <div style={{minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:28,textAlign:"center",background:"var(--bg2)"}}>
      <div className="slide-up" style={{width:"100%",maxWidth:400}}>
        <div style={{fontSize:48,marginBottom:12}}>📲</div>
        <div className="sh" style={{fontSize:28,color:"var(--text)",marginBottom:4}}>TRANSFERENCIA</div>
        <div style={{color:"var(--text3)",fontSize:14,marginBottom:28}}>Realizá la transferencia por el monto exacto</div>

        <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:20,padding:24,marginBottom:16,textAlign:"left"}}>
          <div style={{marginBottom:16,padding:"14px 16px",background:"#F0FDF4",borderRadius:12,border:"1px solid #BBF7D0",textAlign:"center"}}>
            <div style={{fontSize:11,color:"#16A34A",fontWeight:700,letterSpacing:1,fontFamily:"'Barlow Condensed',sans-serif",marginBottom:4}}>TOTAL A PAGAR</div>
            <div className="sh" style={{fontSize:36,color:"#16A34A"}}>{fmt(orderTotal)}</div>
          </div>

          <div style={{marginBottom:14}}>
            <div style={{fontSize:10,color:"var(--text4)",fontWeight:700,letterSpacing:1,fontFamily:"'Barlow Condensed',sans-serif",marginBottom:6}}>BANCO — ALIAS</div>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",background:"var(--bg2)",borderRadius:12,padding:"12px 16px",border:"1px solid var(--border)"}}>
              <span className="sh" style={{fontSize:18,color:"var(--text)",letterSpacing:1}}>{appConfig.aliasBanco}</span>
              <button className="btn" onClick={()=>{navigator.clipboard?.writeText(appConfig.aliasBanco);}} style={{background:"var(--red-light)",border:"1px solid var(--red-border)",borderRadius:8,padding:"4px 10px",color:"var(--red)",fontSize:11,fontWeight:600}}>Copiar</button>
            </div>
            <div style={{fontSize:11,color:"var(--text4)",marginTop:4,paddingLeft:4}}>Titular: {appConfig.titular}</div>
          </div>

          <div style={{marginBottom:4}}>
            <div style={{fontSize:10,color:"var(--text4)",fontWeight:700,letterSpacing:1,fontFamily:"'Barlow Condensed',sans-serif",marginBottom:6}}>MERCADO PAGO — ALIAS</div>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",background:"var(--bg2)",borderRadius:12,padding:"12px 16px",border:"1px solid var(--border)"}}>
              <span className="sh" style={{fontSize:18,color:"var(--text)",letterSpacing:1}}>{appConfig.aliasMP}</span>
              <button className="btn" onClick={()=>{navigator.clipboard?.writeText(appConfig.aliasMP);}} style={{background:"var(--red-light)",border:"1px solid var(--red-border)",borderRadius:8,padding:"4px 10px",color:"var(--red)",fontSize:11,fontWeight:600}}>Copiar</button>
            </div>
            <div style={{fontSize:11,color:"var(--text4)",marginTop:4,paddingLeft:4}}>Titular: {appConfig.titular}</div>
          </div>
        </div>

        <div style={{background:"#FEF3C7",border:"1px solid #FDE68A",borderRadius:12,padding:"12px 16px",marginBottom:24,fontSize:13,color:"#92400E"}}>
          ⚠️ Una vez realizada la transferencia tu pedido será confirmado por el local
        </div>

        <div style={{display:"flex",flexDirection:"column",gap:10}}>
          <button className="btn" onClick={()=>setStep("confirm")}
            style={{padding:"14px 0",borderRadius:40,background:"var(--red)",color:"#fff",fontSize:16,fontWeight:700,boxShadow:"0 8px 24px var(--red-glow)",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>
            YA TRANSFERÍ ✓
          </button>
          <button className="btn" onClick={()=>setStep("checkout")}
            style={{padding:"10px 0",borderRadius:40,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text3)",fontSize:14,fontWeight:600}}>
            ← Volver
          </button>
        </div>
      </div>
    </div>
  );

  if (step === "confirm") return (
    <div style={{minHeight:"100vh",display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:28,textAlign:"center",background:"var(--bg2)"}}>
      <div className="slide-up">
        <img src={LOGO_SRC} alt="Shako Sushi" style={{width:100,height:100,borderRadius:"50%",objectFit:"cover",boxShadow:"0 8px 32px var(--red-glow)",marginBottom:20}}/>
        <div className="sh" style={{fontSize:32,color:"var(--text)",marginBottom:8}}>¡Pedido enviado!</div>
        <div style={{color:"var(--text3)",fontSize:15,marginBottom:28,lineHeight:1.7}}>Tu pedido fue recibido en Shako Sushi.<br/>En breve comenzamos a prepararlo.</div>
        <div style={{display:"inline-flex",alignItems:"center",gap:10,background:"var(--red-light)",border:"1px solid var(--red-border)",borderRadius:40,padding:"10px 22px",marginBottom:36}}>
          <span style={{color:"var(--text3)",fontSize:13}}>Pedido</span>
          <span style={{color:"var(--red)",fontFamily:"monospace",fontSize:15,fontWeight:700}}>#{orderId?.slice(-5).toUpperCase()}</span>
          <span style={{color:"var(--text4)"}}>·</span>
          <span style={{color:"var(--text2)",fontSize:13}}>{fmt(orderTotal)}</span>
        </div><br/>
        <button className="btn" onClick={()=>setStep("menu")} style={{background:"var(--red)",color:"#fff",padding:"14px 40px",borderRadius:40,fontSize:16,fontWeight:700,boxShadow:"0 8px 24px var(--red-glow)",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>
          HACER OTRO PEDIDO
        </button>
      </div>
    </div>
  );

  if (step === "checkout") return (
    <div className="cv-checkout-root" style={{maxWidth:480,margin:"0 auto",minHeight:"100vh",background:"var(--bg2)"}}>
      <div style={{position:"sticky",top:0,background:"rgba(255,255,255,.97)",backdropFilter:"blur(14px)",borderBottom:"1px solid var(--border)",padding:"14px 16px",display:"flex",alignItems:"center",gap:12,zIndex:10}}>
        <button className="btn" onClick={()=>setStep("menu")} style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"7px 16px",color:"var(--text2)",fontSize:14,fontWeight:600}}>← Volver</button>
        <span className="sh" style={{fontSize:20,color:"var(--text)"}}>Confirmá tu pedido</span>
      </div>
      <div style={{padding:16,paddingBottom:32}}>
        <Card>
          <Label>TU PEDIDO</Label>
          {cart.map(c=>(
            <div key={c.cartKey} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"10px 0",borderBottom:"1px solid var(--border)"}}>
              <div style={{flex:1,paddingRight:12}}>
                <div style={{fontSize:14,fontWeight:600,color:"var(--text)"}}>{c.item.nombre}</div>
                {c.selecciones&&<div style={{fontSize:11,color:"var(--text3)",marginTop:2}}>{seleccionesLabel(c.item,c.selecciones)}</div>}
                <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>{fmt(c.precioUnitario??c.item.precio)} c/u</div>
              </div>
              <div style={{display:"flex",alignItems:"center",gap:8}}>
                <button className="btn" onClick={()=>setQty(c.cartKey,c.qty-1)} style={{width:30,height:30,borderRadius:8,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
                <span style={{fontSize:15,fontWeight:800,minWidth:22,textAlign:"center",color:"var(--red)"}}>{c.qty}</span>
                <button className="btn" onClick={()=>add(c.item,c.selecciones,c.precioUnitario)} style={{width:30,height:30,borderRadius:8,background:"var(--red)",color:"#fff",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
                <span style={{fontSize:14,fontWeight:700,color:"var(--red)",minWidth:72,textAlign:"right"}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
              </div>
            </div>
          ))}
          {form.tipo==="delivery"&&form.envio>0&&(
            <div style={{display:"flex",justifyContent:"space-between",padding:"10px 0 0",fontSize:14,color:"var(--text3)"}}>
              <span>🛵 Envío {form.zona_envio?`(${form.zona_envio})`:""}</span><span style={{fontWeight:600}}>{fmt(form.envio)}</span>
            </div>
          )}
          <div style={{display:"flex",justifyContent:"space-between",padding:"10px 0 0",fontSize:20,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",color:"var(--text)",borderTop:"1px solid var(--border)",marginTop:4}}>
            <span>TOTAL</span><span style={{color:"var(--red)"}}>{fmt(totalConRecargo+(form.tipo==="delivery"?form.envio:0))}</span>
          </div>
        </Card>
        {/* Si viene de mesa QR, mostrar banner de mesa en lugar de formulario de datos */}
        {mesaQR ? (
          <Card>
            <div style={{display:"flex",alignItems:"center",gap:12,padding:"4px 0"}}>
              <span style={{fontSize:28}}>🪑</span>
              <div>
                <div className="sh" style={{fontSize:18,color:"var(--text)"}}>
                  Mesa {mesaQR.replace("mv","Vereda ").replace("m","")}
                </div>
                <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>Tu pedido se asignará a esta mesa</div>
              </div>
            </div>
          </Card>
        ) : (
          <>
            <Card>
              <Label>TUS DATOS</Label>
              <div style={{marginBottom:10}}>
                <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>TELÉFONO *</div>
                <div style={{position:"relative"}}>
                  <input value={form.telefono} onChange={e=>lookupDni(e.target.value)} placeholder="Tu teléfono"
                    style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:`1px solid ${dniFound?"#16A34A":"var(--border)"}`,borderRadius:10,fontSize:14,transition:"border .2s"}}/>
                  {dniFound&&<span style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",fontSize:14,color:"#16A34A"}}>✓</span>}
                </div>
              </div>
              {dniFound&&<div style={{fontSize:11,color:"#16A34A",marginBottom:10,fontWeight:600}}>✓ Cliente encontrado — datos completados automáticamente</div>}
              <div style={{marginBottom:12}}>
                <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>NOMBRE *</div>
                <input value={form.nombre} onChange={e=>setForm(p=>({...p,nombre:e.target.value}))} placeholder="¿Cómo te llamás?"
                  style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14}}/>
              </div>
            </Card>
            <Card>
              <Label>TIPO DE PEDIDO</Label>
          <div style={{display:"flex",gap:8,marginBottom:form.tipo==="delivery"?16:0}}>
            {[{v:"retiro",l:"🏃 Retiro en local"},{v:"delivery",l:"🛵 Delivery"}].map(t=>(
              <button key={t.v} className="btn" onClick={()=>setForm(p=>({...p,tipo:t.v}))}
                style={{flex:1,padding:"13px 0",borderRadius:12,fontSize:14,fontWeight:700,background:form.tipo===t.v?"var(--red-light)":"var(--bg2)",border:`2px solid ${form.tipo===t.v?"var(--red)":"var(--border)"}`,color:form.tipo===t.v?"var(--red)":"var(--text3)",transition:"all .2s",fontFamily:"'Barlow Condensed',sans-serif"}}>{t.l}</button>
            ))}
          </div>
          {form.tipo==="delivery"&&(
            <div className="fade-in">
              <div style={{height:1,background:"var(--border)",margin:"0 0 16px"}}/>
              {showMap&&<MapPicker onClose={()=>setShowMap(false)} onSelect={a=>{setForm(p=>({...p,calle:a.calle||p.calle,numero:a.numero||p.numero,barrio:a.barrio||p.barrio,envio:a.zona?.precio||0,zona_envio:a.zona?`Grupo ${a.zona.grupo}`:""}));setShowMap(false);}}/>}
              {/* Si no eligió dirección aún, mostrar solo el botón del mapa */}
              {!form.zona_envio?(
                <div style={{textAlign:"center",padding:"8px 0 16px"}}>
                  <div style={{fontSize:13,color:"var(--text3)",marginBottom:14}}>Para hacer un pedido con delivery tenés que indicar tu dirección en el mapa</div>
                  <button className="btn" onClick={()=>setShowMap(true)}
                    style={{width:"100%",padding:"16px 0",borderRadius:13,background:"var(--red)",color:"#fff",fontSize:16,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5,boxShadow:"0 6px 20px var(--red-glow)",display:"flex",alignItems:"center",justifyContent:"center",gap:10}}>
                    📍 ELEGIR MI DIRECCIÓN EN EL MAPA
                  </button>
                </div>
              ):(
                <>
                  {/* Zona detectada */}
                  {form.envio>0
                    ?<div style={{background:"#F0FDF4",border:"1px solid #BBF7D0",borderRadius:10,padding:"9px 14px",marginBottom:12,display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                      <div>
                        <div style={{fontSize:11,fontWeight:700,color:"#16A34A",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>✓ ZONA CON COBERTURA</div>
                        <div style={{fontSize:12,color:"#166534",marginTop:1}}>{form.zona_envio} · Envío: {fmt(form.envio)}</div>
                      </div>
                      <button className="btn" onClick={()=>setShowMap(true)} style={{fontSize:11,color:"#16A34A",background:"transparent",textDecoration:"underline",fontWeight:600}}>Cambiar</button>
                    </div>
                    :<div style={{background:"#FFF1F2",border:"1px solid #FECDD3",borderRadius:10,padding:"10px 14px",marginBottom:12}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8}}>
                        <div>
                          <div style={{fontSize:11,fontWeight:700,color:"#CC1F1F",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>⚠ FUERA DE ZONA</div>
                          <div style={{fontSize:12,color:"#991B1B",marginTop:1}}>Tu dirección no tiene cobertura</div>
                        </div>
                        <button className="btn" onClick={()=>setShowMap(true)} style={{fontSize:11,color:"#CC1F1F",background:"transparent",textDecoration:"underline",fontWeight:600}}>Cambiar</button>
                      </div>
                      <a href={`https://wa.me/${appConfig.whatsapp}?text=${encodeURIComponent("Hola! Quiero hacer un pedido pero mi zona no está dentro de la cobertura de envío. Mi dirección es: "+form.calle+(form.numero?" "+form.numero:"")+", "+form.barrio+". ¿Pueden ayudarme?")}`}
                        target="_blank" rel="noreferrer"
                        style={{display:"flex",alignItems:"center",justifyContent:"center",gap:8,width:"100%",padding:"9px 0",borderRadius:9,background:"#16A34A",color:"#fff",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif",textDecoration:"none"}}>
                        💬 Consultar por WhatsApp
                      </a>
                    </div>
                  }
              <div style={{display:"flex",gap:8,marginBottom:12}}>
                <div style={{flex:2}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Calle *</div>
                  <input value={form.calle} onChange={e=>setForm(p=>({...p,calle:e.target.value}))} placeholder="Ej: Av. San Martín"
                    style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:`1px solid ${form.calle.trim()?"var(--red-border)":"var(--border)"}`,borderRadius:10,fontSize:14}}/>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Número / Lote *</div>
                  <input value={form.numero} onChange={e=>setForm(p=>({...p,numero:e.target.value}))} placeholder="Nro / Lote"
                    style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:`1px solid ${form.numero.trim()?"var(--red-border)":"var(--border)"}`,borderRadius:10,fontSize:14}}/>
                </div>
              </div>
              <div style={{marginBottom:12}}>
                <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Entre calles (opcional)</div>
                <input value={form.entreCalle} onChange={e=>setForm(p=>({...p,entreCalle:e.target.value}))} placeholder="Ej: 150 y 151"
                  style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14}}/>
              </div>

              <div style={{display:"flex",gap:8,marginBottom:8}}>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Piso / Depto</div>
                  <input value={form.piso} onChange={e=>setForm(p=>({...p,piso:e.target.value}))} placeholder="Ej: 3° B"
                    style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14}}/>
                </div>
                <div style={{flex:2}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Barrio / Localidad</div>
                  <input value={form.barrio} onChange={e=>setForm(p=>({...p,barrio:e.target.value}))} placeholder="Ej: Hudson, Berazategui..."
                    style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14}}/>
                </div>
              </div>
              {(!form.calle.trim()||!form.numero.trim())&&<div style={{fontSize:12,color:"var(--red)",marginTop:6}}>⚠ Completá calle y número para continuar</div>}
              </>
              )}
            </div>
          )}
          {form.tipo==="retiro"&&<div style={{marginTop:8,background:"var(--bg2)",borderRadius:10,padding:"10px 14px",border:"1px solid var(--border)",fontSize:12,color:"var(--text3)"}}>📍 Retirás en <strong style={{color:"var(--text2)"}}>Hudson Plaza Comercial, Berazategui</strong></div>}
            </Card>
          </>
        )}
        {/* Método de pago — solo para delivery/retiro */}
        <Card>
          <Label>MÉTODO DE PAGO</Label>
            <div style={{display:"flex",flexDirection:"column",gap:8}}>
              {PAGOS.map(p=>(
                <button key={p.v} className="btn" onClick={()=>setForm(f=>({...f,pago:p.v}))}
                  style={{padding:"13px 16px",borderRadius:12,background:form.pago===p.v?"var(--red-light)":"var(--bg2)",border:`2px solid ${form.pago===p.v?"var(--red)":"var(--border)"}`,display:"flex",alignItems:"center",justifyContent:"space-between",transition:"all .2s"}}>
                  <div style={{display:"flex",alignItems:"center",gap:10}}>
                    <div style={{width:20,height:20,borderRadius:"50%",background:form.pago===p.v?"var(--red)":"transparent",border:`2px solid ${form.pago===p.v?"var(--red)":"var(--border2)"}`,display:"flex",alignItems:"center",justifyContent:"center"}}>
                      {form.pago===p.v&&<div style={{width:7,height:7,borderRadius:"50%",background:"#fff"}}/>}
                    </div>
                    <span style={{fontSize:14,fontWeight:600,color:form.pago===p.v?"var(--red)":"var(--text2)"}}>{p.l}</span>
                  </div>
                  <span style={{fontSize:12,color:"var(--text4)"}}>{p.desc}</span>
                </button>
              ))}
            </div>
          <div style={{marginTop:12,fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>HORA DE ENTREGA / RETIRO</div>
          <select value={form.horaEntrega} onChange={e=>setForm(p=>({...p,horaEntrega:e.target.value}))}
            style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,marginBottom:12,color:"var(--text)"}}>
            <option value="">Lo antes posible</option>
            {(()=>{const s=[];let h=appConfig.abreH,m=appConfig.abreM;while(h<appConfig.cierraH||(h===appConfig.cierraH&&m<=appConfig.cierraM)){s.push(`${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`);m+=30;if(m>=60){h++;m-=60;}}return s;})().map(t=><option key={t} value={t}>{t}</option>)}
          </select>
          <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>NOTAS ADICIONALES (opcional)</div>
          <textarea value={form.notas} onChange={e=>setForm(p=>({...p,notas:e.target.value}))} placeholder="Alergias, aclaraciones, referencias para llegar..." rows={3}
            style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,resize:"none",lineHeight:1.6}}/>
        </Card>
        <button className="btn" onClick={placeOrder} disabled={!canConfirm||loading}
          style={{width:"100%",padding:"16px 0",borderRadius:14,fontSize:18,fontWeight:800,background:canConfirm?"var(--red)":"var(--border)",color:canConfirm?"#fff":"var(--text4)",boxShadow:canConfirm?"0 8px 24px var(--red-glow)":"none",transition:"all .2s",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1}}>
          {loading?"ENVIANDO...":`CONFIRMAR PEDIDO · ${fmt(totalConRecargo+(form.tipo==="delivery"?(form.envio||0):0))}`}
        </button>
      </div>
    </div>
  );

  return (
    <div className="cv-root" style={{maxWidth:480,margin:"0 auto",minHeight:"100vh",background:"var(--bg2)"}}>
      <div className="cv-menu-panel">
      {verMenuCerrado&&(
        <div style={{background:"#0B0B0B",borderBottom:"1px solid rgba(255,255,255,.08)",padding:"10px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:10}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <div style={{width:7,height:7,borderRadius:"50%",background:"#DC2626",boxShadow:"0 0 6px #DC2626",flexShrink:0}}/>
            <span style={{fontSize:11.5,color:"rgba(255,255,255,.75)",fontWeight:400,fontFamily:"'Jost',sans-serif",letterSpacing:".08em"}}><b style={{fontWeight:500,color:"#fff"}}>CERRADO</b> · Solo podés ver el menú</span>
          </div>
          <button className="btn" onClick={()=>setVerMenuCerrado(false)} style={{fontSize:12,color:"rgba(255,255,255,.55)",background:"none",border:"none",padding:"4px 0",flexShrink:0,fontFamily:"'Jost',sans-serif",letterSpacing:".04em"}}>✕ Salir</button>
        </div>
      )}
      <div className="cv-hero">
        <div className="cv-hero-foto"/>
        <div className="cv-hero-velo"/>
        <div className="cv-hero-txt">
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,flexWrap:"wrap",rowGap:12}}>
          <div className="cv-entra" style={{display:"flex",alignItems:"center",gap:14}}>
            <img src={LOGO_SRC} alt="Shako Sushi" style={{width:64,height:64,borderRadius:"50%",objectFit:"cover",border:"2px solid rgba(255,255,255,.9)",boxShadow:"0 6px 20px rgba(0,0,0,.45)",flexShrink:0}}/>
            <div>
              <div className="cv-fila-nombre"><div className="cv-nombre">Shako Sushi</div><div className="cv-sello" aria-hidden="true">寿司</div></div>
              <div className="cv-raya"/>
              <div className="cv-dir">
                {mesaQR ? `Mesa ${mesaQR.replace("m","").replace("v","Vereda ")}` : <><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M20 10c0 6-8 12-8 12s-8-6-8-12a8 8 0 0 1 16 0Z"/><circle cx="12" cy="10" r="3"/></svg>{appConfig.ubicacion}</>}
              </div>
            </div>
          </div>
          {count>0&&!verMenuCerrado&&(
            <button className="btn" onClick={()=>setStep("checkout")}
              style={{background:"#fff",borderRadius:40,padding:"9px 14px",display:"flex",alignItems:"center",gap:8,color:"var(--red)",fontSize:14,fontWeight:800,boxShadow:"0 4px 12px rgba(0,0,0,.15)",marginLeft:"auto"}}>
              🛒 <span style={{background:"var(--red)",color:"#fff",borderRadius:20,padding:"1px 7px",fontSize:12,fontWeight:700}}>{count}</span>
              <span style={{fontSize:12}}>·</span><span>{fmt(total)}</span>
            </button>
          )}
        </div>
        {(()=>{
          const open=!localCerrado;
          return(
            <div className="cv-entra cv-entra-2 cv-estado" style={{marginTop:16,display:"inline-flex",alignItems:"center",gap:8,padding:"6px 13px",borderRadius:20,
              background:"rgba(255,255,255,.10)",border:"1px solid rgba(255,255,255,.18)",backdropFilter:"blur(6px)"}}>
              <div className={open?"cv-pulso":undefined} style={{width:7,height:7,borderRadius:"50%",background:open?"#4ADE80":"#FF4757",boxShadow:open?"0 0 6px #4ADE80":"0 0 6px #FF4757"}}/>
              <span style={{fontSize:12,color:"#fff",fontWeight:500,letterSpacing:".04em"}}>{open?"Abierto ahora":"Cerrado"}</span>
              <span style={{fontSize:12,color:"rgba(255,255,255,.45)"}}>·</span>
              <span style={{fontSize:12,color:"rgba(255,255,255,.8)"}}>{appConfig.horario}</span>
            </div>
          );
        })()}
        </div>
      </div>
      <div ref={stickyRef} style={{position:"sticky",top:0,background:"rgba(255,255,255,.98)",backdropFilter:"blur(14px)",zIndex:9,boxShadow:"0 2px 8px rgba(0,0,0,.06)"}}>
        <div style={{padding:"10px 14px 8px",borderBottom:"1px solid var(--border)"}}>
          <div style={{display:"flex",alignItems:"center",gap:10,background:"var(--bg2)",border:"1.5px solid var(--border)",borderRadius:12,padding:"9px 14px"}}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text3)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
            <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar productos..." style={{flex:1,fontSize:14,color:"var(--text)",background:"transparent",border:"none",outline:"none",fontFamily:"'Barlow',sans-serif"}}/>
            {search&&<button className="btn" onClick={()=>setSearch("")} style={{color:"var(--text4)",fontSize:16,lineHeight:1,padding:0,background:"transparent"}}>✕</button>}
          </div>
        </div>
        <div ref={tabsRef} style={{position:"relative",overflowX:"auto",display:"flex",whiteSpace:"nowrap",padding:"2px 2px 0",borderBottom:"1px solid var(--border)"}}>
          {menuVis.map(c=>{
            const active=activeCat===c.id;
            const COLORS={rolls:"#CC1F1F",nigiri:"#E07B39",combinados:"#7C3AED",temaki:"#16A34A",teppan:"#D97706",ceviche:"#0EA5E9",wok:"#EA580C",aperitivos:"#DC2626",vegetarianos:"#16A34A",salsas:"#CA8A04",adicionales:"#6B7280",bebidas:"#2563EB",cervezas:"#D97706",postres:"#DB2877",
              pescados:"#0284C7",mariscos:"#E11D48",vinos:"#9F1239",espumantes:"#B45309",tiraditos:"#0EA5E9",kometo:"#CA8A04"};
            // las categorías creadas desde el panel tienen id al azar: el ícono se elige por el nombre
            const nom=(c.nombre||"").toLowerCase();
            const clave=COLORS[c.id]?c.id:nom.includes("vino")?"vinos":nom.includes("espumant")?"espumantes":nom.includes("pescad")?"pescados":nom.includes("marisc")?"mariscos":nom.includes("tiradit")?"tiraditos":nom.includes("kometo")?"kometo":c.id;
            const col=COLORS[clave]||"#CC1F1F";
            const ICONS={
              rolls:     (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill={c} stroke="none"/></svg>,
              nigiri:    (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><ellipse cx="12" cy="15" rx="7" ry="4"/><path d="M8 15 Q9 9 12 8 Q15 9 16 15"/></svg>,
              combinados:(c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>,
              temaki:    (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M7 3 L17 3 L13 21 L11 21 Z"/><line x1="9" y1="9" x2="15" y2="9"/><line x1="8" y1="14" x2="16" y2="14"/></svg>,
              teppan:    (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><rect x="2" y="14" width="20" height="6" rx="2"/><line x1="7" y1="14" x2="7" y2="10"/><line x1="12" y1="14" x2="12" y2="7"/><line x1="17" y1="14" x2="17" y2="10"/></svg>,
              ceviche:   (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M3 12 Q7 5 12 12 Q17 19 21 12"/><circle cx="6" cy="8" r="1.5" fill={c} stroke="none"/><path d="M15 6 Q17 4 19 6"/></svg>,
              wok:       (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M4 8 Q12 17 20 8"/><line x1="2" y1="8" x2="22" y2="8"/><line x1="9" y1="8" x2="7" y2="19"/><line x1="15" y1="8" x2="17" y2="19"/><line x1="7" y1="19" x2="17" y2="19"/></svg>,
              aperitivos:(c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M12 3 Q14 7 14 10 Q14 13 12 13 Q10 13 10 10 Q10 7 12 3Z"/><path d="M7 13 Q5 16 5 18 Q5 21 9 21 L15 21 Q19 21 19 18 Q19 16 17 13Z"/></svg>,
              vegetarianos:(c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M12 21 L12 11"/><path d="M12 11 Q17 7 21 9 Q19 16 12 15"/><path d="M12 11 Q7 7 3 9 Q5 16 12 15"/></svg>,
              salsas:    (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M9 3h6l1 5H8z"/><rect x="7" y="8" width="10" height="12" rx="2"/><line x1="10" y1="12" x2="14" y2="12"/><line x1="10" y1="15" x2="14" y2="15"/></svg>,
              adicionales:(c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="16"/><line x1="8" y1="12" x2="16" y2="12"/></svg>,
              bebidas:   (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M7 4h10l-2 15a2 2 0 0 1-2 1H11a2 2 0 0 1-2-1Z"/><path d="M7 4 L5 10 L7 11"/><line x1="9" y1="9" x2="15" y2="9"/></svg>,
              cervezas:  (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><rect x="6" y="6" width="10" height="14" rx="2"/><path d="M16 9h2a2 2 0 0 1 0 4h-2"/><line x1="10" y1="3" x2="10" y2="6"/><line x1="14" y1="3" x2="14" y2="6"/></svg>,
              postres:   (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M4 17 Q4 21 12 21 Q20 21 20 17 L18 8 Q16 4 12 4 Q8 4 6 8Z"/><path d="M8 13 Q10 15 12 13 Q14 11 16 13"/></svg>,
              pescados:  (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M3 12 Q9 5 16 12 Q9 19 3 12Z"/><path d="M16 12 L21 8 L21 16 Z"/><circle cx="7.5" cy="11" r="1" fill={c} stroke="none"/></svg>,
              mariscos:  (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M18 5 C22 10 20 19 12 19 C8 19 5 17 6 14 C7 12 10 12 12 13"/><path d="M15 8 L18 10 M16 12 L20 13 M14 16 L17 18"/><path d="M6 14 L3 12 M6 14 L3 17"/><path d="M18 5 L21 3 M18 5 L22 6"/></svg>,
              vinos:     (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M7 3h10l-1 6a4 4 0 0 1-8 0Z"/><line x1="12" y1="13" x2="12" y2="20"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="7.5" y1="7" x2="16.5" y2="7"/></svg>,
              espumantes:(c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M9 3h6l-1 9a2 2 0 0 1-4 0Z"/><line x1="12" y1="14" x2="12" y2="20"/><line x1="9" y1="21" x2="15" y2="21"/><circle cx="12" cy="7" r=".6" fill={c} stroke="none"/><circle cx="11" cy="10" r=".6" fill={c} stroke="none"/></svg>,
              tiraditos: (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><ellipse cx="12" cy="14" rx="10" ry="6"/><path d="M5 16 Q7 10 10 10 Q9 15 5 16Z"/><path d="M10 18 Q12 11 15 11 Q14 17 10 18Z"/><path d="M15 17 Q17 11 20 12 Q19 16 15 17Z"/></svg>,
              kometo:    (c)=><svg viewBox="0 0 24 24" fill="none" stroke={c} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" width="22" height="22"><path d="M5 5h14v4H5z"/><path d="M6 9v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V9"/><line x1="10" y1="13" x2="14" y2="13"/></svg>,
            };
            const Icon=ICONS[clave];
            return(
              <button key={c.id} data-tid={c.id} className="btn" onClick={()=>scrollTo(c.id)}
                style={{display:"flex",flexDirection:"column",alignItems:"center",gap:3,padding:"8px 10px 6px",borderRadius:0,borderBottom:active?"3px solid "+col:"3px solid transparent",background:"transparent",transition:"all .2s",flexShrink:0,minWidth:62}}>
                <div style={{width:40,height:40,borderRadius:10,background:active?col+"15":"transparent",display:"flex",alignItems:"center",justifyContent:"center",transition:"all .2s"}}>
                  {Icon?Icon(active?col:"#BBBBBB"):<span style={{fontSize:16}}>{c.emoji}</span>}
                </div>
                <span style={{fontSize:9,fontWeight:700,color:active?col:"#AAAAAA",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.3,textTransform:"uppercase",lineHeight:1.2,maxWidth:58,textAlign:"center",whiteSpace:"normal"}}>
                  {c.nombre.split(",")[0].split(" ").slice(0,2).join(" ")}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {(()=>{
          const promoList = (appConfig.promociones||[]);
          if(!promoList.length) return null;
          const promoItems = promoList.map(p=>{
            const item = menu.flatMap(c=>c.items).find(i=>i.id===p.itemId&&i.disponible!==false&&!i.soloAdmin);
            if (!item) return null;
            // Build selecciones if a variant was chosen
            let selecciones = null;
            let precioVariante = null;
            if (p.varianteId) {
              const grupoOblig = item.opciones?.find(g=>g.tipo==="radio"&&g.obligatorio);
              if (grupoOblig) {
                const choice = grupoOblig.choices.find(ch=>ch.id===p.varianteId);
                if (choice) {
                  selecciones = item.opciones.map(g=>({grupoId:g.id,choiceIds:g.id===grupoOblig.id?[choice.id]:[]}));
                  precioVariante = choice.precio;
                }
              }
            }
            return {item, p, selecciones, precioVariante};
          }).filter(Boolean);
          if(!promoItems.length) return null;
          return(
            <div style={{padding:"12px 14px 0"}}>
              <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}>
                <span style={{fontSize:16}}>🔥</span>
                <span className="sh" style={{fontSize:16,color:"var(--text)",letterSpacing:.5}}>PROMOCIONES</span>
              </div>
              <div style={{display:"flex",gap:10,overflowX:"auto",paddingBottom:8}}>
                {promoItems.map(({item,p,selecciones,precioVariante})=>{
                  const precioBase = precioVariante || item.precio;
                  const precioMostrar = p.precioPromo || precioBase;
                  const promoCartKey = getCartKey(item, selecciones);
                  const promoEntry = cart.find(c=>c.cartKey===promoCartKey);
                  const qty = promoEntry?.qty || 0;
                  const handlePromoAdd = () => {
                    if(selecciones) {
                      add(item, selecciones, precioMostrar);
                    } else if(item.opciones?.length) {
                      setModalItem(item);
                    } else {
                      add(item, null, precioMostrar);
                    }
                  };
                  return(
                    <div key={item.id} style={{flexShrink:0,width:150,background:"var(--surface)",border:"2px solid #FDE68A",borderRadius:14,overflow:"hidden",boxShadow:"0 2px 8px rgba(245,158,11,.15)"}}>
                      {item.imagen&&<div style={{height:90,overflow:"hidden"}}><img src={item.imagen} alt={item.nombre} loading="lazy" style={{width:"100%",height:"100%",objectFit:"cover"}}/></div>}
                      <div style={{padding:"10px 10px 8px"}}>
                        <div style={{fontSize:12,fontWeight:700,color:"var(--text)",lineHeight:1.3,marginBottom:2}}>
                          {item.nombre}
                          {selecciones&&p.varianteId&&(()=>{const g=item.opciones?.find(gr=>gr.tipo==="radio"&&gr.obligatorio);const ch=g?.choices?.find(c=>c.id===p.varianteId);return ch?<div style={{fontSize:10,color:"var(--text3)",fontWeight:400}}>{ch.nombre}</div>:null;})()}
                        </div>
                        {p.etiqueta&&<div style={{fontSize:10,fontWeight:700,color:"#D97706",marginBottom:4}}>{p.etiqueta}</div>}
                        <div style={{display:"flex",alignItems:"center",gap:6,marginBottom:8}}>
                          {p.precioPromo&&p.precioPromo<precioBase&&<span style={{fontSize:11,color:"var(--text4)",textDecoration:"line-through"}}>{fmt(precioBase)}</span>}
                          <span className="sh" style={{fontSize:14,color:"#D97706"}}>{fmt(precioMostrar)}</span>
                        </div>
                        {qty===0
                          ?<button className="btn" onClick={handlePromoAdd} style={{width:"100%",padding:"7px 0",borderRadius:8,background:"#FEF3C7",border:"1px solid #FDE68A",color:"#D97706",fontSize:14,fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center"}}>{(!selecciones&&item.opciones?.some(g=>g.obligatorio))?"Ver opciones":"+"}</button>
                          :<div style={{display:"flex",alignItems:"center",gap:6}}>
                            <button className="btn" onClick={()=>setQty(promoCartKey,qty-1)} style={{width:26,height:26,borderRadius:7,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:14,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
                            <span style={{fontSize:14,fontWeight:800,minWidth:16,textAlign:"center",color:"#D97706"}}>{qty}</span>
                            <button className="btn" onClick={handlePromoAdd} style={{width:26,height:26,borderRadius:7,background:"#D97706",color:"#fff",fontSize:14,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
                          </div>}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })()}
      {menuFiltered.map(cat=>(
        <div key={cat.id} ref={el=>{if(el)sRefs.current[cat.id]=el;}} data-cat={cat.id}>
          <div style={{padding:"20px 18px 8px"}}>
            <div className="sh" style={{fontSize:22,color:"var(--text)"}}>{cat.nombre}</div>
            {cat.desc&&<div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>{cat.desc}</div>}
          </div>
          {cat.items.map(item=>{
            const itemConCat = {...item, catId:cat.id};
            const qty=getQty(itemConCat);
            return(
              <div key={item.id} className="cv-card" style={{margin:"0 14px 8px",background:"var(--surface)",border:`2px solid ${qty>0?"var(--red)":"var(--border)"}`,borderRadius:14,overflow:"hidden",display:"flex",transition:"border .2s",boxShadow:"0 1px 4px rgba(0,0,0,.05)"}}>
                {item.imagen&&<div style={{width:90,minWidth:90,overflow:"hidden"}}><img className="cv-thumb" src={item.imagen} alt={item.nombre} loading="lazy" style={{width:"100%",height:"100%",objectFit:"cover",display:"block"}} onError={e=>{e.target.parentNode.style.display="none";}}/></div>}
                <div style={{flex:1,padding:"13px 14px",display:"flex",alignItems:"center",gap:12,minWidth:0}}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:15,fontWeight:600,lineHeight:1.35,color:"var(--text)"}}>{item.nombre}</div>
                    {item.desc&&<div style={{fontSize:12,color:"var(--text3)",lineHeight:1.5,marginTop:3}}>{item.desc}</div>}
                    <div className="sh" style={{fontSize:18,color:"var(--red)",marginTop:6}}>{item.opciones?.length?"desde ":""}{fmt(item.precio)}</div>
                  </div>
                  {!verMenuCerrado&&(qty===0
                    ?<button className="btn" onClick={()=>handleAddItem(itemConCat)} style={{width:40,height:40,borderRadius:10,background:"var(--red-light)",border:"2px solid var(--red-border)",color:"var(--red)",fontSize:24,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,fontWeight:700}}>{item.opciones?.length?"›":"+"}</button>
                    :<div style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}}>
                      <button className="btn" onClick={()=>setQty(item.id,qty-1)} style={{width:32,height:32,borderRadius:9,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
                      <span style={{fontSize:17,fontWeight:900,minWidth:22,textAlign:"center",color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif"}}>{qty}</span>
                      <button className="btn" onClick={()=>handleAddItem(itemConCat)} style={{width:32,height:32,borderRadius:9,background:"var(--red)",color:"#fff",fontSize:18,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
                    </div>)}
                </div>
              </div>
            );
          })}
        </div>
      ))}
      </div>{/* end cv-menu-panel */}
      {!verMenuCerrado&&<div className="cv-cart-panel">
        <div className="sh" style={{fontSize:20,color:"var(--text)",paddingBottom:16,marginBottom:16,borderBottom:"2px solid var(--border)"}}>🛒 TU PEDIDO</div>
        {count===0?(
          <div style={{flex:1,display:"flex",flexDirection:"column",alignItems:"center",justifyContent:"center",padding:"40px 0",gap:12,opacity:.5}}>
            <span style={{fontSize:44}}>🍱</span>
            <span style={{fontSize:14,color:"var(--text3)",textAlign:"center"}}>Agregá productos<br/>para comenzar</span>
          </div>
        ):(
          <>
            <div style={{flex:1,overflowY:"auto",marginBottom:16}}>
              {cart.map(c=>(
                <div key={c.cartKey} style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",padding:"12px 0",borderBottom:"1px solid var(--border)"}}>
                  <div style={{flex:1,paddingRight:10}}>
                    <div style={{fontSize:13,fontWeight:600,color:"var(--text)",lineHeight:1.35}}>{c.item.nombre}</div>
                    {c.selecciones&&<div style={{fontSize:11,color:"var(--text3)",marginTop:2}}>{seleccionesLabel(c.item,c.selecciones)}</div>}
                    <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>{fmt(c.precioUnitario??c.item.precio)} c/u</div>
                  </div>
                  <div style={{display:"flex",alignItems:"center",gap:6,flexShrink:0}}>
                    <button className="btn" onClick={()=>setQty(c.cartKey,c.qty-1)} style={{width:26,height:26,borderRadius:7,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:13,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
                    <span style={{fontSize:14,fontWeight:800,minWidth:18,textAlign:"center",color:"var(--red)"}}>{c.qty}</span>
                    <button className="btn" onClick={()=>add(c.item,c.selecciones,c.precioUnitario)} style={{width:26,height:26,borderRadius:7,background:"var(--red)",color:"#fff",fontSize:13,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
                    <span style={{fontSize:13,fontWeight:700,color:"var(--red)",minWidth:64,textAlign:"right"}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
                  </div>
                </div>
              ))}
            </div>
            <div style={{borderTop:"2px solid var(--border)",paddingTop:16,marginTop:"auto"}}>
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:16}}>
                <span className="sh" style={{fontSize:20,color:"var(--text)"}}>TOTAL</span>
                <span className="sh" style={{fontSize:22,color:"var(--red)"}}>{fmt(total)}</span>
              </div>
              <button className="btn" onClick={()=>setStep("checkout")}
                style={{width:"100%",padding:"15px 20px",borderRadius:14,background:"var(--red)",color:"#fff",fontSize:17,fontWeight:800,boxShadow:"0 8px 24px var(--red-glow)",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5,display:"flex",alignItems:"center",justifyContent:"space-between"}}>
                <span style={{background:"rgba(255,255,255,.25)",borderRadius:20,padding:"2px 10px",fontSize:13}}>{count}</span>
                <span>CONFIRMAR PEDIDO</span>
                <span>{fmt(total)}</span>
              </button>
            </div>
          </>
        )}
      </div>}
      {count>0&&!verMenuCerrado&&(
        <div className="cv-bottom-cart" style={{position:"fixed",bottom:0,left:"50%",transform:"translateX(-50%)",width:"100%",maxWidth:480,padding:"10px 14px",background:"rgba(255,255,255,.97)",backdropFilter:"blur(18px)",borderTop:"1px solid var(--border)",zIndex:20}}>
          <button className="btn" onClick={()=>setStep("checkout")}
            style={{width:"100%",padding:"14px 20px",borderRadius:14,background:"var(--red)",color:"#fff",fontSize:17,fontWeight:800,display:"flex",alignItems:"center",justifyContent:"space-between",boxShadow:"0 6px 20px var(--red-glow)",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5}}>
            <span style={{background:"rgba(255,255,255,.25)",borderRadius:20,padding:"3px 11px",fontSize:14}}>{count}</span>
            <span>VER PEDIDO</span><span>{fmt(total)}</span>
          </button>
        </div>
      )}
      {modalItem&&<ItemModal item={modalItem} onClose={()=>setModalItem(null)} onConfirm={(sel,precio,qty=1)=>{for(let i=0;i<qty;i++)add(modalItem,sel,precio);setModalItem(null);}}/>}
    </div>
  );
}


/* ══ ITEM MODAL ════════════════════════════════════════════════ */
function ItemModal({ item, onClose, onConfirm }) {
  const fmt = (n) => `$${Number(n).toLocaleString("es-AR")}`;
  const [selecciones, setSelecciones] = useState(
    (item.opciones||[]).map(g => ({grupoId:g.id, choiceIds:[]}))
  );
  const [qty, setQty] = useState(1);

  const toggle = (grupoId, choiceId, tipo) => {
    setSelecciones(prev => prev.map(s => {
      if (s.grupoId !== grupoId) return s;
      if (tipo === "radio") return {...s, choiceIds:[choiceId]};
      const has = s.choiceIds.includes(choiceId);
      return {...s, choiceIds: has ? s.choiceIds.filter(c=>c!==choiceId) : [...s.choiceIds, choiceId]};
    }));
  };

  const precioActual = calcOpcionesPrice(item, selecciones);
  const canAdd = (item.opciones||[]).every(g => {
    if (!g.obligatorio) return true;
    const sel = selecciones.find(s=>s.grupoId===g.id);
    return sel && sel.choiceIds.length > 0;
  });

  return (
    <div style={{position:"fixed",inset:0,zIndex:100,display:"flex",alignItems:"flex-end",justifyContent:"center",background:"rgba(0,0,0,.55)"}} onClick={onClose}>
      <div className="slide-up" style={{background:"var(--surface)",borderRadius:"20px 20px 0 0",width:"100%",maxWidth:480,maxHeight:"90vh",overflow:"hidden",display:"flex",flexDirection:"column"}} onClick={e=>e.stopPropagation()}>
        {/* Header */}
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"16px 18px 12px",borderBottom:"1px solid var(--border)",flexShrink:0}}>
          <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:17,fontWeight:700,color:"var(--text)",marginBottom:2}}>{item.nombre}</div>
            {item.desc&&<div style={{fontSize:12,color:"var(--text3)",lineHeight:1.4}}>{item.desc}</div>}
          </div>
          <button className="btn" onClick={onClose} style={{width:32,height:32,borderRadius:"50%",background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text3)",fontSize:18,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginLeft:12}}>×</button>
        </div>
        {/* Imagen si tiene */}
        {item.imagen&&<div style={{width:"100%",height:180,overflow:"hidden",flexShrink:0}}><img src={item.imagen} alt={item.nombre} loading="lazy" style={{width:"100%",height:"100%",objectFit:"cover"}}/></div>}
        {/* Opciones */}
        <div style={{overflowY:"auto",flex:1,padding:"0 0 8px"}}>
          {(item.opciones||[]).map(grupo => (
            <div key={grupo.id} style={{borderBottom:"1px solid var(--border)"}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"14px 18px 10px"}}>
                <div style={{fontSize:14,fontWeight:700,color:"var(--text)"}}>{grupo.nombre}</div>
                {grupo.obligatorio&&<span style={{fontSize:10,fontWeight:700,color:"#fff",background:"var(--red)",padding:"2px 8px",borderRadius:20}}>Obligatorio</span>}
              </div>
              {grupo.choices.map(choice => {
                const sel = selecciones.find(s=>s.grupoId===grupo.id);
                const isSelected = sel?.choiceIds.includes(choice.id);
                const noDisp = choice.disponible === false;
                return (
                  <div key={choice.id} onClick={()=>!noDisp&&toggle(grupo.id,choice.id,grupo.tipo)}
                    style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"11px 18px",borderTop:"1px solid var(--border)",cursor:noDisp?"not-allowed":"pointer",opacity:noDisp?.4:1,background:isSelected?"var(--red-light)":"transparent",transition:"background .15s"}}>
                    <div style={{display:"flex",alignItems:"center",gap:10}}>
                      <div style={{width:20,height:20,borderRadius:grupo.tipo==="radio"?"50%":"5px",border:`2px solid ${isSelected?"var(--red)":"var(--border2)"}`,background:isSelected?"var(--red)":"transparent",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,transition:"all .15s"}}>
                        {isSelected&&<div style={{width:8,height:8,borderRadius:grupo.tipo==="radio"?"50%":"2px",background:"#fff"}}/>}
                      </div>
                      <div>
                        <div style={{fontSize:13,fontWeight:isSelected?600:400,color:noDisp?"var(--text4)":"var(--text)"}}>{choice.nombre}</div>
                        {noDisp&&<div style={{fontSize:11,color:"var(--text4)"}}>No disponible</div>}
                      </div>
                    </div>
                    <div style={{fontSize:13,fontWeight:600,color:isSelected?"var(--red)":"var(--text3)",flexShrink:0,marginLeft:8}}>
                      {choice.precio>0?(grupo.tipo==="checkbox"?`+ ${fmt(choice.precio)}`:fmt(choice.precio)):"Incluido"}
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        {/* Footer */}
        <div style={{padding:"12px 18px",borderTop:"1px solid var(--border)",flexShrink:0}}>
          {!(item.opciones||[]).some(g=>g.obligatorio)&&(
            <div style={{display:"flex",alignItems:"center",justifyContent:"center",gap:16,marginBottom:12}}>
              <button className="btn" onClick={()=>setQty(q=>Math.max(1,q-1))}
                style={{width:36,height:36,borderRadius:10,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:22,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
              <span style={{fontSize:20,fontWeight:800,minWidth:28,textAlign:"center",color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif"}}>{qty}</span>
              <button className="btn" onClick={()=>setQty(q=>q+1)}
                style={{width:36,height:36,borderRadius:10,background:"var(--red)",color:"#fff",fontSize:22,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
            </div>
          )}
          <button className="btn" onClick={()=>canAdd&&onConfirm(selecciones,precioActual,qty)}
            style={{width:"100%",padding:"14px 0",borderRadius:14,background:canAdd?"var(--red)":"var(--border)",color:canAdd?"#fff":"var(--text4)",fontSize:16,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5,transition:"all .2s",cursor:canAdd?"pointer":"not-allowed"}}>
            {canAdd?`AGREGAR ${qty>1?`${qty}x `:""} · ${fmt(precioActual*qty)}`:"Completá las opciones obligatorias"}
          </button>
        </div>
      </div>
    </div>
  );
}


/* ══ TICKET BTN (con descuento) ══════════════════════════════ */
// Botón "Ticket" de un pedido: permite aplicar un descuento (cambia el total y lo que cuenta la caja)
// y anotar una seña/adelanto (solo se imprime "resta pagar"). onGuardado(pedidoActualizado) avisa al panel.
function TicketBtn({ order, onGuardado }) {
  const [open, setOpen] = useState(false);
  const reglaActual = parseRegla(order.descuento_regla);
  const [tipo, setTipo] = useState(reglaActual?.tipo || "monto");
  const [valor, setValor] = useState(reglaActual ? String(reglaActual.valor) : "");
  const [adelanto, setAdelanto] = useState("");
  const [guardando, setGuardando] = useState(false);
  const fmt = (n) => `$${Number(n||0).toLocaleString("es-AR")}`;
  // Ahorro por precios de promo (ya está incluido en el total; solo se informa)
  const ahorroPromo = (order.items||[]).reduce((s,c) => {
    if (!c.item) return s;
    const precioUnitario = c.precioUnitario ?? (c.selecciones?.length ? calcOpcionesPrice(c.item, c.selecciones) : c.item.precio);
    const precioBase = c.selecciones?.length ? calcOpcionesPrice(c.item, c.selecciones) : c.item.precio;
    const diff = precioBase - precioUnitario;
    return diff > 0 && !c.item.porKilo ? s + diff * c.qty : s;
  }, 0);
  const base = totalSinDescuento(order);
  const calc = calcularDescuento([order], { tipo, valor: Number(valor) || 0 });
  const nuevoTotal = calc.cambios[0].total;
  const sena = Math.max(0, Number(adelanto) || 0);
  const cambiaDescuento = calc.monto !== Number(order.descuento || 0);

  const abrir = () => { const r = parseRegla(order.descuento_regla); setTipo(r?.tipo || "monto"); setValor(r ? String(r.valor) : ""); setAdelanto(""); setOpen(true); };

  const imprimir = async () => {
    let o = order;
    if (cambiaDescuento) {
      setGuardando(true);
      const c = calc.cambios[0];
      const extra = order.pago === "mixto" ? { pago: "efectivo", pago_detalle: null } : {};
      const { error } = await supabase.from("orders").update({ total: c.total, descuento: c.descuento, descuento_regla: c.descuento_regla, ...extra }).eq("id", order.id);
      setGuardando(false);
      if (error) { alert("No se pudo guardar el descuento: " + error.message); return; }
      o = { ...order, total: c.total, descuento: c.descuento, descuento_regla: c.descuento_regla, ...extra };
      if (extra.pago) alert("El pedido era pago con varios medios y el total cambió: volvé a cargar cómo pagó.");
      onGuardado?.(o);
    }
    printTicket(o, sena, ahorroPromo);
    setOpen(false);
  };

  if (!open) return (
    <button className="btn" onClick={abrir}
      style={{flex:1,padding:"10px 14px",borderRadius:10,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
      <Icon name="imprimir" size={14}/>Ticket
    </button>
  );

  const fila = (l, v, color="var(--text3)") => <div style={{display:"flex",justifyContent:"space-between",fontSize:13,color,marginBottom:4}}><span>{l}</span><span>{v}</span></div>;
  return (
    <div className="slide-up" style={{position:"fixed",inset:0,zIndex:200,background:"rgba(0,0,0,.5)",display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
      <div style={{background:"var(--surface)",borderRadius:14,padding:20,width:"100%",maxWidth:360,boxShadow:"0 20px 60px rgba(0,0,0,.3)"}}>
        <div style={{fontSize:18,fontWeight:700,color:"var(--text)",marginBottom:14,display:"flex",alignItems:"center",gap:8}}><Icon name="imprimir" size={18}/>Imprimir ticket</div>
        <DescuentoInput tipo={tipo} setTipo={setTipo} valor={valor} setValor={setValor}/>
        <div style={{marginBottom:14}}>
          <div style={{fontSize:13,fontWeight:600,color:"var(--text2)",marginBottom:6}}>Seña / adelanto ya pagado <span style={{fontWeight:400,color:"var(--text4)"}}>(solo se imprime)</span></div>
          <input type="number" min="0" inputMode="numeric" value={adelanto} onChange={e=>setAdelanto(e.target.value)} placeholder="$ 0"
            style={{width:"100%",padding:"10px 12px",background:"var(--surface)",border:"1px solid var(--border2)",borderRadius:10,fontSize:16,color:"var(--text)"}}/>
        </div>
        <div style={{background:"var(--bg2)",borderRadius:10,padding:"12px 14px",marginBottom:14}}>
          {fila("Precio del pedido", fmt(base))}
          {calc.monto>0&&fila(`Descuento${tipo==="porcentaje"?` (${Number(valor)}%)`:""}`, "− "+fmt(calc.monto), "#B45309")}
          <div style={{display:"flex",justifyContent:"space-between",fontWeight:700,fontSize:17,borderTop:"1px solid var(--border)",paddingTop:8,marginTop:4}}>
            <span>Total</span><span>{fmt(nuevoTotal)}</span>
          </div>
          {sena>0&&<div style={{display:"flex",justifyContent:"space-between",fontWeight:700,fontSize:14,marginTop:6,color:"var(--text2)"}}><span>Resta pagar</span><span>{fmt(Math.max(0,nuevoTotal-sena))}</span></div>}
          {cambiaDescuento&&<div style={{fontSize:11,color:"var(--text3)",marginTop:8}}>El descuento se guarda en el pedido: la caja va a contar {fmt(nuevoTotal)}.</div>}
        </div>
        <div style={{display:"flex",gap:8}}>
          <button className="btn" onClick={()=>setOpen(false)}
            style={{flex:1,padding:"12px 0",borderRadius:10,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontSize:14,fontWeight:600}}>Cancelar</button>
          <button className="btn" onClick={imprimir} disabled={guardando}
            style={{flex:2,padding:"12px 0",borderRadius:10,background:"#18181B",color:"#fff",fontSize:14,fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
            <Icon name="imprimir" size={15}/>{guardando?"Guardando...":cambiaDescuento?"Guardar e imprimir":"Imprimir"}
          </button>
        </div>
      </div>
    </div>
  );
}

// Campo de descuento: en pesos o en porcentaje
function DescuentoInput({ tipo, setTipo, valor, setValor }) {
  return (
    <div style={{marginBottom:14}}>
      <div style={{fontSize:13,fontWeight:600,color:"var(--text2)",marginBottom:6}}>Descuento</div>
      <div style={{display:"flex",gap:6}}>
        <div style={{display:"flex",background:"var(--surface2)",borderRadius:9,padding:3,gap:2,flexShrink:0}}>
          {[{k:"monto",l:"$"},{k:"porcentaje",l:"%"}].map(t=>(
            <button key={t.k} className="btn" onClick={()=>setTipo(t.k)} aria-label={t.k==="monto"?"Descuento en pesos":"Descuento en porcentaje"}
              style={{width:40,padding:"7px 0",borderRadius:7,fontSize:15,fontWeight:700,background:tipo===t.k?"var(--surface)":"transparent",color:tipo===t.k?"var(--text)":"var(--text3)",boxShadow:tipo===t.k?"0 1px 3px rgba(0,0,0,.1)":"none"}}>{t.l}</button>
          ))}
        </div>
        <input type="number" min="0" inputMode="numeric" value={valor} onChange={e=>setValor(e.target.value)} aria-label="Valor del descuento"
          placeholder={tipo==="porcentaje"?"Ej: 10":"Ej: 5000"}
          style={{flex:1,minWidth:0,padding:"10px 12px",background:"var(--surface)",border:"1px solid var(--border2)",borderRadius:10,fontSize:16,color:"var(--text)"}}/>
        {valor!==""&&<button className="btn" onClick={()=>setValor("")} style={{padding:"0 12px",borderRadius:10,border:"1px solid var(--border2)",background:"var(--surface)",color:"var(--text3)",fontSize:12,fontWeight:600}}>Quitar</button>}
      </div>
    </div>
  );
}

const calcAutoDescuento = (order) => (order.items||[]).reduce((s,c) => {
  if (!c.item) return s;
  const precioUnitario = c.precioUnitario ?? (c.selecciones?.length ? calcOpcionesPrice(c.item, c.selecciones) : c.item.precio);
  const precioBase = c.selecciones?.length ? calcOpcionesPrice(c.item, c.selecciones) : c.item.precio;
  const diff = precioBase - precioUnitario;
  return diff > 0 ? s + diff * c.qty : s;
}, 0);


// ── Categorías por área ──────────────────────────────────────────────────
const CAT_FRIA     = ["rolls","nigiri","combinados","temaki","ceviche","vegetarianos"];
const CAT_CALIENTE = ["teppan","wok","aperitivos"];

// ── ESC/POS ────────────────────────────────────────────────────────────────
const PRINTER_NAME = "CAJA";
const _E = '\x1B', _G = '\x1D';
const EP = {
  INIT:   _E+'@',
  CUT:    _G+'V\x42\x00',
  FEED:   n => _E+'d'+String.fromCharCode(n),
  LEFT:   _E+'a\x00',
  CENTER: _E+'a\x01',
  BOLD1:  _E+'E\x01',
  BOLD0:  _E+'E\x00',
  NORM:   _E+'!\x00',
  TALL:   _E+'!\x10',
  BIG:    _E+'!\x30',
  LF:     '\x0A',
};
const PW = 32;
const noAcc = s => String(s)
  .replace(/[áàäâ]/gi,'a').replace(/[éèëê]/gi,'e')
  .replace(/[íìïî]/gi,'i').replace(/[óòöô]/gi,'o')
  .replace(/[úùüû]/gi,'u').replace(/[ñ]/gi,'n');
const epLine = (ch='-') => ch.repeat(PW)+EP.LF;
const epCols = (l,r,w=PW) => { const rs=String(r); const ls=noAcc(l).substring(0,w-rs.length); return ls.padEnd(w-rs.length)+rs+EP.LF; };
const epCtr  = t => { const s=noAcc(t).substring(0,PW); return ' '.repeat(Math.max(0,Math.floor((PW-s.length)/2)))+s+EP.LF; };
const epWrap = (text, width=PW, indent='') => {
  const clean = noAcc(String(text||''));
  if (!clean) return '';
  const words = clean.split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const lineIndent = lines.length ? indent : '';
    const candidate = cur ? cur + ' ' + w : lineIndent + w;
    if (candidate.length <= width) {
      cur = candidate;
      continue;
    }
    if (cur) lines.push(cur);
    let rest = w;
    const idt = lines.length ? indent : '';
    const room = Math.max(1, width - idt.length);
    while (rest.length > room) {
      lines.push((lines.length ? indent : '') + rest.substring(0, room));
      rest = rest.substring(room);
    }
    cur = (lines.length ? indent : '') + rest;
  }
  if (cur) lines.push(cur);
  return lines.join(EP.LF) + EP.LF;
};

const buildTicketEscPos = (order, adelanto=0, ahorroPromo=0) => {
  const fmt = n => '$'+Number(n).toLocaleString('es-AR');
  const fecha = new Date(Number(order.created_at)).toLocaleDateString('es-AR',{day:'numeric',month:'numeric',year:'numeric'});
  const hora  = new Date(Number(order.created_at)).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hour12:false});
  const dir = [order.calle,order.numero,order.entrecalle?'e/'+order.entrecalle:'',order.piso,order.barrio].filter(Boolean).join(' ');
  let t = EP.INIT+EP.CENTER+EP.BOLD1+EP.TALL;
  t += 'SHAKO SUSHI'+EP.LF;
  t += EP.NORM+EP.BOLD0;
  t += epCtr('Hudson Plaza Comercial, Berazategui');
  t += epCtr('<< Aceptacion de Consumo >>');
  t += epCtr('<<< No valido como comp. fiscal >>>');
  t += EP.LEFT+epLine();
  t += noAcc('Fecha: '+fecha+' - '+hora)+EP.LF;
  t += 'Pedido: '+order.id.slice(-5).toUpperCase()+EP.LF;
  t += epLine();
  t += noAcc('Cliente: '+(order.nombre||'').toUpperCase())+EP.LF;
  if (dir) t += epWrap('Dir: '+dir.toUpperCase(), PW, '     ');
  if (order.telefono) t += 'TE: '+order.telefono+EP.LF;
  if (order.pago)     t += 'Pago: '+order.pago.toUpperCase()+EP.LF;
  if (order.repartidor) t += noAcc('Rep.: '+order.repartidor)+EP.LF;
  if (order.notas)    t += epWrap('Nota: '+order.notas, PW, '      ');
  t += epLine();
  t += epCols('DESCRIPCION','IMPORTE');
  t += epLine();
  (order.items||[]).forEach(c => {
    const precio = c.precioUnitario ?? c.item.precio;
    const nombre = noAcc(c.item.nombre||c.item.nome||'').toUpperCase().substring(0,18);
    t += epCols(c.qty+'x '+nombre, fmt(precio*c.qty));
    if (c.selecciones?.length) {
      seleccionesLines(c.item,c.selecciones).forEach(l => {
        if (l) t += '  '+noAcc(l).substring(0,PW-2)+EP.LF;
      });
    }
  });
  t += epLine();
  const subOrd = Number(order.subtotal||order.total)||0;
  const envOrd = Number(order.envio||0)||0;
  const descOrden = Math.max(0, subOrd + envOrd - Number(order.total||0));
  t += epCols('Subtotal:', fmt(subOrd));
  if (descOrden>0)     t += epCols('Descuento:', '- '+fmt(descOrden));
  t += epCols('Envio:', fmt(envOrd));
  t += epLine();
  t += EP.BOLD1+EP.TALL;
  t += epCols('TOTAL:', fmt(Number(order.total)));
  t += EP.NORM+EP.BOLD0;
  if (adelanto>0) {
    t += epCols('Sena/adelanto:', '- '+fmt(adelanto));
    t += EP.BOLD1+epCols('RESTA PAGAR:', fmt(Math.max(0,Number(order.total)-adelanto)))+EP.BOLD0;
  }
  if (ahorroPromo>0) t += EP.CENTER+'Ahorraste '+fmt(ahorroPromo)+' con promos'+EP.LF+EP.LEFT;
  t += EP.FEED(4)+EP.CUT;
  return t;
};

const buildKitchenEscPos = (titulo, items, order) => {
  const hora = new Date(Number(order.created_at)).toLocaleTimeString('es-AR',{hour:'2-digit',minute:'2-digit',hour12:false});
  const nro  = order.id.slice(-5).toUpperCase();
  let t = EP.INIT+EP.CENTER+EP.BOLD1+EP.BIG;
  t += noAcc(titulo)+EP.LF;
  t += EP.NORM+EP.BOLD0+'SHAKO SUSHI'+EP.LF;
  t += EP.LEFT+epLine('=');
  t += EP.BOLD1+'Pedido: #'+nro+' - '+hora+EP.LF+EP.BOLD0;
  if (order.nombre)  t += noAcc('Cliente: '+order.nombre.toUpperCase())+EP.LF;
  if (order.mesa_id) t += 'Mesa: '+order.mesa_id.replace('mv','V').replace('m','')+EP.LF;
  if (order.notas)   t += epWrap('NOTA: '+order.notas, PW, '      ');
  t += epLine('=');
  items.forEach(c => {
    t += EP.BOLD1+EP.TALL+c.qty+'x '+noAcc(c.item.nombre||c.item.nome||'').toUpperCase().substring(0,22)+EP.LF+EP.NORM+EP.BOLD0;
    if (c.selecciones?.length) {
      seleccionesLines(c.item,c.selecciones).forEach(l => {
        if (l) t += '   '+noAcc(l).substring(0,PW-3)+EP.LF;
      });
    }
    t += epLine();
  });
  t += EP.FEED(4)+EP.CUT;
  return t;
};

// Si QZ Tray no responde (ej: celular o compu sin el programa), conectar tarda ~8 s:
// durante el minuto siguiente se imprime directo con la ventana del navegador.
let qzSinConexionHasta = 0;
const qzPrint = async (escpos) => {
  if (Date.now() < qzSinConexionHasta) return false;
  try {
    if (!window.qz || !window.qz.websocket.isActive()) {
      await window.qz.websocket.connect();
    }
    const config = window.qz.configs.create(PRINTER_NAME);
    await window.qz.print(config, [{type:"raw", format:"command", flavor:"plain", data:escpos}]);
    return true;
  } catch(e) {
    console.warn("QZ Tray no disponible, usando window.print:", e);
    qzSinConexionHasta = Date.now() + 60000;
    return false;
  }
};

const printWithFallback = async (html, escpos) => {
  const qzOk = await qzPrint(escpos);
  if (!qzOk) {
    const win = window.open("","_blank","width=400,height=600");
    if (!win) { alert("Habilitá los popups para imprimir"); return; }
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(()=>{ win.print(); win.close(); }, 400);
  }
};

const printKitchenTickets = (order) => {
  const hora = new Date(Number(order.created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false});
  const pedidoNro = order.id.slice(-5).toUpperCase();

  const buildKitchenHtml = (titulo, emoji, items) => {
    if (!items.length) return null;
    const itemsHtml = items.map(c => {
      const lines = c.selecciones?.length ? seleccionesLines(c.item,c.selecciones) : [];
      const linesHtml = lines.map(l=>`<div style="font-size:11px;color:#555;padding-left:8px">${l}</div>`).join("");
      return `<div style="margin:6px 0;padding:4px 0;border-bottom:1px dashed #ccc">
        <div style="font-size:14px;font-weight:bold">${c.qty}x ${(c.item.nombre||c.item.nome||'').toUpperCase()}</div>
        ${linesHtml}
      </div>`;
    }).join("");
    return `<!DOCTYPE html><html><head><meta charset="UTF-8">
    <style>* { margin:0; padding:0; box-sizing:border-box; }
    body { font-family:'Courier New',monospace; font-size:12px; width:72mm; color:#000; padding:4mm 2mm; }
    .center{text-align:center} .bold{font-weight:bold} .line{border-top:2px solid #000;margin:6px 0}
    @page{margin:2mm;size:80mm auto}</style></head><body>
    <div class="center bold" style="font-size:16px">${emoji} ${titulo}</div>
    <div class="center">SHAKO SUSHI</div>
    <div class="line"></div>
    <div class="bold">Pedido: #${pedidoNro} — ${hora}</div>
    ${order.nombre?`<div>Cliente: ${order.nombre.toUpperCase()}</div>`:""}
    ${order.mesa_id?`<div>Mesa: ${order.mesa_id.replace("mv","V").replace("m","")}</div>`:""}
    ${order.notas?`<div style="border:1px solid #000;padding:4px;margin-top:4px">Nota: ${order.notas}</div>`:""}
    <div class="line"></div>${itemsHtml}<div class="line"></div>
    <br/><br/></body></html>`;
  };

  const allItems = order.items || [];
  const getCatId = c => c.item?.catId || c.catId || "";
  const itemsFria     = allItems.filter(c => CAT_FRIA.includes(getCatId(c)));
  const itemsCaliente = allItems.filter(c => CAT_CALIENTE.includes(getCatId(c)));
  const hasCatId = allItems.some(c => getCatId(c));

  if (!hasCatId) {
    const html = buildKitchenHtml("COCINA", "", allItems);
    if (html) printWithFallback(html, buildKitchenEscPos("COCINA", allItems, order));
    return;
  }

  [{titulo:"COCINA FRIA", emoji:"", items:itemsFria},{titulo:"COCINA CALIENTE", emoji:"", items:itemsCaliente}]
    .filter(t => t.items.length > 0)
    .forEach(({titulo, emoji, items}, idx) => {
      setTimeout(() => {
        printWithFallback(buildKitchenHtml(titulo, emoji, items), buildKitchenEscPos(titulo, items, order));
      }, idx * 800);
    });
};

// adelanto: seña ya pagada (solo se informa en el papel, no cambia la venta). ahorroPromo: solo informativo.
const printTicket = (order, adelanto=0, ahorroPromo=0) => {
  const fmt = (n) => `$${Number(n).toLocaleString("es-AR")}`;
  const fecha = new Date(Number(order.created_at)).toLocaleDateString("es-AR",{day:"numeric",month:"numeric",year:"numeric"});
  const hora  = new Date(Number(order.created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false});
  const dir = [order.calle, order.numero, order.entrecalle?"e/"+order.entrecalle:"", order.piso, order.barrio].filter(Boolean).join(" ");
  const itemsHtml = (order.items||[]).map(c => {
    const precio = c.precioUnitario ?? c.item.precio;
    const lines = c.selecciones?.length ? seleccionesLines(c.item,c.selecciones) : [];
    const linesHtml = lines.map(l=>`<div style="font-size:9px;color:#555;padding-left:8px">${l}</div>`).join("");
    return `<div style="display:flex;justify-content:space-between;margin:2px 0">
      <span>${c.qty}x ${(c.item.nombre||c.item.nome||'').toUpperCase().substring(0,20)}</span>
      <span>${fmt(precio*c.qty)}</span>
    </div>${linesHtml}`;
  }).join("");
  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8">
  <style>* { margin:0; padding:0; box-sizing:border-box; }
  body { font-family:'Courier New',monospace; font-size:11px; width:72mm; color:#000; padding:4mm 2mm; }
  .center{text-align:center} .bold{font-weight:bold} .line{border-top:1px dashed #000;margin:4px 0}
  .row{display:flex;justify-content:space-between} .total{font-size:14px;font-weight:bold}
  @page{margin:2mm;size:80mm auto}</style></head><body>
  <div class="center bold" style="font-size:13px">SHAKO SUSHI</div>
  <div class="center" style="font-size:9px">Hudson Plaza Comercial, Berazategui</div>
  <div class="center" style="font-size:9px">&lt;&lt; Aceptacion de Consumo &gt;&gt;</div>
  <div class="center" style="font-size:9px">&lt;&lt;&lt; No valido como comp. fiscal &gt;&gt;&gt;</div>
  <div class="line"></div>
  <div>Fecha: ${fecha} - ${hora}</div>
  <div>Pedido: ${order.id.slice(-5).toUpperCase()}</div>
  <div class="line"></div>
  <div>Cliente: ${(order.nombre||"").toUpperCase()}</div>
  ${dir?`<div>Direccion: ${dir.toUpperCase()}</div>`:""}
  ${order.telefono?`<div>TE: ${order.telefono}</div>`:""}
  ${order.pago?`<div>Pago: ${order.pago.toUpperCase()}</div>`:""}
  ${order.repartidor?`<div>Rep.: ${order.repartidor}</div>`:""}
  ${order.notas?`<div>Nota: ${order.notas}</div>`:""}
  <div class="line"></div>
  <div class="row"><span>Cant. Descripcion</span><span>Importe</span></div>
  <div class="line"></div>
  ${itemsHtml}
  <div class="line"></div>
  <div class="row"><span>Subtotal:</span><span>${fmt(order.subtotal||order.total)}</span></div>
  ${(()=>{const so=Number(order.subtotal||order.total)||0,eo=Number(order.envio||0)||0,d=Math.max(0,so+eo-Number(order.total||0));return d>0?`<div class="row"><span>Descuento:</span><span>- ${fmt(d)}</span></div>`:"";})()}
  <div class="row"><span>Envio:</span><span>${fmt(order.envio||0)}</span></div>
  <div class="line"></div>
  <div class="row total"><span>TOTAL:</span><span>${fmt(Number(order.total))}</span></div>
  ${adelanto>0?`<div class="row"><span>Sena/adelanto pagado:</span><span>- ${fmt(adelanto)}</span></div><div class="row total"><span>RESTA PAGAR:</span><span>${fmt(Math.max(0,Number(order.total)-adelanto))}</span></div>`:""}
  ${ahorroPromo>0?`<div class="center" style="font-size:9px;margin-top:4px">Ahorraste ${fmt(ahorroPromo)} con promociones</div>`:""}
  <div class="line"></div><br/></body></html>`;
  printWithFallback(html, buildTicketEscPos(order, adelanto, ahorroPromo));
};

function AdminView({ onExit, menu, saveMenu, appConfig=CONFIG, saveAppConfig }) {
  const [orders,     setOrders]     = useState([]);
  const [filter,     setFilter]     = useState("activos");
  const [expandedId, setExpandedId] = useState(null);
  const [splitPayId, setSplitPayId] = useState(null);
  const [showNewOrder, setShowNewOrder] = useState(false);
  const [nuevoPedidoMesaId, setNuevoPedidoMesaId] = useState(null);
  const [mesasData, setMesasData] = useState([]);
  const [totalEntregados, setTotalEntregados] = useState(null); // total histórico, contado en Supabase
  // Pestaña Historial: se pide a Supabase de a 50 (con buscador), así se puede ver todo sin bajar todo
  const [histOrders,  setHistOrders]  = useState([]);
  const [histHasMore, setHistHasMore] = useState(false);
  const [histLoading, setHistLoading] = useState(false);
  const [histSearch,  setHistSearch]  = useState("");
  const histReq = useRef(0);
  const [editOrderId, setEditOrderId] = useState(null);
  const [editOrderRespaldo, setEditOrderRespaldo] = useState(null); // el pedido tal cual lo tenía la vista de mesas
  const [mesaAbierta, setMesaAbierta] = useState(null);   // mesa que queda abierta al volver de cargar un pedido
  const [mesasRecargar, setMesasRecargar] = useState(0);
  const [navVuelta, setNavVuelta] = useState(0); // tocar una sección del menú de arriba vuelve a su pantalla inicial
  const repartidorOverrides = useRef({}); // persists through polling cycles
  const ordersRef = useRef([]); // copia de orders para el poll (que corre fuera del render)

  const [caja,         setCaja]         = useState(null);
  const [cajaLoading,  setCajaLoading]  = useState(false);
  const [historialCaja,setHistorialCaja] = useState([]);
  const [cajaVista,    setCajaVista]     = useState("hoy"); // 'hoy' | 'semana' | 'mes'

  // Cierra sola una caja de un día anterior que quedó abierta. Igual guarda sus ventas.
  // Si nunca se hizo el arqueo, no se calcula diferencia (no se sabe cuánto efectivo había).
  // Si era una caja reabierta, conserva el monto contado en el cierre original.
  const autoCerrarCaja = async (c) => {
    let extra = {};
    const montoCierre = c.monto_cierre != null ? Number(c.monto_cierre) : null;
    try {
      const { ventas } = await ventasDelDiaDB(c.fecha);
      const esperado = efectivoEsperado(c, ventas.efectivo);
      extra = {
        total_ventas: ventas.total, ventas_efectivo: ventas.efectivo,
        ventas_transferencia: ventas.transferencia, ventas_tarjeta: ventas.tarjeta,
        esperado, diferencia: montoCierre != null ? montoCierre - esperado : null,
      };
    } catch { /* sin conexión: se cierra igual, sin totales */ }
    const nota = montoCierre != null ? "Re-cerrada automáticamente (había quedado reabierta)" : "Cerrada automáticamente por cambio de día (sin arqueo)";
    await supabase.from("caja").update({
      estado: "cerrada", ...extra,
      notas_cierre: (c.notas_cierre ? c.notas_cierre+"\n" : "") + nota,
    }).eq("id", c.id).eq("estado", "abierta");
  };

  const loadCaja = useCallback(async () => {
    // "hoy" = día de negocio (corte 06:00 AM), así la caja sigue activa aunque sean las 00:30.
    const hoy = fechaNegocio();
    const {data: abiertas, error} = await supabase.from("caja").select("*").eq("estado","abierta").order("id",{ascending:false});
    if (error) return; // sin conexión: se mantiene lo que se está viendo
    // Las de días anteriores se cierran solas. Excepción: una caja reabierta HOY para corregir algo.
    const viejas = (abiertas||[]).filter(c => c.fecha < hoy && !(c.reabierta_el && c.reabierta_el >= hoy));
    for (const c of viejas) await autoCerrarCaja(c);
    const vigentes = (abiertas||[]).filter(c => !viejas.includes(c));
    const deHoy = vigentes.find(c => c.fecha === hoy);
    if (deHoy) { setCaja(deHoy); return; }
    if (vigentes.length) { setCaja(vigentes[0]); return; } // caja de otro día reabierta para corregir
    const {data: reciente} = await supabase.from("caja").select("*").eq("fecha", hoy).order("id",{ascending:false}).limit(1);
    setCaja(reciente && reciente.length > 0 ? reciente[0] : null);
  }, []);

  const loadHistorialCaja = useCallback(async () => {
    // Último mes de caja
    const hace30 = new Date();
    hace30.setDate(hace30.getDate()-30);
    const {data, error} = await supabase.from("caja").select("*").gte("fecha", fechaLocal(hace30))
      .order("fecha", {ascending:false}).order("id", {ascending:false});
    if (!error) setHistorialCaja(data || []);
  }, []);

  const abrirCaja = async (monto, notas) => {
    setCajaLoading(true);
    try {
      const hoy = fechaNegocio();
      await loadCaja(); // si la de ayer quedó abierta, se cierra sola acá
      const {data: abiertas, error: e1} = await supabase.from("caja").select("id,fecha").eq("estado","abierta");
      if (e1) throw e1;
      if ((abiertas||[]).length > 0) {
        const a = abiertas[0];
        alert(a.fecha === hoy
          ? "Ya hay una caja abierta hoy (la abrieron desde otro dispositivo). Te la muestro."
          : `Todavía está abierta la caja del ${fechaCorta(a.fecha)}, que se reabrió para corregir algo.\n\nCerrala primero y después abrí la de hoy.`);
        await loadCaja();
        return { ok:false };
      }
      // Una sola caja por día: si ya se cerró hoy, se reabre esa (abrir otra duplica las ventas del día)
      const {data: cerradaHoy} = await supabase.from("caja").select("id,hora_cierre").eq("fecha", hoy).eq("estado","cerrada").order("id",{ascending:false}).limit(1);
      if (cerradaHoy && cerradaHoy.length > 0) {
        if (window.confirm(`La caja de hoy ya se cerró${cerradaHoy[0].hora_cierre?" a las "+cerradaHoy[0].hora_cierre:""}.\n\nNo se puede abrir otra caja el mismo día porque se duplicarían las ventas.\n\n¿Querés REABRIR la caja de hoy? (te va a pedir el PIN)`)) {
          await reabrirCaja(cerradaHoy[0].id);
        }
        return { ok:false };
      }
      const {data, error} = await supabase.from("caja").insert({
        fecha:hoy, estado:"abierta", hora_apertura:horaAhora(), monto_apertura:Number(monto),
        notas_apertura:notas, movimientos:[], created_at:Date.now(),
      }).select().single();
      if (error) throw error;
      setCaja(data);
      await loadHistorialCaja();
      return { ok:true };
    } catch (e) {
      if (e?.code === "23505") { alert("Ya hay otra caja abierta (la abrieron desde otro dispositivo). Te la muestro."); await loadCaja(); return { ok:false }; }
      alert("No se pudo abrir la caja: " + (e?.message || "error de conexión") + "\n\nRevisá internet e intentá de nuevo.");
      return { ok:false };
    } finally {
      setCajaLoading(false);
    }
  };

  const agregarMovimiento = async (tipo, monto, descripcion) => {
    if (!caja) return { ok:false, error:"No hay caja abierta" };
    const mov = { tipo, monto: Number(monto), descripcion: descripcion.trim() || (tipo==="salida"?"Retiro de efectivo":"Entrada de efectivo"), hora: horaAhora() };
    // Re-fetch latest movimientos from DB to avoid clobbering concurrent writes / stale local state
    const { data: fresh, error: fetchErr } = await supabase.from("caja").select("movimientos,estado").eq("id", caja.id).single();
    if (fetchErr) return { ok:false, error:"No se pudo leer la caja: "+fetchErr.message };
    if (fresh?.estado !== "abierta") { await loadCaja(); return { ok:false, error:"La caja ya no está abierta" }; }
    const nuevos = [...(fresh?.movimientos || []), mov];
    const { data, error } = await supabase.from("caja").update({ movimientos: nuevos }).eq("id", caja.id).select().single();
    if (error) return { ok:false, error:error.message };
    if (data) setCaja(data);
    await loadHistorialCaja();
    return { ok:true };
  };

  // Antes de mostrar el formulario de cierre: traer todo fresco de Supabase para que el esperado sea el real.
  const prepararCierre = async () => {
    await Promise.all([loadOrders(), loadMesas(), loadCaja()]);
  };

  const cerrarCaja = async (monto, notas, esperadoMostrado) => {
    if (!caja) return { ok:false };
    setCajaLoading(true);
    try {
      const {data: fresca, error: e1} = await supabase.from("caja").select("*").eq("id", caja.id).single();
      if (e1) throw e1;
      if (fresca.estado !== "abierta") {
        alert("Esta caja ya estaba cerrada (la cerraron desde otro dispositivo).");
        setCaja(fresca); await loadHistorialCaja();
        return { ok:true };
      }
      // Los números se calculan directo de Supabase, no de lo que tenga cargado la pantalla
      const { ventas } = await ventasDelDiaDB(fresca.fecha);
      const esperado = efectivoEsperado(fresca, ventas.efectivo);
      const montoCierre = Number(monto);
      if (esperadoMostrado != null && esperado !== esperadoMostrado) {
        const ok = window.confirm(`Mientras cerrabas cambió algo (un pedido o un movimiento).\n\nEfectivo esperado actualizado: ${fmt(esperado)} (antes decía ${fmt(esperadoMostrado)}).\nContaste: ${fmt(montoCierre)} → diferencia ${montoCierre-esperado>0?"+":""}${fmt(montoCierre-esperado)}.\n\n¿Cerrar igual?`);
        if (!ok) { await prepararCierre(); return { ok:false }; }
      }
      const notasFinales = (fresca.notas_cierre||"").includes("Reabierta")
        ? `${fresca.notas_cierre}\n${notas||"(re-cerrada)"}`.trim()
        : notas;
      const {data, error} = await supabase.from("caja").update({
        estado:"cerrada", hora_cierre:horaAhora(), monto_cierre:montoCierre, notas_cierre:notasFinales,
        total_ventas:ventas.total, ventas_efectivo:ventas.efectivo,
        ventas_transferencia:ventas.transferencia, ventas_tarjeta:ventas.tarjeta,
        esperado, diferencia: montoCierre - esperado,
      }).eq("id", fresca.id).select().single();
      if (error) throw error;
      setCaja(data);
      await loadHistorialCaja();
      return { ok:true };
    } catch (e) {
      alert("No se pudo cerrar la caja: " + (e?.message || "error de conexión") + "\n\nNo se guardó nada. Revisá internet e intentá de nuevo.");
      return { ok:false };
    } finally {
      setCajaLoading(false);
    }
  };

  const reabrirCaja = async (id) => {
    const pin = window.prompt("PIN para reabrir la caja:");
    if (pin === null) return;
    if (pin !== "2706") { alert("PIN incorrecto"); return; }
    if (!window.confirm("¿Reabrir esta caja?\nVas a poder agregar movimientos y volver a cerrarla.")) return;
    try {
      const {data: target, error: e1} = await supabase.from("caja").select("*").eq("id", id).single();
      if (e1 || !target) throw (e1 || new Error("Caja no encontrada"));
      // Solo una caja abierta a la vez
      const {data: yaAbierta, error: e2} = await supabase.from("caja").select("id,fecha").eq("estado","abierta").neq("id", id);
      if (e2) throw e2;
      if (yaAbierta && yaAbierta.length > 0) {
        alert(`Ya hay otra caja abierta (del ${fechaCorta(yaAbierta[0].fecha)}). Cerrala primero antes de reabrir esta.`);
        return;
      }
      const ahora = new Date().toLocaleString("es-AR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"});
      const marca = `Reabierta ${ahora}`;
      const notasNuevas = target.notas_cierre ? `${target.notas_cierre}\n${marca}` : marca;
      // monto_cierre se conserva: si nadie la vuelve a cerrar, al día siguiente se cierra sola con ese arqueo
      const {error} = await supabase.from("caja").update({
        estado: "abierta", reabierta_el: fechaNegocio(), notas_cierre: notasNuevas,
        total_ventas: null, ventas_efectivo: null, ventas_transferencia: null, ventas_tarjeta: null, esperado: null, diferencia: null,
      }).eq("id", id);
      if (error) throw error;
      await loadCaja();
      await loadHistorialCaja();
      setCajaVista("hoy");
      alert("Caja reabierta. Ya podés agregar movimientos y volver a cerrarla desde la vista Hoy.");
    } catch (e) {
      alert("No se pudo reabrir la caja: " + (e?.message || "error de conexión"));
    }
  };

  const loadOrders = useCallback(async () => {
    // Pedidos activos + últimos 8 días (caja de hoy y ranking semanal). Los días anteriores usan los totales
    // guardados en cada cierre, y el historial pide cada día recién cuando se abre (cuidar el egress de Supabase).
    // El historial completo se pide por páginas en la pestaña Historial (antes se bajaban 90 días cada vez).
    const desde = new Date(); desde.setDate(desde.getDate()-8);
    const { data, error } = await supabase.from("orders").select("*")
      .or(`status.in.(pendiente_pago,nuevo,preparando,listo),created_at.gte.${desde.getTime()}`)
      .order("created_at", {ascending:false})
      .limit(1000);
    if (!error && data) {
      // Apply any pending repartidor overrides (survive polling)
      const overrides = repartidorOverrides.current;
      const merged = Object.keys(overrides).length
        ? data.map(o => overrides[o.id] !== undefined ? {...o, repartidor: overrides[o.id]} : o)
        : data;
      setOrders(merged);
    }
  }, []);

  // Cuenta en Supabase todos los pedidos entregados (sin bajar las filas: no tiene tope ni gasta egress)
  const contarEntregados = useCallback(async () => {
    const { count, error } = await supabase.from("orders").select("id", { count:"exact", head:true }).eq("status","entregado");
    if (!error && count != null) setTotalEntregados(count);
  }, []);

  const HIST_PAGE = 50;
  const loadHistorial = useCallback(async (desdeCero, busqueda, yaCargados=0) => {
    const req = ++histReq.current;
    setHistLoading(true);
    let q = supabase.from("orders").select("*").eq("status","entregado");
    const term = (busqueda||"").replace(/[,()%*]/g," ").trim();
    if (term) q = q.or(`nombre.ilike.%${term}%,telefono.ilike.%${term}%`);
    const desde = desdeCero ? 0 : yaCargados;
    const { data, error } = await q.order("created_at",{ascending:false}).range(desde, desde + HIST_PAGE - 1);
    if (req !== histReq.current) return; // llegó tarde: ya se pidió otra búsqueda
    setHistLoading(false);
    if (error) { alert("No se pudo cargar el historial: " + error.message); return; }
    setHistOrders(prev => desdeCero ? (data||[]) : [...prev, ...(data||[]).filter(o => !prev.some(x => x.id === o.id))]);
    setHistHasMore((data||[]).length === HIST_PAGE);
  }, []);

  const loadMesas = useCallback(async () => {
    const { data, error } = await supabase.from("mesas").select("id,session_num,estado");
    if (!error && data) setMesasData(data);
  }, []);

  // Realtime: cuando cambia un pedido se trae SOLO ese pedido (antes se recargaban hasta 1000 en cada cambio).
  const refreshOrder = useCallback(async (id) => {
    const { data, error } = await supabase.from("orders").select("*").eq("id", id).maybeSingle();
    if (error) return;
    setOrders(prev => {
      if (!data) return prev.filter(o => o.id !== id);
      const ov = repartidorOverrides.current[id];
      const row = ov !== undefined ? {...data, repartidor: ov} : data;
      const i = prev.findIndex(o => o.id === id);
      if (i === -1) return [row, ...prev].sort((a,b)=>b.created_at-a.created_at);
      const n = [...prev]; n[i] = row; return n;
    });
  }, []);

  // Poll liviano: solo pedidos activos (~5KB vs 155KB del historial completo).
  // Fallback por si realtime pierde un pedido nuevo; el refresh completo corre cada 10 min.
  const pollActiveOrders = useCallback(async () => {
    const { data, error } = await supabase.from("orders").select("*")
      .in("status", ESTADOS_ACTIVOS)
      .order("created_at", {ascending:false})
      .limit(100);
    if (error || !data) return;
    const freshIds = new Set(data.map(o=>o.id));
    // Un pedido que acá figuraba activo y ya no vino: lo entregaron o borraron desde otro dispositivo → recarga completa
    if (ordersRef.current.some(o => ESTADOS_ACTIVOS.includes(o.status) && !freshIds.has(o.id))) { loadOrders(); return; }
    const overrides = repartidorOverrides.current;
    const fresh = data.map(o => overrides[o.id] !== undefined ? {...o, repartidor: overrides[o.id]} : o);
    setOrders(prev => {
      const rest = prev.filter(o => !freshIds.has(o.id));
      return [...fresh, ...rest].sort((a,b)=>b.created_at-a.created_at);
    });
  }, [loadOrders]);

  useEffect(() => { ordersRef.current = orders; }, [orders]);

  // Pestaña Historial: primera página al entrar, y de nuevo al buscar (con una pausa para no pedir en cada letra)
  useEffect(() => {
    if (filter !== "entregados") return;
    const t = setTimeout(() => loadHistorial(true, histSearch), histSearch ? 400 : 0);
    return () => clearTimeout(t);
  }, [filter, histSearch, loadHistorial]);

  useEffect(() => {
    loadOrders();
    loadMesas();
    contarEntregados();
    loadCaja().then(() => loadHistorialCaja());

    // Polling cada 60s SOLO activos + refresh completo cada 10 min (polling 5s del historial completo quemaba el egress de Supabase)
    // Con la pantalla apagada o en otra pestaña no se consulta nada; al volver se actualiza (onVis)
    const visible = () => document.visibilityState === "visible";
    const iv = setInterval(() => { if (visible()) { pollActiveOrders(); loadMesas(); } }, 60000);
    const ivFull = setInterval(() => { if (visible()) loadOrders(); }, 1800000);
    // La caja se revisa cada 2 min: si la tablet quedó prendida de un día para otro, se entera del cambio de día
    const ivCaja = setInterval(() => { if (visible()) loadCaja(); }, 120000);
    // Al volver a la pantalla (tablet que se durmió) actualizar todo
    const onVis = () => { if (document.visibilityState === "visible") { pollActiveOrders(); loadMesas(); loadCaja(); contarEntregados(); } };
    document.addEventListener("visibilitychange", onVis);
    // Realtime
    const channel = supabase.channel("admin-rt")
      .on("postgres_changes", {event:"*", schema:"public", table:"orders"}, (p) => {
        const id = p.new?.id || p.old?.id;
        if (id) refreshOrder(id); else loadOrders();
        contarEntregados();
      })
      .on("postgres_changes", {event:"*", schema:"public", table:"mesas"}, () => loadMesas())
      .on("postgres_changes", {event:"*", schema:"public", table:"caja"}, () => { loadCaja(); loadHistorialCaja(); })
      .subscribe();
    return () => {
      clearInterval(iv); clearInterval(ivFull); clearInterval(ivCaja);
      document.removeEventListener("visibilitychange", onVis);
      supabase.removeChannel(channel);
    };
  }, [loadOrders, loadMesas, loadCaja, loadHistorialCaja, pollActiveOrders, refreshOrder, contarEntregados]);

  const updateStatus = async (order, ns) => {
    setOrders(p => p.map(o => o.id===order.id ? {...o,status:ns} : o));
    await supabase.from("orders").update({status:ns}).eq("id", order.id);
  };
  // Si se cambia el pago de un pedido de un día con la caja ya cerrada, se recalculan los números guardados
  // de ese cierre (ventas por medio, esperado y diferencia) para que el historial de caja siga cerrando bien.
  const recalcularCajaCerrada = async (createdAt) => {
    try {
      const fecha = fechaNegocio(new Date(Number(createdAt)));
      const { data: cajas } = await supabase.from("caja").select("*").eq("fecha", fecha).eq("estado", "cerrada");
      if (!cajas?.length) return;
      const { ventas } = await ventasDelDiaDB(fecha);
      for (const c of cajas) {
        const esperado = efectivoEsperado(c, ventas.efectivo);
        await supabase.from("caja").update({
          total_ventas: ventas.total, ventas_efectivo: ventas.efectivo, ventas_transferencia: ventas.transferencia, ventas_tarjeta: ventas.tarjeta,
          esperado, diferencia: c.monto_cierre != null ? Number(c.monto_cierre) - esperado : null,
        }).eq("id", c.id);
      }
      loadHistorialCaja();
    } catch (e) { console.error("No se pudo recalcular la caja:", e); }
  };
  // Aplica cambios de pago en pantalla (pedidos en curso y página del historial) y en Supabase
  const guardarPagos = async (cambios) => { // cambios: [{id, pago, pago_detalle, total?}]
    const porId = Object.fromEntries(cambios.map(c => [c.id, c]));
    const aplicar = (o) => porId[o.id] ? { ...o, ...porId[o.id] } : o;
    setOrders(p => p.map(aplicar));
    setHistOrders(p => p.map(aplicar));
    const res = await Promise.all(cambios.map(({ id, ...campos }) => supabase.from("orders").update(campos).eq("id", id)));
    const err = res.find(r => r.error)?.error;
    if (err) { alert("No se pudo guardar el medio de pago: " + err.message); loadOrders(); return false; }
    return true;
  };
  const despuesDeCambiarPago = (ords) => {
    const entregado = ords.find(o => o.status === "entregado");
    if (entregado) recalcularCajaCerrada(entregado.created_at);
  };
  const updatePago = async (order, pago) => {
    // Only recalculate total for customer-placed orders (admin orders never have recargo)
    let nuevoTotal = order.total;
    if (order.source === "customer" && order.subtotal != null) {
      // El recargo va sobre los productos; el envío se suma aparte (antes se perdía al cambiar el pago)
      const sub = Number(order.subtotal), envio = Number(order.envio||0);
      nuevoTotal = (pago === "tarjeta" ? Math.round(sub * (1 + appConfig.recargoMP)) : sub) + envio;
    }
    setSplitPayId(null);
    if (await guardarPagos([{ id: order.id, pago, total: nuevoTotal, pago_detalle: null }])) despuesDeCambiarPago([order]);
  };
  const updatePagoDetalle = async (order, detalle) => { // detalle: [{metodo, monto}] que suma justo el total
    setSplitPayId(null);
    if (!detalle.length) return;
    const cambio = detalle.length === 1 ? { id: order.id, pago: detalle[0].metodo, pago_detalle: null } : { id: order.id, pago: "mixto", pago_detalle: detalle };
    if (await guardarPagos([cambio])) despuesDeCambiarPago([order]);
  };
  // Cambiar el pago de una mesa ya cobrada (todos sus pedidos): un medio, o varios repartidos entre los pedidos
  const updatePagoSesion = async (ords, pagoODetalle) => {
    const cambios = typeof pagoODetalle === "string"
      ? ords.map(o => ({ id: o.id, pago: pagoODetalle, pago_detalle: null }))
      : repartirPago(ords, pagoODetalle);
    setSplitPayId(null);
    if (await guardarPagos(cambios)) despuesDeCambiarPago(ords);
  };
  const updateRepartidor = async (order, repartidor) => {
    const nuevo = order.repartidor === repartidor ? null : repartidor; // toggle
    repartidorOverrides.current[order.id] = nuevo; // persist through polling
    setOrders(p => p.map(o => o.id===order.id ? {...o,repartidor:nuevo} : o));
    await supabase.from("orders").update({repartidor:nuevo}).eq("id", order.id);
    // Once saved, remove from overrides (DB is the source of truth now)
    delete repartidorOverrides.current[order.id];
  };
  const deleteOrder = async (id) => {
    if (!window.confirm("¿Eliminar este pedido? Esta acción no se puede deshacer.")) return;
    setOrders(p => p.filter(o => o.id !== id));
    setHistOrders(p => p.filter(o => o.id !== id));
    await supabase.from("orders").delete().eq("id", id);
  };

  // "Hoy" = día de negocio actual. Si hay una caja abierta, alineamos a su fecha (caso: caja reabierta de otro día).
  const rangoHoy = caja && caja.estado === "abierta" ? rangoNegocio(caja.fecha) : rangoNegocio(fechaNegocio());
  const [hoyTs, hoyFin] = rangoHoy;
  const ordersHoy = orders.filter(o => {
    const ts = Number(o.created_at);
    return ts >= hoyTs && ts < hoyFin && o.status !== "eliminado";
  });
  // Cobrados = entregados (y si son de mesa, con la cuenta ya cerrada). Misma cuenta que usa el cierre de caja.
  const cobradosHoy = pedidosCobrados(orders, mesasData, rangoHoy);
  const ventasHoy   = resumenVentas(cobradosHoy);
  const entH        = cobradosHoy.filter(o => !o.mesa_id);
  // Una mesa cuenta como un solo cobro (todos los pedidos de esa sesión juntos)
  const mesaSessions = {};
  cobradosHoy.filter(o => o.mesa_id).forEach(o => {
    const key = o.mesa_id+"-"+(o.mesa_session||1);
    if (!mesaSessions[key]) mesaSessions[key] = {total:0};
    mesaSessions[key].total += Number(o.total);
  });
  const mesaSessionList = Object.values(mesaSessions);
  const cantCobros = entH.length + mesaSessionList.length;
  const totDia = ventasHoy.total;
  const totEf  = ventasHoy.efectivo;
  const totTr  = ventasHoy.transferencia;
  const totTj  = ventasHoy.tarjeta;
  const totDel = entH.filter(o=>o.tipo==="delivery").reduce((s,o)=>s+Number(o.total),0);
  const totRet = entH.filter(o=>o.tipo==="retiro").reduce((s,o)=>s+Number(o.total),0);
  const totMesa = mesaSessionList.reduce((s,m)=>s+m.total,0);
  // En curso = pedidos de hoy que todavía no entraron a la caja (sin contar los que esperan confirmación de pago)
  const sinCobrarHoy = pedidosSinCobrar(orders, mesasData, rangoHoy);
  const proyect = totDia + sinCobrarHoy.filter(o=>o.status!=="pendiente_pago").reduce((s,o)=>s+Number(o.total),0);
  const pedidosHoyCount = ordersHoy.filter(o=>!o.mesa_id&&o.status!=="pendiente_pago").length
    + new Set(ordersHoy.filter(o=>o.mesa_id).map(o=>o.mesa_id+"-"+(o.mesa_session||1))).size;
  const prodMap = {};
  // Use orders from current week for the ranking (more meaningful than just today)
  const inicioSemana = new Date(); inicioSemana.setDate(inicioSemana.getDate() - ((inicioSemana.getDay()+6)%7)); inicioSemana.setHours(0,0,0,0);
  const ordersSemanaProd = orders.filter(o=>o.status==="entregado"&&Number(o.created_at)>=inicioSemana.getTime());
  ordersSemanaProd.forEach(o => o.items?.forEach(c => {
    if (!c.item) return;
    if (!prodMap[c.item.nombre]) prodMap[c.item.nombre]={nombre:c.item.nombre,qty:0,total:0};
    prodMap[c.item.nombre].qty   += c.qty;
    prodMap[c.item.nombre].total += (c.precioUnitario??c.item.precio)*c.qty;
  }));
  const topProds = Object.values(prodMap).sort((a,b)=>b.qty-a.qty).slice(0,8);
  const todayStr = new Date().toLocaleDateString("es-AR",{weekday:"long",day:"numeric",month:"long"});
  const filtered = (() => {
    if (filter==="activos") return orders.filter(o=>ESTADOS_ACTIVOS.includes(o.status)&&!esProgramado(o));
    if (filter==="programados") return orders.filter(o=>ESTADOS_ACTIVOS.includes(o.status)&&esProgramado(o)).sort((a,b)=>Number(a.created_at)-Number(b.created_at));
    if (filter==="entregados") {
      // Los pedidos de la página de historial, con la versión más nueva si también están en memoria
      const byId = {}; orders.forEach(o => { byId[o.id] = o; });
      const histIds = new Set(histOrders.map(o => o.id));
      // Los que se entregaron recién (llegan por realtime) también se muestran sin recargar
      const minTs = histOrders.length ? Math.min(...histOrders.map(o=>Number(o.created_at))) : 0;
      const recientes = histSearch.trim() ? [] : orders.filter(o => o.status==="entregado" && !histIds.has(o.id) && (!histHasMore || Number(o.created_at) >= minTs));
      const hist = [...histOrders.map(o => byId[o.id] || o), ...recientes].filter(o => o.status === "entregado");
      // Individual orders (no mesa)
      const indiv = hist.filter(o=>!o.mesa_id);
      // Closed mesa sessions - one synthetic row per session
      const sesMap = {};
      hist.filter(o=>o.mesa_id&&sesionMesaCerrada(o,mesasData)).forEach(o=>{
        const key=o.mesa_id+"-"+(o.mesa_session||1);
        if (!sesMap[key]) sesMap[key]={_mesaSession:true,id:key,mesa_id:o.mesa_id,mesa_session:o.mesa_session||1,orders:[],total:0,pago:o.pago,created_at:o.created_at,status:"entregado"};
        sesMap[key].orders.push(o);
        sesMap[key].total+=Number(o.total);
        if(o.pago) sesMap[key].pago=o.pago;
      });
      return [...indiv,...Object.values(sesMap)].sort((a,b)=>Number(b.created_at)-Number(a.created_at));
    }
    return orders.filter(o=>o.status===filter&&!esProgramado(o));
  })();
  const ordersDeHoy = orders.filter(o=>!esProgramado(o));
  const counts   = {
    pendiente_pago: ordersDeHoy.filter(o=>o.status==="pendiente_pago").length,
    nuevo:     ordersDeHoy.filter(o=>o.status==="nuevo").length,
    preparando:ordersDeHoy.filter(o=>o.status==="preparando").length,
    listo:     ordersDeHoy.filter(o=>o.status==="listo").length,
    programados: orders.filter(o=>ESTADOS_ACTIVOS.includes(o.status)&&esProgramado(o)).length,
  };
  // Filtros de la sección Pedidos (con contador) y secciones principales del panel
  const FILTROS_PEDIDOS = [
    {key:"activos",        label:"Activos",        val:counts.pendiente_pago+counts.nuevo+counts.preparando+counts.listo, dot:"#18181B"},
    {key:"pendiente_pago", label:"Pend. de pago",  val:counts.pendiente_pago, dot:"#D97706"},
    {key:"nuevo",          label:"Nuevos",         val:counts.nuevo,          dot:"#CC1F1F"},
    {key:"preparando",     label:"En preparación", val:counts.preparando,     dot:"#D97706"},
    {key:"listo",          label:"Listos",         val:counts.listo,          dot:"#16A34A"},
    // Pedidos cargados para otro día: se ven acá hasta que llega su día
    ...(counts.programados>0||filter==="programados" ? [{key:"programados", label:"Programados", val:counts.programados, dot:"#7C3AED"}] : []),
    // Total histórico de entregados, contado en Supabase (antes contaba lo cargado en pantalla, con tope de 1000, y se clavaba)
    {key:"entregados",     label:"Historial",      val:totalEntregados ?? 0,  dot:"#A1A1AA"},
  ];
  const enPedidos = FILTROS_PEDIDOS.some(f => f.key === filter);
  const SECCIONES = [
    {key:"pedidos",      label:"Pedidos",       icon:"pedidos", badge:FILTROS_PEDIDOS[0].val},
    {key:"nuevo_pedido", label:"Nuevo",         icon:"nuevo"},
    {key:"mesas",        label:"Mesas",         icon:"mesa"},
    {key:"facturacion",  label:"Caja",          icon:"caja"},
    {key:"editor",       label:"Menú",          icon:"menu"},
    {key:"config",       label:"Ajustes",       icon:"config"},
  ];

  return (
    <div className="adm" style={{minHeight:"100vh",background:"var(--bg2)"}}>
      <div style={{position:"sticky",top:0,zIndex:10}}>
        <div style={{background:"#18181B",padding:"10px 16px",display:"flex",alignItems:"center",justifyContent:"space-between"}}>
          <div style={{display:"flex",alignItems:"center",gap:10}}>
            <img src={LOGO_SRC} alt="Shako" style={{width:34,height:34,borderRadius:"50%",objectFit:"cover"}}/>
            <div>
              <div style={{fontSize:15,fontWeight:700,color:"#fff",lineHeight:1.1}}>Shako Sushi</div>
              <div style={{fontSize:11,color:"#A1A1AA"}}>Panel de gestión</div>
            </div>
          </div>
          <div style={{display:"flex",alignItems:"center",gap:12}}>
            <div style={{fontSize:12,color:"#D4D4D8",display:"flex",alignItems:"center",gap:6}}>
              <span style={{width:7,height:7,borderRadius:"50%",background:"#22C55E",display:"inline-block"}}/>En vivo
            </div>
            <button className="btn" onClick={onExit} style={{display:"flex",alignItems:"center",gap:6,background:"transparent",border:"1px solid #3F3F46",borderRadius:8,padding:"6px 12px",color:"#E4E4E7",fontSize:13,fontWeight:500}}>
              <Icon name="salir" size={14}/>Salir
            </button>
          </div>
        </div>
        <div style={{display:"flex",background:"var(--surface)",borderBottom:"1px solid var(--border)",overflowX:"auto"}}>
          {SECCIONES.map(s=>{
            const activa = s.key==="pedidos" ? enPedidos : filter===s.key;
            return (
              <button key={s.key} className="btn" onClick={()=>{setMesaAbierta(null);setNavVuelta(n=>n+1);setFilter(s.key==="pedidos"?"activos":s.key);}}
                style={{flex:1,minWidth:56,padding:"9px 2px 8px",display:"flex",flexDirection:"column",alignItems:"center",gap:3,background:"transparent",
                  borderBottom:activa?"2px solid var(--red)":"2px solid transparent",color:activa?"var(--red)":"var(--text3)",flexShrink:0,position:"relative"}}>
                <Icon name={s.icon} size={20} stroke={activa?2.2:1.8}/>
                <span style={{fontSize:11.5,fontWeight:activa?700:500,whiteSpace:"nowrap"}}>{s.label}</span>
                {s.badge>0&&<span style={{position:"absolute",top:5,left:"calc(50% + 6px)",minWidth:18,height:18,padding:"0 5px",borderRadius:9,background:"var(--red)",color:"#fff",fontSize:11,fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center"}}>{s.badge}</span>}
              </button>
            );
          })}
        </div>
        {enPedidos&&(
          <div style={{display:"flex",gap:6,padding:"8px 12px",background:"var(--bg2)",borderBottom:"1px solid var(--border)",overflowX:"auto"}}>
            {FILTROS_PEDIDOS.map(f=>{
              const activo = filter===f.key;
              return (
                <button key={f.key} className="btn" onClick={()=>setFilter(f.key)}
                  style={{display:"flex",alignItems:"center",gap:7,padding:"7px 12px",borderRadius:8,flexShrink:0,whiteSpace:"nowrap",fontSize:13,
                    background:activo?"#18181B":"var(--surface)",color:activo?"#fff":"var(--text2)",border:`1px solid ${activo?"#18181B":"var(--border)"}`,fontWeight:activo?600:500}}>
                  <span style={{width:7,height:7,borderRadius:"50%",background:f.dot}}/>
                  {f.label}
                  <span style={{fontWeight:700,color:activo?"#fff":f.val>0?"var(--text)":"var(--text4)"}}>{f.val.toLocaleString("es-AR")}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Banner caja cerrada */}
      {!["editor","nuevo_pedido"].includes(filter) && filter!=="facturacion" && (!caja || caja.estado==="cerrada") && (
        <div style={{margin:"12px 12px 0",background:"#FFFBEB",border:"1px solid #FCD34D",borderRadius:12,padding:"12px 14px",display:"flex",alignItems:"center",gap:12}}>
          <Icon name="alerta" size={20} color="#B45309"/>
          <div style={{flex:1}}>
            <div style={{fontSize:14,fontWeight:700,color:"#92400E"}}>La caja está cerrada</div>
            <div style={{fontSize:12,color:"#92400E",marginTop:2}}>Abrila antes de empezar a tomar pedidos. Mientras esté cerrada, la web no recibe pedidos.</div>
          </div>
          <button className="btn" onClick={()=>setFilter("facturacion")}
            style={{background:"#18181B",borderRadius:8,padding:"8px 14px",color:"#fff",fontSize:13,fontWeight:600,flexShrink:0}}>
            Abrir caja
          </button>
        </div>
      )}

      {filter==="editor" && <MenuEditor menu={menu} saveMenu={saveMenu}/>}

      {filter==="facturacion" && (
        <div className="fade-in" style={{padding:14,paddingBottom:40}}>
          {/* ── ESTADO DE CAJA ── */}
          <CajaWidget caja={caja} cajaLoading={cajaLoading} onAbrir={abrirCaja} onCerrar={cerrarCaja} onPrepararCierre={prepararCierre} onAgregarMovimiento={agregarMovimiento} totEf={totEf} sinCobrar={sinCobrarHoy}
            ultimoCierre={historialCaja.find(c=>c.estado==="cerrada"&&c.monto_cierre!=null)} ultimaCaja={historialCaja.find(c=>c.estado==="cerrada")}/>
          {/* ── TABS HOY / SEMANA / MES ── */}
          <div style={{display:"flex",gap:4,marginBottom:16,background:"var(--surface2)",borderRadius:10,padding:4,border:"1px solid var(--border)"}}>
            {[{k:"hoy",l:"Hoy"},{k:"semana",l:"Esta semana"},{k:"mes",l:"Este mes"},{k:"historial",l:"Historial"}].map(t=>(
              <button key={t.k} className="btn" onClick={()=>setCajaVista(t.k)}
                style={{flex:1,padding:"8px 0",borderRadius:7,fontSize:13,fontWeight:cajaVista===t.k?600:500,background:cajaVista===t.k?"var(--surface)":"transparent",color:cajaVista===t.k?"var(--text)":"var(--text3)",boxShadow:cajaVista===t.k?"0 1px 3px rgba(0,0,0,.1)":"none",transition:"all .2s"}}>{t.l}</button>
            ))}
          </div>

          {cajaVista==="hoy"&&<>
          <div style={{display:"flex",alignItems:"flex-end",justifyContent:"space-between",marginBottom:12}}>
            <div>
              <div style={{fontSize:20,fontWeight:700,color:"var(--text)"}}>Facturación del día</div>
              <div style={{fontSize:13,color:"var(--text3)",marginTop:2,textTransform:"capitalize"}}>{todayStr}</div>
            </div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(140px,1fr))",gap:10,marginBottom:12}}>
            {[
              {l:"Total cobrado",   v:fmt(totDia),  sub:"Pedidos entregados", strong:true},
              {l:"Proyectado",      v:fmt(proyect), sub:"Con pedidos en curso"},
              {l:"Pedidos hoy",     v:pedidosHoyCount, sub:`${cantCobros} cobrado${cantCobros!==1?"s":""}`},
              {l:"Ticket promedio", v:cantCobros>0?fmt(Math.round(totDia/cantCobros)):"—", sub:`${entH.reduce((s,o)=>s+(o.items?.reduce((a,c)=>a+c.qty,0)||0),0)} unidades vendidas`},
            ].map(k=>(
              <div key={k.l} style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:"14px 16px"}}>
                <div style={{fontSize:12,color:"var(--text3)",fontWeight:500}}>{k.l}</div>
                <div style={{fontSize:k.strong?26:22,fontWeight:700,color:k.strong?"#15803D":"var(--text)",marginTop:4,letterSpacing:-.3}}>{k.v}</div>
                <div style={{fontSize:11,color:"var(--text4)",marginTop:2}}>{k.sub}</div>
              </div>
            ))}
          </div>
          <Card style={{marginBottom:12}}>
            <Label muted>DESGLOSE POR MEDIO DE PAGO</Label>
            {[
              {k:"efectivo",      total:totEf, count:cobradosHoy.filter(o=>montoPorMetodo(o,"efectivo")>0).length},
              {k:"transferencia", total:totTr, count:cobradosHoy.filter(o=>montoPorMetodo(o,"transferencia")>0).length},
              {k:"tarjeta",       total:totTj, count:cobradosHoy.filter(o=>montoPorMetodo(o,"tarjeta")>0).length},
            ].map((p,i)=>(
              <div key={p.k} style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"11px 0",borderBottom:i<2?"1px solid var(--border)":"none"}}>
                <div style={{display:"flex",alignItems:"center",gap:10}}>
                  <span style={{width:32,height:32,borderRadius:8,background:PAGO_INFO[p.k].color+"14",display:"flex",alignItems:"center",justifyContent:"center"}}><Icon name={PAGO_INFO[p.k].icon} size={17} color={PAGO_INFO[p.k].color}/></span>
                  <div>
                    <div style={{fontSize:14,fontWeight:600,color:"var(--text)"}}>{PAGO_INFO[p.k].label}</div>
                    <div style={{fontSize:12,color:"var(--text3)"}}>{p.count} pedido{p.count!==1?"s":""}</div>
                  </div>
                </div>
                <span style={{fontSize:17,fontWeight:700,color:"var(--text)"}}>{fmt(p.total)}</span>
              </div>
            ))}
            {totDia>0&&(
              <div style={{marginTop:10,height:6,borderRadius:6,background:"var(--surface2)",overflow:"hidden",display:"flex"}}>
                {totEf>0&&<div style={{width:`${(totEf/totDia*100).toFixed(1)}%`,background:PAGO_INFO.efectivo.color}}/>}
                {totTr>0&&<div style={{width:`${(totTr/totDia*100).toFixed(1)}%`,background:PAGO_INFO.transferencia.color}}/>}
                {totTj>0&&<div style={{width:`${(totTj/totDia*100).toFixed(1)}%`,background:PAGO_INFO.tarjeta.color}}/>}
              </div>
            )}
          </Card>
          <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:10,marginBottom:12}}>
            {[
              {label:"Delivery", icon:"delivery", total:totDel, count:entH.filter(o=>o.tipo==="delivery").length},
              {label:"Retiro",   icon:"retiro",   total:totRet, count:entH.filter(o=>o.tipo==="retiro").length},
              {label:"Mesas",    icon:"mesa",     total:totMesa,count:mesaSessionList.length},
            ].map(t=>(
              <div key={t.label} style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:"12px 14px"}}>
                <div style={{display:"flex",alignItems:"center",gap:6,fontSize:12,color:"var(--text3)",fontWeight:500}}><Icon name={t.icon} size={14}/>{t.label}</div>
                <div style={{fontSize:18,fontWeight:700,color:"var(--text)",marginTop:6}}>{fmt(t.total)}</div>
                <div style={{fontSize:11,color:"var(--text4)",marginTop:1}}>{t.count} pedido{t.count!==1?"s":""}</div>
              </div>
            ))}
          </div>
          {topProds.length>0&&(
            <Card style={{marginBottom:12}}>
              <Label muted><Icon name="premio" size={14}/>PRODUCTOS MÁS VENDIDOS · ESTA SEMANA</Label>
              {topProds.map((p,i)=>(
                <div key={p.nombre} style={{display:"flex",alignItems:"center",gap:10,padding:"9px 0",borderBottom:i<topProds.length-1?"1px solid var(--border)":"none"}}>
                  <div style={{width:24,height:24,borderRadius:8,background:i===0?"#FEF3C7":i===1?"#F3F4F6":"var(--bg2)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:11,fontWeight:800,color:i===0?"#D97706":i===1?"#6B7280":"var(--text4)",flexShrink:0,fontFamily:"'Barlow Condensed',sans-serif",border:"1px solid var(--border)"}}>{i+1}</div>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{fontSize:13,fontWeight:500,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",color:"var(--text)"}}>{p.nombre}</div>
                    <div style={{fontSize:11,color:"var(--text3)",marginTop:1}}>{fmt(p.total)} · {p.qty} unid.</div>
                  </div>
                  <div style={{width:70,height:5,borderRadius:5,background:"var(--bg2)",overflow:"hidden",flexShrink:0,border:"1px solid var(--border)"}}>
                    <div style={{height:"100%",background:i===0?"#D97706":i===1?"#9CA3AF":"var(--red)",width:`${(p.qty/topProds[0].qty*100).toFixed(0)}%`}}/>
                  </div>
                </div>
              ))}
            </Card>
          )}
          <Card>
            <Label muted>TODOS LOS PEDIDOS DE HOY</Label>
            {(()=>{
              // Session-closed check
              const isClosed = (o) => { if (!o.mesa_id) return true; const m=mesasData.find(x=>x.id===o.mesa_id); return m?(m.session_num||1)>(o.mesa_session||1):true; };
              // Individual orders (no mesa)
              const indiv = ordersHoy.filter(o=>!o.mesa_id);
              // Mesa sessions that are closed - group by mesa+session
              const sesMap = {};
              ordersHoy.filter(o=>o.mesa_id&&isClosed(o)).forEach(o=>{
                const key=o.mesa_id+"-"+(o.mesa_session||1);
                if (!sesMap[key]) sesMap[key]={key,mesaId:o.mesa_id,session:o.mesa_session||1,orders:[],total:0,pago:o.pago,created_at:o.created_at};
                sesMap[key].orders.push(o);
                sesMap[key].total+=Number(o.total);
                if(o.pago) sesMap[key].pago=o.pago;
              });
              const sessions = Object.values(sesMap);
              const all = [...indiv, ...sessions.map(s=>({...s,_isMesaSession:true}))].sort((a,b)=>Number(b.created_at)-Number(a.created_at));
              if (all.length===0) return <div style={{textAlign:"center",padding:"24px 0",color:"var(--text4)",fontSize:14}}>Todavía no hay pedidos hoy</div>;
              return(<>
                {all.map((o,i)=>{
                  if (o._isMesaSession) {
                    const hora = new Date(Number(o.created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false});
                    const nItems = o.orders.reduce((s,p)=>s+(p.items?.reduce((a,c)=>a+c.qty,0)||0),0);
                    return(
                      <div key={o.key} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 0",borderBottom:"1px solid var(--border)"}}>
                        <div style={{width:8,height:8,borderRadius:"50%",background:"#16A34A",flexShrink:0}}/>
                        <div style={{flex:1,minWidth:0}}>
                          <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                            <span style={{fontSize:14,fontWeight:600,color:"var(--text)"}}>Mesa {o.mesaId.replace("mv","V").replace("m","")}</span>
                            <span style={{fontSize:10,fontWeight:700,color:"#16A34A",background:"#F0FDF4",padding:"1px 6px",borderRadius:20}}>Entregado</span>
                          </div>
                          <div style={{fontSize:11,color:"var(--text3)",marginTop:2}}>
                            {hora} · {o.orders.length} pedido{o.orders.length!==1?"s":""} · {nItems} items
                            {o.pago&&<span style={{marginLeft:6}}>· <PagoTag pago={o.pago} size={11}/></span>}
                          </div>
                        </div>
                        <span className="sh" style={{fontSize:15,color:"#16A34A",flexShrink:0}}>{fmt(o.total)}</span>
                      </div>
                    );
                  }
                  const est=ESTADOS[o.status]||ESTADOS.nuevo;
                  return(
                    <div key={o.id} style={{display:"flex",alignItems:"center",gap:10,padding:"10px 0",borderBottom:i<all.length-1?"1px solid var(--border)":"none"}}>
                      <div style={{width:8,height:8,borderRadius:"50%",background:est.ring,flexShrink:0}}/>
                      <div style={{flex:1,minWidth:0}}>
                        <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                          <span style={{fontSize:14,fontWeight:600,color:"var(--text)"}}>{o.nombre}</span>
                          <span style={{fontSize:10,color:"var(--text4)",fontFamily:"monospace"}}>#{o.id.slice(-5).toUpperCase()}</span>
                          <span style={{fontSize:10,fontWeight:700,color:est.color,background:est.bg,padding:"1px 6px",borderRadius:20}}>{est.label}</span>
                          {o.tipo==="delivery"&&<Tag icon="delivery">Delivery</Tag>}
                        </div>
                        <div style={{fontSize:11,color:"var(--text3)",marginTop:2}}>
                          {new Date(Number(o.created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false})} · {o.items?.reduce((s,c)=>s+c.qty,0)||0} items
                          {o.pago&&<span style={{marginLeft:6}}>· <PagoTag pago={o.pago} size={11}/></span>}
                        </div>
                      </div>
                      <span className="sh" style={{fontSize:15,color:o.status==="entregado"?"#16A34A":"var(--text3)",flexShrink:0}}>{fmt(o.total)}</span>
                    </div>
                  );
                })}
                {totDia>0&&(
                  <div style={{display:"flex",justifyContent:"space-between",padding:"14px 0 0",fontWeight:800,fontSize:16,borderTop:"1px solid var(--border)",marginTop:4,fontFamily:"'Barlow Condensed',sans-serif"}}>
                    <span style={{color:"var(--text3)"}}>Total cobrado</span>
                    <span style={{color:"#16A34A"}}>{fmt(totDia)}</span>
                  </div>
                )}
              </>);
            })()}
          </Card>
          </>}

          {(cajaVista==="semana"||cajaVista==="mes")&&<HistorialCajaResumen historial={historialCaja} vista={cajaVista} orders={orders} mesas={mesasData}/>}
          {cajaVista==="historial"&&<HistorialCajaTabla historial={historialCaja} onReload={loadHistorialCaja} orders={orders} mesas={mesasData} onReabrir={reabrirCaja}/>}
        </div>
      )}

      {filter==="mesas"&&<MesasView key={navVuelta} mesaInicial={mesaAbierta} recargar={mesasRecargar}
        onNewOrder={(mesaId)=>{setMesaAbierta(mesaId);setFilter("nuevo_pedido");setNuevoPedidoMesaId(mesaId);}}
        onEditar={(o)=>{setMesaAbierta(o.mesa_id);setEditOrderRespaldo(o);setEditOrderId(o.id);}}
        onCambio={()=>{loadOrders();loadMesas();contarEntregados();}} />}
      {filter==="config"&&<ConfigEditor appConfig={appConfig} saveAppConfig={saveAppConfig} menu={menu}/>}
      {filter==="nuevo_pedido"&&<NuevoPedidoAdmin menu={menu} mesaId={nuevoPedidoMesaId} appConfig={appConfig} onClose={()=>{setFilter(nuevoPedidoMesaId?"mesas":"activos");setNuevoPedidoMesaId(null);}} onOrderPlaced={()=>{loadOrders();loadMesas();}} />}
      {editOrderId&&(
        <div style={{position:"fixed",inset:0,background:"var(--bg)",zIndex:100,overflowY:"auto"}}>
          <ModificarPedidoAdmin
            order={orders.find(o=>o.id===editOrderId) || (editOrderRespaldo?.id===editOrderId ? editOrderRespaldo : undefined)}
            menu={menu}
            appConfig={appConfig}
            onClose={()=>setEditOrderId(null)}
            onOrderSaved={()=>{loadOrders();setEditOrderId(null);setMesasRecargar(k=>k+1);}}
          />
        </div>
      )}

      {!["editor","facturacion","config","mesas","nuevo_pedido"].includes(filter)&&(
        <div style={{padding:"12px 12px 40px"}}>
          {filter==="entregados"&&(
            <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:12}}>
              <div style={{flex:1,display:"flex",alignItems:"center",gap:8,padding:"0 12px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:10}}>
                <Icon name="buscar" size={16} color="var(--text4)"/>
                <input value={histSearch} onChange={e=>setHistSearch(e.target.value)} placeholder="Buscar por nombre o teléfono"
                  style={{flex:1,padding:"11px 0",fontSize:16,color:"var(--text)"}}/>
              </div>
              {totalEntregados!=null&&!histSearch&&<span style={{fontSize:12,color:"var(--text3)",whiteSpace:"nowrap"}}>{totalEntregados.toLocaleString("es-AR")} en total</span>}
            </div>
          )}
          {filter==="entregados"&&histLoading&&filtered.length===0&&(
            <div style={{textAlign:"center",padding:"32px 0",color:"var(--text4)",fontSize:13}}>Cargando historial...</div>
          )}
          {filtered.length===0&&!(filter==="entregados"&&histLoading)&&(
            <div style={{textAlign:"center",padding:"56px 20px",color:"var(--text3)"}}>
              <Icon name="archivo" size={36} color="var(--text4)" stroke={1.5}/>
              <div style={{fontSize:16,fontWeight:600,margin:"12px 0 4px",color:"var(--text2)"}}>Sin pedidos</div>
              <div style={{fontSize:13}}>{histSearch&&filter==="entregados"?"No se encontraron pedidos con esa búsqueda":"No hay pedidos en esta categoría"}</div>
            </div>
          )}
          {filtered.map(order=>{
            // Mesa session row
            if (order._mesaSession) {
              const isExp = expandedId===order.id;
              const nItems = order.orders.reduce((s,o)=>s+(o.items?.reduce((a,c)=>a+c.qty,0)||0),0);
              const fmt2 = (n)=>`$${Number(n||0).toLocaleString("es-AR")}`;
              return(
                <div key={order.id} style={{background:"var(--surface)",border:`1px solid ${isExp?"var(--border2)":"var(--border)"}`,borderRadius:12,marginBottom:8,overflow:"hidden",boxShadow:isExp?"0 4px 14px rgba(0,0,0,.06)":"none"}}>
                  <div style={{display:"flex",alignItems:"center",gap:12,padding:"12px 14px",cursor:"pointer"}} onClick={()=>setExpandedId(isExp?null:order.id)}>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                        <span style={{fontSize:15,fontWeight:700,color:"var(--text)"}}>Mesa {order.mesa_id.replace("mv","V").replace("m","")}</span>
                        <Tag icon="mesa">Mesa</Tag>
                      </div>
                      <div style={{fontSize:12,color:"var(--text3)",marginTop:4,display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                        <span>{order.orders.length} pedido{order.orders.length!==1?"s":""} · {nItems} items · {timeAgo(order.created_at)}</span>
                        {order.pago&&<span>· <PagoTag pago={order.pago} size={11}/></span>}
                      </div>
                    </div>
                    <div style={{textAlign:"right",flexShrink:0}}>
                      <div style={{fontSize:17,fontWeight:700,color:"var(--text)"}}>{fmt2(order.total)}</div>
                      <div style={{fontSize:11,color:"var(--text4)",marginTop:1}}>Entregado</div>
                    </div>
                  </div>
                  {isExp&&(
                    <div className="fade-in" style={{padding:"0 14px 14px",borderTop:"1px solid var(--border)"}}>
                      {order.orders.map(o=>(
                        <div key={o.id} style={{marginBottom:8,padding:"8px 12px",background:"var(--bg2)",borderRadius:10,border:"1px solid var(--border)"}}>
                          <div style={{fontSize:11,color:"var(--text4)",marginBottom:4}}>#{o.id.slice(-5).toUpperCase()} · {new Date(Number(o.created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false})}</div>
                          {o.items?.filter(c=>c.item).map(c=>(
                            <div key={c.item.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"2px 0"}}>
                              <span style={{color:"var(--text2)"}}>{c.qty}× {c.item.nombre}</span>
                              <span style={{color:"var(--text3)"}}>{fmt2((c.precioUnitario??c.item.precio)*c.qty)}</span>
                            </div>
                          ))}
                        </div>
                      ))}
                      <div style={{display:"flex",justifyContent:"space-between",padding:"8px 0 0",borderTop:"1px solid var(--border)",fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif"}}>
                        <span style={{color:"var(--text3)"}}>TOTAL MESA</span>
                        <span style={{color:"#16A34A"}}>{fmt2(order.total)}</span>
                      </div>
                      {/* Cambiar cómo pagó la mesa (todos sus pedidos) */}
                      {(()=>{
                        // pago real de la mesa: suma de lo que pagó cada pedido por medio
                        const porMedio = ["efectivo","transferencia","tarjeta"].map(k=>[k, order.orders.reduce((s,o)=>s+montoPorMetodo(o,k),0)]).filter(([,m])=>m>0);
                        const unico = porMedio.length===1 ? porMedio[0][0] : null;
                        return (
                          <div style={{marginTop:12}}>
                            <div style={{fontSize:11,color:"var(--text3)",fontWeight:700,letterSpacing:.5,marginBottom:6}}>CÓMO PAGÓ LA MESA</div>
                            {porMedio.length>1&&(
                              <div style={{display:"flex",gap:10,flexWrap:"wrap",fontSize:12,marginBottom:8}}>
                                {porMedio.map(([k,m])=><span key={k} style={{display:"inline-flex",alignItems:"center",gap:4}}><PagoTag pago={k} size={12} showLabel={false}/><span style={{fontWeight:600}}>{fmt2(m)}</span></span>)}
                              </div>
                            )}
                            <div style={{display:"flex",gap:6,marginBottom:6}}>
                              {["efectivo","transferencia","tarjeta"].map(v=>{
                                const sel = unico===v, info = PAGO_INFO[v];
                                return (
                                  <button key={v} className="btn" onClick={()=>updatePagoSesion(order.orders,v)}
                                    style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:12,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:5,
                                      background:sel?info.color+"12":"var(--surface)",border:`1px solid ${sel?info.color:"var(--border2)"}`,color:sel?info.color:"var(--text3)"}}>
                                    <Icon name={info.icon} size={14}/>{v==="transferencia"?"Transf.":info.label}
                                  </button>
                                );
                              })}
                            </div>
                            {splitPayId!==order.id
                              ? <button className="btn" onClick={()=>setSplitPayId(order.id)}
                                  style={{width:"100%",padding:"9px 0",borderRadius:8,fontSize:12,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6,background:"transparent",border:"1px dashed var(--border2)",color:"var(--text3)"}}>
                                  <Icon name="mixto" size={14}/>{porMedio.length>1?"Pago con varios medios · editar":"Pagó con varios medios"}
                                </button>
                              : <PagoMixtoForm total={order.total} inicial={porMedio.length>1?Object.fromEntries(porMedio.map(([k,m])=>[k,String(m)])):{}}
                                  onCancel={()=>setSplitPayId(null)} onConfirm={(det)=>updatePagoSesion(order.orders,det)} textoConfirmar="Guardar pago"/>}
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              );
            }
            const est=ESTADOS[order.status]||ESTADOS.nuevo; const isExp=expandedId===order.id;
            return(
              <div key={order.id} className={order.status==="nuevo"?"pulse-new":""}
                style={{background:"var(--surface)",border:`1px solid ${isExp?"var(--border2)":"var(--border)"}`,borderRadius:12,marginBottom:8,overflow:"hidden",transition:"all .2s",boxShadow:isExp?"0 4px 14px rgba(0,0,0,.06)":"none"}}>
                <div style={{display:"flex",alignItems:"center",gap:12,padding:"12px 14px",cursor:"pointer"}} onClick={()=>setExpandedId(isExp?null:order.id)}>
                  <div style={{flex:1,minWidth:0}}>
                    <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
                      <span style={{fontSize:15,fontWeight:700,color:"var(--text)",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",maxWidth:"60%"}}>{order.nombre||"Sin nombre"}</span>
                      <span style={{fontSize:12,color:"var(--text4)",fontFamily:"ui-monospace,monospace"}}>#{order.id.slice(-5).toUpperCase()}</span>
                    </div>
                    <div style={{display:"flex",alignItems:"center",gap:6,marginTop:6,flexWrap:"wrap"}}>
                      {order.status!=="entregado"&&<span style={{fontSize:11,fontWeight:700,color:est.color,background:est.bg,padding:"3px 8px",borderRadius:6}}>{est.label}</span>}
                      {order.tipo==="delivery"&&<Tag icon="delivery">Delivery</Tag>}
                      {order.tipo==="retiro"&&<Tag icon="retiro">Retiro</Tag>}
                      {order.mesa_id&&<Tag icon="mesa">Mesa {order.mesa_id.replace("mv","V").replace("m","")}</Tag>}
                      {order.repartidor&&<Tag icon="moto" color="#6D28D9" bg="#F5F3FF">{order.repartidor}</Tag>}
                      <span style={{fontSize:12,color:"var(--text4)"}}>{timeAgo(order.created_at)}</span>
                    </div>
                  </div>
                  <div style={{textAlign:"right",flexShrink:0}}>
                    <div style={{fontSize:17,fontWeight:700,color:"var(--text)"}}>{fmt(order.total)}</div>
                    <div style={{fontSize:11,color:"var(--text4)",marginTop:1}}>{order.items?.reduce((s,c)=>s+c.qty,0)||0} items{order.pago?<> · <PagoTag pago={order.pago} size={11} showLabel={false}/></>:null}</div>
                  </div>
                </div>
                {isExp&&(
                  <div className="fade-in" style={{padding:"0 14px 14px",borderTop:"1px solid var(--border)"}}>
                    <div style={{paddingTop:12,marginBottom:10}}>
                      {order.items?.map(c=>(
                        <div key={c.cartKey||c.item.id} style={{borderBottom:"1px solid var(--border)",padding:"4px 0"}}>
                          <div style={{display:"flex",justifyContent:"space-between",fontSize:13}}>
                            <span style={{color:"var(--text2)"}}>{c.qty}× {c.item.nombre}</span>
                            <span style={{color:"var(--text3)"}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
                          </div>
                          {c.selecciones&&<div style={{fontSize:11,color:"var(--text4)",paddingLeft:14}}>{seleccionesLabel(c.item,c.selecciones)}</div>}
                        </div>
                      ))}
                    </div>
                    {order.telefono&&(
                      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:10}}>
                        <span style={{fontSize:13,color:"var(--text2)",display:"flex",alignItems:"center",gap:6}}><Icon name="telefono" size={14} color="var(--text3)"/>{order.telefono}</span>
                        <a href={`https://wa.me/54${order.telefono.replace(/\D/g,"")}`} target="_blank" rel="noreferrer"
                          style={{color:"#15803D",fontSize:12,textDecoration:"none",border:"1px solid #BBF7D0",padding:"3px 10px",borderRadius:6,fontWeight:600,display:"flex",alignItems:"center",gap:4}}>WhatsApp<Icon name="flecha" size={12}/></a>
                      </div>
                    )}
                    {order.tipo==="delivery"&&order.calle&&(
                      <div style={{fontSize:13,background:"var(--bg2)",borderRadius:10,padding:"10px 13px",marginBottom:10,border:"1px solid var(--border)",display:"flex",gap:10}}>
                        <Icon name="delivery" size={16} color="var(--text3)" style={{marginTop:2}}/>
                        <div>
                          <div style={{color:"var(--text3)",fontSize:11,fontWeight:700,marginBottom:3,letterSpacing:.5}}>DIRECCIÓN DE ENTREGA</div>
                          <div style={{color:"var(--text2)"}}>{order.calle} {order.numero}{order.entrecalle?` e/ ${order.entrecalle}`:""}{order.piso?`, ${order.piso}`:""}</div>
                          {order.barrio&&<div style={{color:"var(--text3)",fontSize:12,marginTop:1}}>{order.barrio}</div>}
                        </div>
                      </div>
                    )}
                    {order.notas&&(
                      <div style={{fontSize:13,color:"var(--text2)",background:"#FFFBEB",borderRadius:10,padding:"10px 13px",marginBottom:12,border:"1px solid #FDE68A",lineHeight:1.5,display:"flex",gap:10}}>
                        <Icon name="nota" size={15} color="#B45309" style={{marginTop:2}}/><span>{order.notas}</span>
                      </div>
                    )}
                    {/* Asignar repartidor - solo cuando está listo para despachar */}
                    {order.tipo==="delivery"&&order.status==="listo"&&(
                      <div style={{marginBottom:12}}>
                        <div style={{fontSize:11,color:"var(--text3)",fontWeight:700,letterSpacing:.5,marginBottom:6,display:"flex",alignItems:"center",gap:5}}><Icon name="moto" size={13}/>REPARTIDOR</div>
                        <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
                          {appConfig.repartidores.map(r=>(
                            <button key={r} className="btn" onClick={()=>updateRepartidor(order,r)}
                              style={{padding:"8px 14px",borderRadius:8,fontSize:13,fontWeight:600,
                                background:order.repartidor===r?"#18181B":"var(--surface)",
                                border:`1px solid ${order.repartidor===r?"#18181B":"var(--border2)"}`,
                                color:order.repartidor===r?"#fff":"var(--text2)",
                                display:"flex",alignItems:"center",gap:5}}>
                              {order.repartidor===r&&<Icon name="check" size={13}/>}{r}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {/* Cambio de método de pago - solo para pedidos sin mesa */}
                    {!order.mesa_id&&(
                    <div style={{marginTop:10,marginBottom:8}}>
                      <div style={{fontSize:11,color:"var(--text3)",fontWeight:700,letterSpacing:.5,marginBottom:6}}>MEDIO DE PAGO</div>
                      <div style={{display:"flex",gap:6}}>
                        {["efectivo","transferencia","tarjeta"].map(v=>{
                          const sel = order.pago===v, info = PAGO_INFO[v];
                          return (
                            <button key={v} className="btn" onClick={()=>updatePago(order,v)}
                              style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:12,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:5,
                                background:sel?info.color+"12":"var(--surface)",
                                border:`1px solid ${sel?info.color:"var(--border2)"}`,
                                color:sel?info.color:"var(--text3)"}}>
                              <Icon name={info.icon} size={14}/>{v==="transferencia"?"Transf.":info.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>)}
                    {/* Detallar valores - pago mixto */}
                    {!order.mesa_id&&(
                    <div style={{marginBottom:8}}>
                      {splitPayId!==order.id?(
                        <button className="btn" onClick={()=>setSplitPayId(order.id)}
                          style={{width:"100%",padding:"9px 0",borderRadius:8,fontSize:12,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6,
                            background:order.pago==="mixto"?PAGO_INFO.mixto.color+"12":"transparent",
                            border:`1px ${order.pago==="mixto"?"solid":"dashed"} ${order.pago==="mixto"?PAGO_INFO.mixto.color:"var(--border2)"}`,
                            color:order.pago==="mixto"?PAGO_INFO.mixto.color:"var(--text3)"}}>
                          <Icon name="mixto" size={14}/>{order.pago==="mixto"?"Pago con varios medios · editar":"Pagó con varios medios"}
                        </button>
                      ):(
                        <PagoMixtoForm total={order.total}
                          inicial={order.pago==="mixto"&&Array.isArray(order.pago_detalle)?Object.fromEntries(order.pago_detalle.map(d=>[d.metodo,String(d.monto)])):{}}
                          onCancel={()=>setSplitPayId(null)} onConfirm={(det)=>updatePagoDetalle(order,det)} textoConfirmar="Guardar pago"/>
                      )}
                      {order.pago==="mixto"&&order.pago_detalle&&splitPayId!==order.id&&(
                        <div style={{marginTop:6,display:"flex",gap:10,flexWrap:"wrap",fontSize:12}}>
                          {order.pago_detalle.map(d=>(
                            <span key={d.metodo} style={{display:"inline-flex",alignItems:"center",gap:4}}>
                              <PagoTag pago={d.metodo} size={12} showLabel={false}/><span style={{fontWeight:600,color:"var(--text2)"}}>{fmt(d.monto)}</span>
                            </span>
                          ))}
                        </div>
                      )}
                    </div>)}
                    <div style={{display:"flex",gap:8,marginTop:10,flexWrap:"wrap"}}>
                      {est.next&&(()=>{
                        const needsRep = est.next==="entregado" && order.tipo==="delivery" && !order.repartidor;
                        return(
                          <button className="btn"
                            onClick={()=>{ if(needsRep) return; updateStatus(order,est.next); if(est.next==="entregado" && !order.mesa_id) printTicket(order); /* la cuenta de una mesa se imprime al cobrarla */ if(est.next==="preparando") printKitchenTickets(order); }}
                            title={needsRep?"Asigná un repartidor antes de despachar":""}
                            style={{flex:"1 1 100%",padding:"12px 0",borderRadius:10,
                              background:needsRep?"var(--surface2)":est.ring,
                              border:"none",
                              color:needsRep?"var(--text4)":"#fff",
                              fontSize:14,fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:6,
                              cursor:needsRep?"not-allowed":"pointer",transition:"all .2s"}}>
                            {needsRep?<><Icon name="alerta" size={15}/>Elegí un repartidor primero</>:<>{est.nextLabel.replace(/\s*[✓→]\s*/g," ").trim()}<Icon name="flecha" size={15}/></>}
                          </button>
                        );
                      })()}
                      <TicketBtn order={order} onGuardado={(o)=>{ const f=x=>x.id===o.id?{...x,...o}:x; setOrders(p=>p.map(f)); setHistOrders(p=>p.map(f)); despuesDeCambiarPago([o]); }}/>
                      {["preparando","listo"].includes(order.status)&&(
                        <button className="btn" onClick={()=>setEditOrderId(order.id)} title="Modificar pedido"
                          style={{flex:1,padding:"10px 14px",borderRadius:10,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                          <Icon name="editar" size={14}/>Modificar
                        </button>
                      )}
                      <button className="btn" onClick={()=>deleteOrder(order.id)} title="Eliminar pedido" style={{flex:1,padding:"10px 14px",borderRadius:10,background:"var(--surface)",border:"1px solid #FECACA",color:"#DC2626",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}><Icon name="borrar" size={14}/>Eliminar</button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
          {filter==="entregados"&&histHasMore&&(
            <button className="btn" onClick={()=>loadHistorial(false, histSearch, histOrders.length)} disabled={histLoading}
              style={{width:"100%",padding:"13px 0",marginTop:4,borderRadius:12,background:"var(--surface)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:14,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5}}>
              {histLoading?"Cargando...":"CARGAR 50 PEDIDOS MÁS"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function MenuEditor({ menu, saveMenu }) {
  const [expandedCat, setExpandedCat] = useState(null);
  const [editId,      setEditId]      = useState(null);
  const editPanelRef = useRef(null);
  const [saved,       setSaved]       = useState(false);
  const [showBulk,    setShowBulk]    = useState(false);
  const [bulkPct,     setBulkPct]     = useState("");
  const [bulkRound,   setBulkRound]   = useState(50);
  const [bulkOpc,     setBulkOpc]     = useState(true);

  const aplicarAumento = () => {
    const pct = Number(bulkPct);
    if (!pct || isNaN(pct)) { alert("Ingresá un porcentaje válido"); return; }
    const factor = 1 + pct/100;
    const redondear = (n) => {
      if (!n || n <= 0) return n;
      const nuevo = n * factor;
      if (bulkRound > 0) return Math.round(nuevo / bulkRound) * bulkRound;
      return Math.round(nuevo);
    };
    const nuevoMenu = menu.map(cat => ({
      ...cat,
      items: cat.items.map(it => ({
        ...it,
        precio: redondear(it.precio),
        ...(bulkOpc && it.opciones?.length ? {
          opciones: it.opciones.map(g => ({
            ...g,
            choices: g.choices.map(c => ({ ...c, precio: redondear(c.precio) })),
          })),
        } : {}),
      })),
    }));
    saveMenu(nuevoMenu);
    setShowBulk(false);
    setBulkPct("");
    setSaved(true);
    setTimeout(() => setSaved(false), 2500);
  };

  const previewAumento = () => {
    const pct = Number(bulkPct);
    if (!pct || isNaN(pct)) return null;
    const factor = 1 + pct/100;
    const ejemplos = [];
    for (const cat of menu) {
      for (const it of cat.items) {
        if (it.precio > 0) {
          const nuevo = bulkRound > 0 ? Math.round(it.precio * factor / bulkRound) * bulkRound : Math.round(it.precio * factor);
          ejemplos.push({ nombre: it.nombre, antes: it.precio, despues: nuevo });
          if (ejemplos.length >= 3) break;
        }
      }
      if (ejemplos.length >= 3) break;
    }
    return ejemplos;
  };
  const editCatId  = editId?.split(":")[0];
  const editItemId = editId?.split(":")[1];
  const editCat    = editCatId  ? menu.find(c=>c.id===editCatId)  : null;
  const editItem   = editCat    ? editCat.items.find(i=>i.id===editItemId) : null;
  const updCat  = (catId,ch)        => saveMenu(menu.map(c=>c.id===catId?{...c,...ch}:c));
  const updItem = (catId,itemId,ch) => saveMenu(menu.map(c=>c.id===catId?{...c,items:c.items.map(i=>i.id===itemId?{...i,...ch}:i)}:c));
  useEffect(() => {
    if (editId && editPanelRef.current) {
      setTimeout(() => editPanelRef.current.scrollIntoView({behavior:"smooth", block:"start"}), 50);
    }
  }, [editId]);

  const delItem = (catId,itemId)    => { if(!window.confirm("¿Eliminar este producto?"))return; saveMenu(menu.map(c=>c.id===catId?{...c,items:c.items.filter(i=>i.id!==itemId)}:c)); if(editItemId===itemId)setEditId(null); };
  const addItem = (catId)           => { const ni={id:genId(),nombre:"Nuevo producto",desc:"",precio:0}; saveMenu(menu.map(c=>c.id===catId?{...c,items:[...c.items,ni]}:c)); setEditId(`${catId}:${ni.id}`); setExpandedCat(catId); };
  const addCat  = ()                => { const nc={id:genId(),nombre:"Nueva categoría",emoji:"🍴",desc:"",items:[]}; saveMenu([...menu,nc]); setExpandedCat(nc.id); };
  const delCat  = (catId)           => { if(!window.confirm("¿Eliminar esta categoría?"))return; saveMenu(menu.filter(c=>c.id!==catId)); if(expandedCat===catId)setExpandedCat(null); };
  const handleFile = async (catId,itemId,file) => {
    if(!file) return;
    const ext = file.name.split(".").pop();
    const path = `items/${catId}-${itemId}-${Date.now()}.${ext}`;
    const { data, error } = await supabase.storage.from("menu-images").upload(path, file, { upsert:true });
    if (error) { alert("Error al subir imagen: " + error.message); return; }
    const { data: urlData } = supabase.storage.from("menu-images").getPublicUrl(path);
    updItem(catId, itemId, { imagen: urlData.publicUrl });
  };
  const flash = () => { setSaved(true); setTimeout(()=>setSaved(false),2000); };

  return (
    <div className="fade-in" style={{padding:14,paddingBottom:40}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
        <div>
          <div className="sh" style={{fontSize:24,color:"var(--text)"}}>EDITOR DEL MENÚ</div>
          <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>Tocá cualquier producto para editarlo</div>
        </div>
        <div style={{display:"flex",gap:8,alignItems:"center"}}>
          {saved&&<span className="fade-in" style={{fontSize:12,color:"#16A34A",fontWeight:700}}>✓ Guardado</span>}
          <button className="btn" onClick={()=>setShowBulk(true)} style={{background:"#FEF3C7",border:"1px solid #FDE68A",borderRadius:10,padding:"8px 14px",color:"#B45309",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}><span style={{display:"inline-flex",alignItems:"center",gap:5}}><Icon name="subir" size={14}/>AUMENTAR %</span></button>
          <button className="btn" onClick={flash} style={{background:"#F0FDF4",border:"1px solid #BBF7D0",borderRadius:10,padding:"8px 16px",color:"#16A34A",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>GUARDAR</button>
        </div>
      </div>
      {showBulk && (
        <div onClick={()=>setShowBulk(false)} style={{position:"fixed",inset:0,background:"rgba(0,0,0,.5)",zIndex:9999,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
          <div onClick={e=>e.stopPropagation()} className="slide-up" style={{background:"var(--surface)",borderRadius:16,padding:20,maxWidth:420,width:"100%",boxShadow:"0 20px 50px rgba(0,0,0,.3)"}}>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:14}}>
              <div className="sh" style={{fontSize:20,color:"#B45309"}}>AUMENTAR PRECIOS</div>
              <button className="btn" onClick={()=>setShowBulk(false)} style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,padding:"4px 10px",color:"var(--text3)",fontSize:12,fontWeight:600}}>✕</button>
            </div>
            <div style={{fontSize:12,color:"var(--text3)",marginBottom:14,lineHeight:1.5}}>
              Aplica un porcentaje a todos los precios del menú. Usá un número negativo para bajar precios.
            </div>
            <div style={{marginBottom:12}}>
              <div style={{fontSize:10,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>PORCENTAJE (%)</div>
              <input type="number" step="0.5" value={bulkPct} onChange={e=>setBulkPct(e.target.value)} placeholder="Ej: 15"
                autoFocus
                style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:9,fontSize:22,fontWeight:800,color:"#B45309",fontFamily:"'Barlow Condensed',sans-serif",textAlign:"center"}}/>
            </div>
            <div style={{marginBottom:12}}>
              <div style={{fontSize:10,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>REDONDEAR A</div>
              <div style={{display:"flex",gap:6}}>
                {[0,50,100,500].map(r=>(
                  <button key={r} className="btn" onClick={()=>setBulkRound(r)}
                    style={{flex:1,padding:"8px 0",borderRadius:8,fontSize:12,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif",
                      background:bulkRound===r?"#FEF3C7":"var(--bg2)",
                      border:`1px solid ${bulkRound===r?"#FDE68A":"var(--border)"}`,
                      color:bulkRound===r?"#B45309":"var(--text3)"}}>
                    {r===0?"Sin redondeo":`$${r}`}
                  </button>
                ))}
              </div>
            </div>
            <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 12px",background:"var(--bg2)",borderRadius:9,border:"1px solid var(--border)",marginBottom:12}}>
              <div style={{fontSize:12,fontWeight:600,color:"var(--text)"}}>Aumentar también precios de opciones</div>
              <div onClick={()=>setBulkOpc(!bulkOpc)}
                style={{width:38,height:21,borderRadius:11,background:bulkOpc?"#B45309":"var(--border)",cursor:"pointer",position:"relative",transition:"background .2s",flexShrink:0}}>
                <div style={{width:15,height:15,borderRadius:"50%",background:"#fff",position:"absolute",top:3,left:bulkOpc?"20px":"3px",transition:"left .2s",boxShadow:"0 1px 3px rgba(0,0,0,.2)"}}/>
              </div>
            </div>
            {bulkPct && !isNaN(Number(bulkPct)) && (
              <div style={{background:"#FFFBEB",border:"1px solid #FDE68A",borderRadius:9,padding:"10px 12px",marginBottom:14}}>
                <div style={{fontSize:10,color:"#B45309",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1,marginBottom:6}}>PREVIEW</div>
                {(previewAumento()||[]).map((ej,i)=>(
                  <div key={i} style={{display:"flex",justifyContent:"space-between",fontSize:12,marginBottom:3,color:"var(--text2)"}}>
                    <span style={{overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",marginRight:8}}>{ej.nombre}</span>
                    <span style={{whiteSpace:"nowrap",fontWeight:700}}>{fmt(ej.antes)} → <span style={{color:"#B45309"}}>{fmt(ej.despues)}</span></span>
                  </div>
                ))}
              </div>
            )}
            <div style={{display:"flex",gap:8}}>
              <button className="btn" onClick={()=>setShowBulk(false)} style={{flex:1,padding:"11px 0",borderRadius:10,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text3)",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>CANCELAR</button>
              <button className="btn" onClick={()=>{ if(window.confirm(`¿Aplicar ${bulkPct}% a todos los precios? Esta acción se guarda inmediatamente.`)) aplicarAumento(); }}
                style={{flex:2,padding:"11px 0",borderRadius:10,background:"#B45309",border:"none",color:"#fff",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>
                APLICAR
              </button>
            </div>
          </div>
        </div>
      )}
      {menu.map(cat=>(
        <div key={cat.id} style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:14,marginBottom:10,overflow:"hidden",boxShadow:"0 1px 3px rgba(0,0,0,.04)"}}>
          <div style={{display:"flex",alignItems:"center",gap:10,padding:"12px 14px",cursor:"pointer",borderBottom:expandedCat===cat.id?"1px solid var(--border)":"none"}}
            onClick={()=>setExpandedCat(expandedCat===cat.id?null:cat.id)}>
            <input value={cat.emoji} onChange={e=>updCat(cat.id,{emoji:e.target.value})} onClick={e=>e.stopPropagation()}
              style={{width:36,padding:"4px 0",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,fontSize:18,textAlign:"center"}}/>
            <input value={cat.nombre} onChange={e=>updCat(cat.id,{nombre:e.target.value})} onClick={e=>e.stopPropagation()}
              style={{flex:1,padding:"7px 10px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,fontSize:14,fontWeight:700,color:"var(--text)"}}/>
            <span style={{fontSize:11,color:"var(--text4)",whiteSpace:"nowrap"}}>{cat.items.length} prod.</span>
            <span style={{color:"var(--text4)",fontSize:13}}>{expandedCat===cat.id?"▲":"▼"}</span>
          </div>
          {expandedCat===cat.id&&(
            <div className="fade-in" style={{padding:"8px 10px 12px",background:"var(--bg2)"}}>
              <div style={{marginBottom:10}}>
                <input value={cat.desc||""} onChange={e=>updCat(cat.id,{desc:e.target.value})} placeholder="Descripción (opcional)"
                  style={{width:"100%",padding:"8px 12px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:9,fontSize:12,color:"var(--text2)"}}/>
              </div>
              {cat.items.map(item=>(
                <div key={item.id} style={{marginBottom:6}}>
                  <div onClick={()=>setEditId(editId===`${cat.id}:${item.id}`?null:`${cat.id}:${item.id}`)}
                    style={{display:"flex",alignItems:"center",gap:10,padding:"9px 12px",borderRadius:10,cursor:"pointer",
                      background:editId===`${cat.id}:${item.id}`?"#FAF5FF":"var(--surface)",
                      border:`1px solid ${editId===`${cat.id}:${item.id}`?"#E9D5FF":"var(--border)"}`,transition:"all .2s"}}>
                    <div style={{width:38,height:38,borderRadius:8,overflow:"hidden",flexShrink:0,background:"var(--bg2)",display:"flex",alignItems:"center",justifyContent:"center",border:"1px solid var(--border)"}}>
                      {item.imagen?<img src={item.imagen} alt="" style={{width:"100%",height:"100%",objectFit:"cover"}} onError={e=>{e.target.style.display="none";}}/>:<Icon name="imagen" size={16} color="var(--text4)"/>}
                    </div>
                    <div style={{flex:1,minWidth:0}}>
                      <div style={{fontSize:13,fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",color:item.disponible===false?"var(--text4)":"var(--text)"}}>
                        {item.disponible===false&&<Icon name="prohibido" size={12} color="#DC2626" style={{marginRight:4}}/>}{item.soloAdmin&&<Icon name="usuario" size={12} color="var(--text3)" style={{marginRight:4}}/>}{item.nombre}
                      </div>
                      <div className="sh" style={{fontSize:13,color:"var(--red)",marginTop:1}}>{fmt(item.precio)}{item.opciones?.length?<span style={{fontSize:10,color:"var(--text4)",marginLeft:6,fontFamily:"'Barlow',sans-serif",fontWeight:400}}>{item.opciones.length} grupo{item.opciones.length!==1?"s":""} de opciones</span>:null}</div>
                    </div>
                    <Icon name="editar" size={14} color="var(--text4)"/>
                  </div>
                  {editId===`${cat.id}:${item.id}`&&(
                    <div className="slide-up" style={{background:"var(--surface)",border:"2px solid #E9D5FF",borderRadius:12,padding:14,marginTop:4}}>
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
                        <span className="sh" style={{fontSize:14,color:"#7C3AED"}}>{item.nombre}</span>
                        <button className="btn" onClick={e=>{e.stopPropagation();setEditId(null);}} style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,padding:"4px 10px",color:"var(--text3)",fontSize:12,fontWeight:600}}>✕ Cerrar</button>
                      </div>
                      {/* Imagen */}
                      <div style={{marginBottom:10}}>
                        <div style={{fontSize:10,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>IMAGEN</div>
                        <div style={{display:"flex",gap:8,alignItems:"center"}}>
                          <div style={{width:60,height:60,borderRadius:8,overflow:"hidden",flexShrink:0,background:"var(--bg2)",border:"1px solid var(--border)",display:"flex",alignItems:"center",justifyContent:"center",position:"relative"}}>
                            {item.imagen?<><img src={item.imagen} alt="preview" style={{width:"100%",height:"100%",objectFit:"cover"}} onError={e=>{e.target.style.display="none";}}/>
                              <button className="btn" onClick={e=>{e.stopPropagation();updItem(cat.id,item.id,{imagen:""});}} style={{position:"absolute",top:2,right:2,width:16,height:16,borderRadius:"50%",background:"rgba(0,0,0,.6)",color:"#fff",fontSize:9,display:"flex",alignItems:"center",justifyContent:"center"}}>✕</button>
                            </>:<Icon name="imagen" size={20} color="var(--text4)"/>}
                          </div>
                          <div style={{flex:1,display:"flex",flexDirection:"column",gap:5}}>
                            <label className="upload-btn" style={{padding:"7px"}} onClick={e=>e.stopPropagation()}><input type="file" accept="image/*" style={{display:"none"}} onChange={e=>handleFile(cat.id,item.id,e.target.files[0])}/><Icon name="cargar" size={14}/>Subir foto</label>
                            <input value={item.imagen||""} onChange={e=>{e.stopPropagation();updItem(cat.id,item.id,{imagen:e.target.value});}} onClick={e=>e.stopPropagation()} placeholder="o pegá una URL..."
                              style={{width:"100%",padding:"6px 9px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:7,fontSize:11,color:"var(--text)"}}/>
                          </div>
                        </div>
                      </div>
                      {/* Nombre */}
                      <div style={{marginBottom:8}}>
                        <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>NOMBRE *</div>
                        <input value={item.nombre} onChange={e=>{e.stopPropagation();updItem(cat.id,item.id,{nombre:e.target.value});}} onClick={e=>e.stopPropagation()}
                          style={{width:"100%",padding:"9px 11px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,fontSize:13,fontWeight:600,color:"var(--text)"}}/>
                      </div>
                      {/* Descripcion */}
                      <div style={{marginBottom:8}}>
                        <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>DESCRIPCIÓN</div>
                        <textarea value={item.desc||""} onChange={e=>{e.stopPropagation();updItem(cat.id,item.id,{desc:e.target.value});}} onClick={e=>e.stopPropagation()} rows={2}
                          style={{width:"100%",padding:"9px 11px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,fontSize:12,resize:"none",lineHeight:1.5,color:"var(--text)"}}/>
                      </div>
                      {/* Precio */}
                      <div style={{marginBottom:8}}>
                        <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>
                          {item.porKilo?"PRECIO POR KG ($)":"PRECIO BASE ($)"} {item.opciones?.length&&!item.porKilo?"(precio mínimo mostrado)":""}
                        </div>
                        <input type="number" min="0" step="100" value={item.precio} onChange={e=>{e.stopPropagation();updItem(cat.id,item.id,{precio:Number(e.target.value)});}} onClick={e=>e.stopPropagation()}
                          style={{width:"100%",padding:"9px 11px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:8,fontSize:16,fontWeight:800,color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif"}}/>
                      </div>
                      {/* Por kilo toggle */}
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"9px 11px",background:"var(--bg2)",borderRadius:8,border:"1px solid var(--border)",marginBottom:6}} onClick={e=>e.stopPropagation()}>
                        <div>
                          <div style={{fontSize:12,fontWeight:600,color:"var(--text)"}}>Venta por kilo</div>
                          <div style={{fontSize:10,color:"var(--text3)"}}>El admin ingresa el peso en kg al agregar al pedido</div>
                        </div>
                        <div onClick={()=>updItem(cat.id,item.id,{porKilo:!item.porKilo})}
                          style={{width:38,height:21,borderRadius:11,background:item.porKilo?"#D97706":"var(--border)",cursor:"pointer",position:"relative",transition:"background .2s",flexShrink:0,marginLeft:10}}>
                          <div style={{width:15,height:15,borderRadius:"50%",background:"#fff",position:"absolute",top:3,left:item.porKilo?"20px":"3px",transition:"left .2s",boxShadow:"0 1px 3px rgba(0,0,0,.2)"}}/>
                        </div>
                      </div>
                      {/* Disponible toggle */}
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"9px 11px",background:"var(--bg2)",borderRadius:8,border:"1px solid var(--border)",marginBottom:6}} onClick={e=>e.stopPropagation()}>
                        <div style={{fontSize:12,fontWeight:600,color:"var(--text)"}}>Disponible en el menú</div>
                        <div onClick={()=>updItem(cat.id,item.id,{disponible:item.disponible===false})}
                          style={{width:38,height:21,borderRadius:11,background:item.disponible!==false?"var(--red)":"var(--border)",cursor:"pointer",position:"relative",transition:"background .2s",flexShrink:0}}>
                          <div style={{width:15,height:15,borderRadius:"50%",background:"#fff",position:"absolute",top:3,left:item.disponible!==false?"20px":"3px",transition:"left .2s",boxShadow:"0 1px 3px rgba(0,0,0,.2)"}}/>
                        </div>
                      </div>
                      {/* Solo Admin toggle */}
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"9px 11px",background:"var(--bg2)",borderRadius:8,border:"1px solid var(--border)",marginBottom:10}} onClick={e=>e.stopPropagation()}>
                        <div>
                          <div style={{fontSize:12,fontWeight:600,color:"var(--text)"}}>Solo admin</div>
                          <div style={{fontSize:10,color:"var(--text3)"}}>Oculto en el menú de clientes, visible al hacer pedidos desde admin</div>
                        </div>
                        <div onClick={()=>updItem(cat.id,item.id,{soloAdmin:!item.soloAdmin})}
                          style={{width:38,height:21,borderRadius:11,background:item.soloAdmin?"#7C3AED":"var(--border)",cursor:"pointer",position:"relative",transition:"background .2s",flexShrink:0,marginLeft:10}}>
                          <div style={{width:15,height:15,borderRadius:"50%",background:"#fff",position:"absolute",top:3,left:item.soloAdmin?"20px":"3px",transition:"left .2s",boxShadow:"0 1px 3px rgba(0,0,0,.2)"}}/>
                        </div>
                      </div>
                      {/* Opciones */}
                      <div style={{marginBottom:10}}>
                        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
                          <div style={{fontSize:10,color:"#7C3AED",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>GRUPOS DE OPCIONES</div>
                          <button className="btn" onClick={e=>{e.stopPropagation();const ng={id:genId(),nombre:"Nuevo grupo",tipo:"radio",obligatorio:false,choices:[]};updItem(cat.id,item.id,{opciones:[...(item.opciones||[]),ng]});}}
                            style={{padding:"4px 10px",borderRadius:7,background:"#FAF5FF",border:"1px solid #E9D5FF",color:"#7C3AED",fontSize:11,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>
                            + Agregar grupo
                          </button>
                        </div>
                        {(item.opciones||[]).length===0&&<div style={{fontSize:12,color:"var(--text4)",fontStyle:"italic",padding:"6px 0"}}>Sin opciones — el cliente agrega directo al carrito</div>}
                        {(item.opciones||[]).map((grupo,gi)=>(
                          <div key={grupo.id} style={{background:"var(--bg2)",borderRadius:9,padding:"10px 12px",marginBottom:8,border:"1px solid var(--border)"}} onClick={e=>e.stopPropagation()}>
                            <div style={{display:"flex",gap:6,alignItems:"center",marginBottom:8}}>
                              <input value={grupo.nombre} onChange={e=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,nombre:e.target.value}:g)})}
                                style={{flex:1,padding:"6px 9px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:7,fontSize:12,fontWeight:600,color:"var(--text)"}}
                                placeholder="Nombre del grupo"/>
                              <select value={grupo.tipo} onChange={e=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,tipo:e.target.value}:g)})}
                                style={{padding:"6px 8px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:7,fontSize:11,color:"var(--text)"}}>
                                <option value="radio">Una opción</option>
                                <option value="checkbox">Varias opciones</option>
                              </select>
                              <div style={{display:"flex",alignItems:"center",gap:4,fontSize:11,color:"var(--text3)"}}>
                                <span>Oblig.</span>
                                <div onClick={()=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,obligatorio:!g.obligatorio}:g)})}
                                  style={{width:30,height:17,borderRadius:9,background:grupo.obligatorio?"var(--red)":"var(--border)",cursor:"pointer",position:"relative",transition:"background .2s",flexShrink:0}}>
                                  <div style={{width:11,height:11,borderRadius:"50%",background:"#fff",position:"absolute",top:3,left:grupo.obligatorio?"16px":"3px",transition:"left .2s"}}/>
                                </div>
                              </div>
                              <button className="btn" onClick={()=>updItem(cat.id,item.id,{opciones:item.opciones.filter((_,i)=>i!==gi)})}
                                style={{width:22,height:22,borderRadius:6,background:"#FFF1F2",border:"1px solid #FECDD3",color:"#CC1F1F",fontSize:12,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>✕</button>
                            </div>
                            {grupo.choices.map((ch,ci)=>(
                              <div key={ch.id} style={{display:"flex",gap:5,alignItems:"center",marginBottom:5}}>
                                <input value={ch.nombre} onChange={e=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,choices:g.choices.map((c,j)=>j===ci?{...c,nombre:e.target.value}:c)}:g)})}
                                  style={{flex:2,padding:"5px 8px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:6,fontSize:11,color:"var(--text)"}} placeholder="Nombre"/>
                                <input type="number" value={ch.precio} onChange={e=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,choices:g.choices.map((c,j)=>j===ci?{...c,precio:Number(e.target.value)}:c)}:g)})}
                                  style={{width:72,padding:"5px 7px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:6,fontSize:11,color:"var(--red)",fontWeight:700}} placeholder="Precio"/>
                                <div onClick={()=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,choices:g.choices.map((c,j)=>j===ci?{...c,disponible:c.disponible===false?true:false}:c)}:g)})}
                                  style={{width:28,height:16,borderRadius:8,background:ch.disponible!==false?"#16A34A":"var(--border)",cursor:"pointer",position:"relative",flexShrink:0,transition:"background .2s"}}>
                                  <div style={{width:10,height:10,borderRadius:"50%",background:"#fff",position:"absolute",top:3,left:ch.disponible!==false?"15px":"3px",transition:"left .2s"}}/>
                                </div>
                                <button className="btn" onClick={()=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,choices:g.choices.filter((_,j)=>j!==ci)}:g)})}
                                  style={{width:18,height:18,borderRadius:5,background:"#FFF1F2",border:"1px solid #FECDD3",color:"#CC1F1F",fontSize:10,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>✕</button>
                              </div>
                            ))}
                            <button className="btn" onClick={()=>updItem(cat.id,item.id,{opciones:item.opciones.map((g,i)=>i===gi?{...g,choices:[...g.choices,{id:genId(),nombre:"",precio:0}]}:g)})}
                              style={{width:"100%",padding:"5px 0",borderRadius:6,background:"transparent",border:"1px dashed var(--border2)",color:"var(--text4)",fontSize:11,marginTop:2}}>
                              + opción
                            </button>
                          </div>
                        ))}
                      </div>
                      {/* Eliminar */}
                      <button className="btn" onClick={e=>{e.stopPropagation();delItem(cat.id,item.id);}}
                        style={{width:"100%",padding:"8px 0",borderRadius:8,background:"#FFF1F2",border:"1px solid #FECDD3",color:"#CC1F1F",fontSize:12,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>
                        ELIMINAR ESTE PRODUCTO
                      </button>
                    </div>
                  )}
                </div>
              ))}
              <div style={{display:"flex",gap:8,marginTop:8}}>
                <button className="btn" onClick={()=>addItem(cat.id)}
                  style={{flex:1,padding:"10px 0",borderRadius:10,background:"var(--red-light)",border:"1px dashed var(--red-border)",color:"var(--red)",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>
                  + AGREGAR PRODUCTO
                </button>
                <button className="btn" onClick={()=>delCat(cat.id)}
                  style={{padding:"10px 14px",borderRadius:10,background:"#FFF1F2",border:"1px solid #FECDD3",color:"#CC1F1F",fontSize:13}}><Icon name="borrar" size={15}/></button>
              </div>
            </div>
          )}
        </div>
      ))}
      <button className="btn" onClick={addCat}
        style={{width:"100%",padding:"13px 0",borderRadius:14,background:"transparent",border:"1.5px dashed var(--border2)",color:"var(--text3)",fontSize:14,fontWeight:700,marginTop:4,fontFamily:"'Barlow Condensed',sans-serif"}}>
        + AGREGAR CATEGORÍA
      </button>
    </div>
  );
}

/* ══ CAJA WIDGET ══════════════════════════════════════════════ */
function CajaWidget({ caja, cajaLoading, onAbrir, onCerrar, onPrepararCierre, onAgregarMovimiento, totEf=0, sinCobrar=[], ultimoCierre, ultimaCaja }) {
  const lastCierre = ultimoCierre?.monto_cierre != null ? Number(ultimoCierre.monto_cierre) : null;
  // La última caja se cerró sola (nadie hizo el arqueo): el efectivo inicial hay que contarlo
  const ultimaSinArqueo = ultimaCaja && ultimaCaja.monto_cierre == null;
  const [preparando, setPreparando] = useState(false);
  const [showForm,    setShowForm]    = useState(false);
  const [monto,       setMonto]       = useState("");
  const [notas,       setNotas]       = useState("");
  const [showMov,     setShowMov]     = useState(false);
  const [movTipo,     setMovTipo]     = useState("salida");
  const [movMonto,    setMovMonto]    = useState("");
  const [movDesc,     setMovDesc]     = useState("");
  const [movLoading,  setMovLoading]  = useState(false);
  // Arqueo de billetes (cierre)
  const BILLETES = [100,200,500,1000,2000,5000,10000,20000];
  const [arqueo, setArqueo] = useState(()=>Object.fromEntries(BILLETES.map(b=>[b,0])));
  const arqueoTotal = BILLETES.reduce((s,b)=>s+b*arqueo[b],0);

  const fmt     = (n) => `$${Number(n||0).toLocaleString("es-AR")}`;
  const abierta = caja?.estado === "abierta";
  const movimientos    = caja?.movimientos || [];
  const totalSalidas   = movimientos.filter(m=>m.tipo==="salida").reduce((s,m)=>s+Number(m.monto),0);
  const totalEntradas  = movimientos.filter(m=>m.tipo==="entrada").reduce((s,m)=>s+Number(m.monto),0);
  const saldoInicial   = Number(caja?.monto_apertura || 0);
  const esperado       = saldoInicial + totEf - totalSalidas + totalEntradas;
  const montoReal      = monto !== "" ? Number(monto) : null;
  const diferencia     = montoReal !== null ? montoReal - esperado : null;

  const toggleForm = async () => {
    if (!showForm) {
      // Pre-fill: apertura con cierre anterior, cierre vacío (hay que contar)
      if (!abierta && lastCierre != null && !ultimaSinArqueo) setMonto(String(lastCierre));
      else setMonto("");
      setNotas("");
      setArqueo(Object.fromEntries(BILLETES.map(b=>[b,0])));
      // Al cerrar, traer pedidos y caja frescos para que el esperado sea el real
      if (abierta && onPrepararCierre) { setPreparando(true); try { await onPrepararCierre(); } finally { setPreparando(false); } }
    }
    setShowForm(!showForm);
  };

  const handleSubmit = async () => {
    if (monto === "" || isNaN(Number(monto)) || Number(monto) < 0) {
      alert(abierta ? "Escribí cuánto efectivo contaste en la caja (si no hay nada, poné 0)." : "Escribí con cuánto efectivo arranca la caja (si no hay nada, poné 0).");
      return;
    }
    const m = Number(monto);
    if (abierta) {
      const sinEntregar = sinCobrar.filter(o=>o.status!=="pendiente_pago");
      if (sinEntregar.length > 0 && !window.confirm(`Hay ${sinEntregar.length} pedido${sinEntregar.length!==1?"s":""} de hoy sin marcar como entregado (o mesas sin cobrar).

Esa plata NO está sumada en el esperado. Lo mejor es marcarlos como entregados antes de cerrar.

¿Cerrar la caja igual?`)) return;
      if (m === 0 && esperado > 0 && !window.confirm(`Pusiste $0 de efectivo contado, pero se esperaban ${fmt(esperado)}.

¿Seguro que en la caja no queda nada?`)) return;
      const dif = m - esperado;
      if (Math.abs(dif) >= 1000 && !window.confirm(`La caja da una diferencia de ${dif>0?"+":""}${fmt(dif)} (${dif>0?"sobra":"falta"} plata).

Esperado: ${fmt(esperado)}
Contado: ${fmt(m)}

¿Revisaste los retiros y los pedidos? ¿Cerrar igual?`)) return;
      const r = await onCerrar(monto, notas, esperado);
      if (r && r.ok === false) return; // se queda el formulario abierto para corregir
    } else {
      if (lastCierre != null && !ultimaSinArqueo && m !== lastCierre && !window.confirm(`El cierre anterior (${fechaCorta(ultimoCierre.fecha)}) dejó ${fmt(lastCierre)} en la caja y estás abriendo con ${fmt(m)}.

¿Es correcto?`)) return;
      await onAbrir(monto, notas); // si falla ya avisa con un cartel
    }
    setShowForm(false); setMonto(""); setNotas("");
    setArqueo(Object.fromEntries(BILLETES.map(b=>[b,0])));
  };

  const handleAgregarMov = async () => {
    if (!movMonto || Number(movMonto) <= 0) return;
    setMovLoading(true);
    const result = await onAgregarMovimiento(movTipo, movMonto, movDesc);
    setMovLoading(false);
    if (result && result.ok === false) {
      alert("No se pudo guardar el movimiento:\n" + (result.error||"error desconocido") + "\n\nIntentá de nuevo.");
      return;
    }
    setShowMov(false); setMovMonto(""); setMovDesc(""); setMovTipo("salida");
  };

  const btnSec = {padding:"10px 0",background:"var(--surface)",border:"1px solid var(--border2)",borderRadius:10,color:"var(--text2)",fontSize:14,fontWeight:600};
  const inputBase = {width:"100%",padding:"11px 13px",background:"var(--surface)",border:"1px solid var(--border2)",borderRadius:10,color:"var(--text)"};
  const aviso = {background:"#FFFBEB",border:"1px solid #FCD34D",borderRadius:10,padding:"10px 13px",fontSize:13,color:"#92400E",lineHeight:1.45,display:"flex",gap:10};

  return (
    <div style={{marginBottom:16}}>
      {/* Estado actual */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:"14px 16px",display:"flex",alignItems:"center",justifyContent:"space-between",gap:12}}>
        <div style={{display:"flex",alignItems:"center",gap:12,minWidth:0}}>
          <span style={{width:38,height:38,borderRadius:10,background:abierta?"#DCFCE7":"var(--surface2)",display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0}}>
            <Icon name="caja" size={19} color={abierta?"#15803D":"var(--text3)"}/>
          </span>
          <div>
            <div style={{display:"flex",alignItems:"center",gap:8}}>
              <span style={{fontSize:16,fontWeight:700,color:"var(--text)"}}>{caja?(abierta?"Caja abierta":"Caja cerrada"):"Sin caja hoy"}</span>
              <span style={{width:8,height:8,borderRadius:"50%",background:abierta?"#22C55E":"#A1A1AA"}}/>
            </div>
            {caja&&<div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>
              {abierta?`Abrió ${caja.hora_apertura}`:`Cerró ${caja.hora_cierre||"automáticamente"}`}
              {` · Inicial ${fmt(caja.monto_apertura)}`}
            </div>}
          </div>
        </div>
        <button className="btn" onClick={toggleForm} disabled={preparando}
          style={{padding:"9px 16px",borderRadius:10,background:abierta?"var(--surface)":"#18181B",border:abierta?"1px solid var(--border2)":"none",color:abierta?"var(--text)":"#fff",fontSize:13,fontWeight:600,whiteSpace:"nowrap",flexShrink:0}}>
          {preparando?"Actualizando...":abierta?"Cerrar caja":"Abrir caja"}
        </button>
      </div>

      {/* Caja de otro día que se reabrió para corregir: hay que cerrarla para poder abrir la de hoy */}
      {abierta&&caja.fecha!==fechaNegocio()&&(
        <div style={{...aviso,marginTop:8}}>
          <Icon name="alerta" size={16} color="#B45309" style={{marginTop:1}}/>
          <span>Esta es la caja del <strong>{fechaCorta(caja.fecha)}</strong>, que se reabrió para corregir algo. Cuando termines, cerrala para poder abrir la caja de hoy. Mientras tanto la web no toma pedidos.</span>
        </div>
      )}

      {/* ── Movimientos de efectivo (solo cuando está abierta) ── */}
      {abierta&&(
        <div style={{marginTop:10,background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,overflow:"hidden"}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 14px",borderBottom:(showMov||movimientos.length>0)?"1px solid var(--border)":"none"}}>
            <div style={{fontSize:13,fontWeight:600,color:"var(--text2)"}}>Retiros y entradas de efectivo</div>
            <button className="btn" onClick={()=>setShowMov(!showMov)}
              style={{fontSize:12,padding:"6px 12px",borderRadius:8,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontWeight:600}}>
              {showMov?"Cerrar":"+ Agregar"}
            </button>
          </div>

          {showMov&&(
            <div className="fade-in" style={{padding:14,background:"var(--bg2)",borderBottom:movimientos.length>0?"1px solid var(--border)":"none"}}>
              <div style={{display:"flex",gap:4,marginBottom:10,background:"var(--surface2)",padding:3,borderRadius:9}}>
                {[{k:"salida",l:"Retiro / salida"},{k:"entrada",l:"Entrada"}].map(t=>(
                  <button key={t.k} className="btn" onClick={()=>setMovTipo(t.k)}
                    style={{flex:1,padding:"8px 0",borderRadius:7,fontSize:13,fontWeight:600,
                      background:movTipo===t.k?"var(--surface)":"transparent",
                      color:movTipo===t.k?(t.k==="salida"?"#DC2626":"#15803D"):"var(--text3)",
                      boxShadow:movTipo===t.k?"0 1px 3px rgba(0,0,0,.1)":"none"}}>
                    {t.l}
                  </button>
                ))}
              </div>
              <input type="number" min="1" value={movMonto} onChange={e=>setMovMonto(e.target.value)} placeholder="Monto $"
                style={{...inputBase,fontSize:17,fontWeight:600,marginBottom:8}}/>
              <input value={movDesc} onChange={e=>setMovDesc(e.target.value)}
                placeholder={movTipo==="salida"?"Descripción (ej: compra mercadería)":"Descripción (ej: fondo de caja extra)"}
                style={{...inputBase,fontSize:14,marginBottom:10}}/>
              <div style={{display:"flex",gap:8}}>
                <button className="btn" onClick={()=>{setShowMov(false);setMovMonto("");setMovDesc("");}} style={{...btnSec,flex:1}}>Cancelar</button>
                <button className="btn" onClick={handleAgregarMov} disabled={movLoading||!movMonto}
                  style={{flex:2,padding:"10px 0",background:"#18181B",borderRadius:10,color:"#fff",fontSize:14,fontWeight:600,opacity:!movMonto?.5:1}}>
                  {movLoading?"Guardando...":(movTipo==="salida"?"Confirmar retiro":"Confirmar entrada")}
                </button>
              </div>
            </div>
          )}

          {movimientos.length>0?(
            <div>
              {movimientos.map((m,i)=>(
                <div key={i} style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"10px 14px",borderBottom:i<movimientos.length-1?"1px solid var(--border)":"none"}}>
                  <div>
                    <div style={{fontSize:13,fontWeight:600,color:"var(--text)"}}>{m.tipo==="salida"?"Retiro":"Entrada"} · <span style={{fontWeight:400,color:"var(--text3)"}}>{m.descripcion}</span></div>
                    <div style={{fontSize:11,color:"var(--text4)"}}>{m.hora}</div>
                  </div>
                  <span style={{fontSize:15,fontWeight:700,color:m.tipo==="salida"?"#DC2626":"#15803D"}}>
                    {m.tipo==="salida"?"−":"+"}{fmt(m.monto)}
                  </span>
                </div>
              ))}
            </div>
          ):(!showMov&&
            <div style={{padding:"0 14px 10px",color:"var(--text4)",fontSize:12}}>Sin movimientos registrados hoy</div>
          )}
        </div>
      )}

      {/* Formulario apertura/cierre */}
      {showForm&&(
        <div className="slide-up" style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,padding:16,marginTop:10,boxShadow:"0 6px 20px rgba(0,0,0,.06)"}}>
          <div style={{fontSize:17,fontWeight:700,color:"var(--text)",marginBottom:14}}>{abierta?"Cerrar caja":"Abrir caja"}</div>

          {/* Pedidos de hoy que todavía no entraron a la caja */}
          {abierta&&sinCobrar.filter(o=>o.status!=="pendiente_pago").length>0&&(
            <div style={{...aviso,marginBottom:12,flexDirection:"column",gap:4}}>
              <div style={{fontWeight:700,display:"flex",alignItems:"center",gap:6}}><Icon name="alerta" size={15} color="#B45309"/>Hay pedidos de hoy sin marcar como entregados</div>
              <div>Su plata NO está sumada en el esperado. Marcalos como entregados (o cobrá la mesa) antes de cerrar:</div>
              <div style={{marginTop:4}}>
                {sinCobrar.filter(o=>o.status!=="pendiente_pago").slice(0,8).map(o=>(
                  <div key={o.id}>• {o.mesa_id?"Mesa "+o.mesa_id.replace("mv","V").replace("m",""):(o.nombre||"Sin nombre")} — {fmt(o.total)} ({o.status==="entregado"?"mesa sin cobrar":(ESTADOS[o.status]?.label||o.status)})</div>
                ))}
              </div>
            </div>
          )}

          {/* Resumen esperado + arqueo de billetes (solo al cerrar) */}
          {abierta&&(
            <>
              <div style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"10px 14px",marginBottom:12}}>
                {[
                  {l:"Saldo inicial",     v:fmt(saldoInicial)},
                  {l:"+ Ventas en efectivo", v:fmt(totEf)},
                  ...(totalEntradas>0?[{l:"+ Entradas",  v:fmt(totalEntradas)}]:[]),
                  ...(totalSalidas>0? [{l:"− Retiros",   v:fmt(totalSalidas)}]:[]),
                ].map(r=>(
                  <div key={r.l} style={{display:"flex",justifyContent:"space-between",padding:"4px 0",fontSize:13}}>
                    <span style={{color:"var(--text3)"}}>{r.l}</span>
                    <span style={{fontWeight:600,color:"var(--text2)"}}>{r.v}</span>
                  </div>
                ))}
                <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",paddingTop:8,marginTop:4,borderTop:"1px solid var(--border)"}}>
                  <span style={{fontSize:13,fontWeight:700,color:"var(--text)"}}>Efectivo esperado</span>
                  <span style={{fontSize:18,fontWeight:700,color:"var(--text)"}}>{fmt(esperado)}</span>
                </div>
              </div>

              <details style={{marginBottom:12}}>
                <summary style={{cursor:"pointer",fontSize:13,fontWeight:600,color:"var(--text2)",padding:"6px 0"}}>Contar billetes (opcional){arqueoTotal>0?` · ${fmt(arqueoTotal)}`:""}</summary>
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:6,margin:"8px 0"}}>
                  {BILLETES.map(b=>(
                    <div key={b} style={{display:"flex",alignItems:"center",gap:6,background:"var(--surface)",border:"1px solid var(--border)",borderRadius:8,padding:"5px 8px"}}>
                      <span style={{fontSize:13,fontWeight:600,color:"var(--text2)",minWidth:54}}>${b.toLocaleString("es-AR")}</span>
                      <span style={{color:"var(--text4)",fontSize:12}}>×</span>
                      <input type="number" min="0" value={arqueo[b]||""} onChange={e=>{const v=Math.max(0,parseInt(e.target.value)||0);setArqueo(p=>({...p,[b]:v}));}}
                        placeholder="0" style={{width:46,padding:"5px 6px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:6,fontSize:14,fontWeight:600,color:"var(--text)",textAlign:"center"}}/>
                      <span style={{fontSize:11,color:"var(--text4)",flex:1,textAlign:"right"}}>{arqueo[b]>0?fmt(b*arqueo[b]):""}</span>
                    </div>
                  ))}
                </div>
                {arqueoTotal>0&&arqueoTotal!==Number(monto||0)&&(
                  <button className="btn" onClick={()=>setMonto(String(arqueoTotal))}
                    style={{...btnSec,width:"100%",fontSize:13}}>
                    Usar {fmt(arqueoTotal)} como efectivo contado
                  </button>
                )}
              </details>
            </>
          )}

          <div style={{marginBottom:12}}>
            <div style={{fontSize:13,fontWeight:600,color:"var(--text2)",marginBottom:6}}>
              {abierta?"Efectivo contado en la caja":"Efectivo inicial en la caja"}
            </div>
            {!abierta&&lastCierre!=null&&!ultimaSinArqueo&&monto===String(lastCierre)&&(
              <div style={{fontSize:12,color:"var(--text3)",marginBottom:6}}>Precargado con lo que quedó en el cierre anterior ({fmt(lastCierre)})</div>
            )}
            {!abierta&&ultimaSinArqueo&&(
              <div style={{...aviso,marginBottom:8,fontSize:12}}><Icon name="alerta" size={14} color="#B45309" style={{marginTop:1}}/><span>La caja del {fechaCorta(ultimaCaja.fecha)} no se cerró a mano (se cerró sola, sin contar la plata). Contá el efectivo que hay ahora y escribilo acá.</span></div>
            )}
            <input type="number" min="0" value={monto} onChange={e=>setMonto(e.target.value)} placeholder="$ 0"
              style={{...inputBase,fontSize:20,fontWeight:700,padding:"12px 14px"}}/>
            {abierta&&diferencia!==null&&(
              <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginTop:8,padding:"8px 12px",borderRadius:8,
                background:diferencia===0?"#F0FDF4":Math.abs(diferencia)<1000?"#FFFBEB":"#FEF2F2"}}>
                <span style={{fontSize:13,color:"var(--text2)"}}>{diferencia===0?"La caja cierra justa":diferencia>0?"Sobra":"Falta"}</span>
                <span style={{fontSize:16,fontWeight:700,color:diferencia===0?"#15803D":Math.abs(diferencia)<1000?"#B45309":"#DC2626"}}>
                  {diferencia>0?"+":""}{fmt(diferencia)}
                </span>
              </div>
            )}
          </div>
          <div style={{marginBottom:14}}>
            <div style={{fontSize:13,fontWeight:600,color:"var(--text2)",marginBottom:6}}>Notas <span style={{fontWeight:400,color:"var(--text4)"}}>(opcional)</span></div>
            <textarea value={notas} onChange={e=>setNotas(e.target.value)} rows={2} placeholder="Observaciones del día..."
              style={{...inputBase,fontSize:14,resize:"none",lineHeight:1.5}}/>
          </div>
          <div style={{display:"flex",gap:8}}>
            <button className="btn" onClick={()=>{setShowForm(false);setMonto("");setNotas("");setArqueo(Object.fromEntries(BILLETES.map(b=>[b,0])));}}
              style={{...btnSec,flex:1}}>Cancelar</button>
            <button className="btn" onClick={handleSubmit} disabled={cajaLoading}
              style={{flex:2,padding:"11px 0",background:abierta?"#DC2626":"#15803D",borderRadius:10,color:"#fff",fontSize:14,fontWeight:700}}>
              {cajaLoading?"Guardando...":(abierta?"Confirmar cierre":"Confirmar apertura")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}


/* ══ QR DEL MENÚ ══════════════════════════════════════════════ */
// QR del menú y de cada mesa: se ve en Ajustes y se descarga como imagen lista para imprimir
const URL_MENU = "https://shako-sushi.vercel.app";
const urlBaseMenu = () => /localhost|127\.0\.0\.1/.test(window.location.hostname) ? URL_MENU : window.location.origin;

async function armarImagenQR(texto, titulo, subtitulo) {
  const W = 1000, H = 1300;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#FFFFFF"; ctx.fillRect(0, 0, W, H);
  // Logo arriba (si no carga, sigue sin logo)
  try {
    const logo = await new Promise((ok, mal) => { const i = new Image(); i.onload = () => ok(i); i.onerror = mal; i.src = LOGO_SRC; });
    ctx.save(); ctx.beginPath(); ctx.arc(W/2, 130, 85, 0, Math.PI*2); ctx.clip();
    ctx.drawImage(logo, W/2-85, 45, 170, 170); ctx.restore();
  } catch {}
  ctx.fillStyle = "#18181B"; ctx.textAlign = "center";
  ctx.font = "bold 64px sans-serif"; ctx.fillText(titulo, W/2, 300);
  const qr = document.createElement("canvas");
  await QRCode.toCanvas(qr, texto, { width: 760, margin: 1, errorCorrectionLevel: "H" });
  ctx.drawImage(qr, (W-760)/2, 350);
  ctx.fillStyle = "#CC1F1F"; ctx.font = "bold 44px sans-serif"; ctx.fillText(subtitulo, W/2, 1190);
  ctx.fillStyle = "#71717A"; ctx.font = "28px sans-serif"; ctx.fillText(texto.replace(/^https?:\/\//, ""), W/2, 1245);
  return c.toDataURL("image/png");
}

function QRMenuCard() {
  const [mesas,   setMesas]   = useState([]);
  const [elegido, setElegido] = useState("");   // "" = menú general; si no, el id de la mesa
  const [img,     setImg]     = useState("");

  useEffect(() => {
    supabase.from("mesas").select("id,nombre").order("id").then(({ data }) => setMesas(data || []));
  }, []);

  const mesa = mesas.find(m => m.id === elegido);
  const url = elegido ? `${urlBaseMenu()}/?mesa=${elegido}` : urlBaseMenu();
  const titulo = mesa ? `Mesa ${mesa.nombre || elegido}` : "Shako Sushi";
  const subtitulo = mesa ? "Escaneá y pedí desde la mesa" : "Escaneá para ver el menú";

  useEffect(() => {
    let vivo = true;
    setImg("");
    armarImagenQR(url, titulo, subtitulo).then(d => { if (vivo) setImg(d); }).catch(() => {});
    return () => { vivo = false; };
  }, [url, titulo, subtitulo]);

  const bajar = (dataUrl, nombre) => {
    const a = document.createElement("a");
    a.href = dataUrl; a.download = nombre; a.click();
  };
  const descargar = () => bajar(img, mesa ? `qr-mesa-${mesa.nombre || elegido}.png` : "qr-menu-shako-sushi.png");
  const imprimir = () => {
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<html><head><title>${titulo}</title><style>@page{margin:10mm}body{margin:0;display:flex;justify-content:center}img{width:120mm}</style></head><body><img src="${img}" onload="window.print()"></body></html>`);
    w.document.close();
  };
  const descargarTodas = async () => {
    for (const m of mesas) {
      const d = await armarImagenQR(`${urlBaseMenu()}/?mesa=${m.id}`, `Mesa ${m.nombre || m.id}`, "Escaneá y pedí desde la mesa");
      bajar(d, `qr-mesa-${m.nombre || m.id}.png`);
      await new Promise(r => setTimeout(r, 400));
    }
  };

  const btn = {padding:"10px 14px",borderRadius:10,fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6};
  return (
    <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
      <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:14}}>QR DEL MENÚ</div>
      <select value={elegido} onChange={e=>setElegido(e.target.value)}
        style={{width:"100%",padding:"10px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,color:"var(--text)",marginBottom:12}}>
        <option value="">Menú general (delivery y retiro)</option>
        {mesas.map(m => <option key={m.id} value={m.id}>Mesa {m.nombre || m.id} (piden desde la mesa)</option>)}
      </select>
      <div style={{display:"flex",justifyContent:"center",background:"var(--bg2)",borderRadius:12,padding:12,marginBottom:12}}>
        {img ? <img src={img} alt={titulo} style={{width:"100%",maxWidth:240,borderRadius:8,boxShadow:"0 1px 4px rgba(0,0,0,0.1)"}}/>
             : <div style={{height:310,display:"flex",alignItems:"center",color:"var(--text3)",fontSize:13}}>Generando…</div>}
      </div>
      <div style={{fontSize:12,color:"var(--text3)",textAlign:"center",marginBottom:12,wordBreak:"break-all"}}>{url}</div>
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8}}>
        <button className="btn" onClick={descargar} disabled={!img} style={{...btn,background:"#18181B",color:"#fff"}}>Descargar</button>
        <button className="btn" onClick={imprimir} disabled={!img} style={{...btn,background:"var(--bg2)",color:"var(--text)",border:"1px solid var(--border)"}}>Imprimir</button>
      </div>
      {mesas.length > 0 && (
        <button className="btn" onClick={descargarTodas} style={{...btn,width:"100%",marginTop:8,background:"transparent",color:"var(--text2)",border:"1px dashed var(--border)"}}>
          Descargar los QR de todas las mesas ({mesas.length})
        </button>
      )}
    </div>
  );
}

/* ══ CONFIG EDITOR ════════════════════════════════════════════ */
function ConfigEditor({ appConfig, saveAppConfig, menu=[] }) {
  const [cfg,     setCfg]     = useState({...appConfig});
  const [saved,   setSaved]   = useState(false);
  const [newRep,  setNewRep]  = useState("");

  const save = () => {
    saveAppConfig(cfg);
    setSaved(true);
    setTimeout(()=>setSaved(false), 2000);
  };
  const addRep = () => {
    const name = newRep.trim();
    if (!name || cfg.repartidores.includes(name)) return;
    setCfg(p=>({...p, repartidores:[...p.repartidores, name]}));
    setNewRep("");
  };
  const removeRep = (name) => setCfg(p=>({...p, repartidores:p.repartidores.filter(r=>r!==name)}));

  const Field = ({label, children}) => (
    <div style={{marginBottom:14}}>
      <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>{label}</div>
      {children}
    </div>
  );
  const Input = ({val, onChange, placeholder=""}) => (
    <input value={val} onChange={e=>onChange(e.target.value)} placeholder={placeholder}
      style={{width:"100%",padding:"10px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,color:"var(--text)"}}/>
  );

  return (
    <div className="fade-in" style={{padding:14,paddingBottom:40}}>
      <div style={{marginBottom:20}}>
        <div className="sh" style={{fontSize:24,color:"var(--text)"}}>CONFIGURACIÓN</div>
        <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>Los cambios se aplican al guardar</div>
      </div>

      <QRMenuCard/>

      {/* Repartidores */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
        <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:14,display:"flex",alignItems:"center",gap:6}}><Icon name="moto" size={15}/>REPARTIDORES</div>
        <div style={{display:"flex",flexWrap:"wrap",gap:8,marginBottom:12}}>
          {cfg.repartidores.map(r=>(
            <div key={r} style={{display:"flex",alignItems:"center",gap:6,background:"#FAF5FF",border:"1px solid #E9D5FF",borderRadius:20,padding:"6px 12px"}}>
              <span style={{fontSize:13,fontWeight:600,color:"#7C3AED"}}>{r}</span>
              <button className="btn" onClick={()=>removeRep(r)}
                style={{background:"none",color:"#A78BFA",fontSize:14,lineHeight:1,padding:"0 2px",fontWeight:700}}>×</button>
            </div>
          ))}
          {cfg.repartidores.length===0&&<div style={{fontSize:13,color:"var(--text4)"}}>Sin repartidores cargados</div>}
        </div>
        <div style={{display:"flex",gap:8}}>
          <input value={newRep} onChange={e=>setNewRep(e.target.value)} onKeyDown={e=>e.key==="Enter"&&addRep()}
            placeholder="Nombre del repartidor..."
            style={{flex:1,padding:"10px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13,color:"var(--text)"}}/>
          <button className="btn" onClick={addRep}
            style={{padding:"10px 18px",borderRadius:10,background:"#7C3AED",color:"#fff",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>
            + AGREGAR
          </button>
        </div>
      </div>

      {/* Horario */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
        <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:14,display:"flex",alignItems:"center",gap:6}}><Icon name="reloj" size={15}/>HORARIO</div>
        <div style={{display:"flex",gap:12,alignItems:"flex-end",flexWrap:"wrap"}}>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>APERTURA</div>
            <div style={{display:"flex",gap:6}}>
              <input type="number" min="0" max="23" value={cfg.abreH} onChange={e=>setCfg(p=>({...p,abreH:Number(e.target.value),horario:`${String(e.target.value).padStart(2,"0")}:${String(p.abreM).padStart(2,"0")} a ${String(p.cierraH).padStart(2,"0")}:${String(p.cierraM).padStart(2,"0")}`}))}
                style={{width:60,padding:"10px 8px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,textAlign:"center",color:"var(--text)"}}/>
              <span style={{fontSize:18,color:"var(--text3)",alignSelf:"center"}}>:</span>
              <input type="number" min="0" max="59" value={cfg.abreM} onChange={e=>setCfg(p=>({...p,abreM:Number(e.target.value),horario:`${String(p.abreH).padStart(2,"0")}:${String(e.target.value).padStart(2,"0")} a ${String(p.cierraH).padStart(2,"0")}:${String(p.cierraM).padStart(2,"0")}`}))}
                style={{width:60,padding:"10px 8px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,textAlign:"center",color:"var(--text)"}}/>
            </div>
          </div>
          <div style={{fontSize:18,color:"var(--text3)",paddingBottom:10}}>→</div>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>CIERRE</div>
            <div style={{display:"flex",gap:6}}>
              <input type="number" min="0" max="23" value={cfg.cierraH} onChange={e=>setCfg(p=>({...p,cierraH:Number(e.target.value),horario:`${String(p.abreH).padStart(2,"0")}:${String(p.abreM).padStart(2,"0")} a ${String(e.target.value).padStart(2,"0")}:${String(p.cierraM).padStart(2,"0")}`}))}
                style={{width:60,padding:"10px 8px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,textAlign:"center",color:"var(--text)"}}/>
              <span style={{fontSize:18,color:"var(--text3)",alignSelf:"center"}}>:</span>
              <input type="number" min="0" max="59" value={cfg.cierraM} onChange={e=>setCfg(p=>({...p,cierraM:Number(e.target.value),horario:`${String(p.abreH).padStart(2,"0")}:${String(p.abreM).padStart(2,"0")} a ${String(p.cierraH).padStart(2,"0")}:${String(e.target.value).padStart(2,"0")}`}))}
                style={{width:60,padding:"10px 8px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,textAlign:"center",color:"var(--text)"}}/>
            </div>
          </div>
          <div style={{flex:"1 1 100%",paddingBottom:2}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>TEXTO HORARIO</div>
            <input value={cfg.horario} onChange={e=>setCfg(p=>({...p,horario:e.target.value}))} placeholder="Ej: 16:30 a 23:30"
              style={{width:"100%",padding:"10px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13,color:"var(--text)"}}/>
          </div>
        </div>
      </div>

      {/* Web habilitada */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
        <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:14,display:"flex",alignItems:"center",gap:6}}><Icon name="web" size={15}/>ESTADO DE LA WEB</div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"12px 14px",background:cfg.webHabilitada?"#F0FDF4":"#FFF1F2",border:`1px solid ${cfg.webHabilitada?"#BBF7D0":"#FECDD3"}`,borderRadius:12,cursor:"pointer"}}
          onClick={()=>setCfg(p=>({...p,webHabilitada:!p.webHabilitada}))}>
          <div>
            <div style={{fontSize:14,fontWeight:700,color:cfg.webHabilitada?"#16A34A":"#CC1F1F"}}>{cfg.webHabilitada?"Web habilitada":"Web deshabilitada"}</div>
            <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>{cfg.webHabilitada?"Los clientes pueden ver el menú y hacer pedidos":"La web muestra pantalla de cerrado aunque sea horario de apertura"}</div>
          </div>
          <div style={{width:44,height:24,borderRadius:12,background:cfg.webHabilitada?"#16A34A":"#DC2626",position:"relative",transition:"background .2s",flexShrink:0}}>
            <div style={{position:"absolute",top:3,left:cfg.webHabilitada?22:3,width:18,height:18,borderRadius:9,background:"#fff",transition:"left .2s",boxShadow:"0 1px 4px rgba(0,0,0,.2)"}}/>
          </div>
        </div>
      </div>

      {/* Pagos */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
        <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:14,display:"flex",alignItems:"center",gap:6}}><Icon name="tarjeta" size={15}/>PAGOS Y COMISIONES</div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"12px 14px",background:cfg.tarjetaHabilitada?"#F0FDF4":"var(--bg2)",border:`1px solid ${cfg.tarjetaHabilitada?"#BBF7D0":"var(--border)"}`,borderRadius:12,marginBottom:12,cursor:"pointer"}}
          onClick={()=>setCfg(p=>({...p,tarjetaHabilitada:!p.tarjetaHabilitada}))}>
          <div>
            <div style={{fontSize:14,fontWeight:600,color:"var(--text)"}}>Tarjeta / Mercado Pago</div>
            <div style={{fontSize:12,color:"var(--text3)",marginTop:2}}>Habilitar como método de pago en el checkout</div>
          </div>
          <div style={{width:44,height:24,borderRadius:12,background:cfg.tarjetaHabilitada?"#16A34A":"var(--border)",position:"relative",transition:"background .2s",flexShrink:0}}>
            <div style={{position:"absolute",top:3,left:cfg.tarjetaHabilitada?22:3,width:18,height:18,borderRadius:9,background:"#fff",transition:"left .2s",boxShadow:"0 1px 4px rgba(0,0,0,.2)"}}/>
          </div>
        </div>
        <div style={{display:"flex",gap:12,alignItems:"flex-end"}}>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>% RECARGO MP (sin el %)</div>
            <div style={{display:"flex",alignItems:"center",gap:8}}>
              <input type="number" min="0" max="30" step="0.01" value={(cfg.recargoMP*100).toFixed(2)}
                onChange={e=>setCfg(p=>({...p,recargoMP:Number(e.target.value)/100}))}
                style={{flex:1,padding:"10px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:14,color:"var(--text)"}}/>
              <span style={{fontSize:16,color:"var(--text3)",fontWeight:600}}>%</span>
            </div>
          </div>
        </div>
      </div>

      {/* Alias y contacto */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
        <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:14,display:"flex",alignItems:"center",gap:6}}><Icon name="telefono" size={15}/>CONTACTO Y ALIAS</div>
        <Field label="WHATSAPP (con código de país, sin +)">
          <Input val={cfg.whatsapp} onChange={v=>setCfg(p=>({...p,whatsapp:v}))} placeholder="5491124832305"/>
        </Field>
        <Field label="ALIAS BANCO">
          <Input val={cfg.aliasBanco} onChange={v=>setCfg(p=>({...p,aliasBanco:v}))} placeholder="ALIAS.BANCO"/>
        </Field>
        <Field label="ALIAS MERCADO PAGO">
          <Input val={cfg.aliasMP} onChange={v=>setCfg(p=>({...p,aliasMP:v}))} placeholder="alias.mp"/>
        </Field>
        <Field label="TITULAR DE LA CUENTA">
          <Input val={cfg.titular} onChange={v=>setCfg(p=>({...p,titular:v}))} placeholder="Nombre Apellido"/>
        </Field>
      </div>

      {/* Promociones */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
        <div style={{fontSize:12,fontWeight:700,color:"var(--text3)",letterSpacing:1,marginBottom:4,display:"flex",alignItems:"center",gap:6}}><Icon name="etiqueta" size={15}/>PROMOCIONES</div>
        <div style={{fontSize:12,color:"var(--text3)",marginBottom:12}}>Aparecen destacados arriba del menú del cliente.</div>
        {(cfg.promociones||[]).map((p,i)=>{
          const allItems = menu.flatMap(c=>c.items);
          const itemEncontrado = allItems.find(it=>it.id===p.itemId);
          // Get obligatorio radio group for variant selection
          const grupoOblig = itemEncontrado?.opciones?.find(g=>g.tipo==="radio"&&g.obligatorio);
          const varianteSelec = grupoOblig?.choices?.find(ch=>ch.id===p.varianteId);
          return(
            <div key={i} style={{background:"var(--bg2)",borderRadius:10,padding:"10px 12px",marginBottom:8,border:"1px solid var(--border)"}}>
              {/* Buscador por nombre */}
              <div style={{marginBottom:8}}>
                <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>PRODUCTO</div>
                <div style={{position:"relative"}}>
                  <input
                    value={p._busqueda!==undefined?p._busqueda:(itemEncontrado?itemEncontrado.nombre:"")}
                    onChange={e=>setCfg(c=>({...c,promociones:c.promociones.map((x,j)=>j===i?{...x,_busqueda:e.target.value,itemId:"",varianteId:""}:x)}))}
                    placeholder="Escribí el nombre del producto..."
                    style={{width:"100%",padding:"9px 11px",background:"var(--surface)",border:`1px solid ${itemEncontrado?"#16A34A":"var(--border)"}`,borderRadius:8,fontSize:13,color:"var(--text)"}}/>
                  {itemEncontrado&&<span style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",color:"#16A34A",fontSize:14}}>✓</span>}
                  {p._busqueda&&!itemEncontrado&&(()=>{
                    const resultados = allItems.filter(it=>it.nombre.toLowerCase().includes(p._busqueda.toLowerCase())).slice(0,5);
                    if(!resultados.length) return <div style={{fontSize:12,color:"var(--text4)",padding:"6px 0"}}>Sin resultados</div>;
                    return(
                      <div style={{position:"absolute",top:"100%",left:0,right:0,background:"var(--surface)",border:"1px solid var(--border)",borderRadius:8,zIndex:10,boxShadow:"0 4px 12px rgba(0,0,0,.1)",marginTop:2}}>
                        {resultados.map(it=>(
                          <div key={it.id} onClick={()=>setCfg(c=>({...c,promociones:c.promociones.map((x,j)=>j===i?{...x,itemId:it.id,varianteId:"",_busqueda:undefined}:x)}))}
                            style={{padding:"8px 12px",cursor:"pointer",borderBottom:"1px solid var(--border)",fontSize:13,color:"var(--text)"}}>
                            {it.nombre} <span style={{fontSize:11,color:"var(--text4)"}}>· {fmt(it.precio)}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              </div>
              {/* Selector de variante — solo si el producto tiene grupo obligatorio */}
              {grupoOblig&&(
                <div style={{marginBottom:8}}>
                  <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>VARIANTE ({grupoOblig.nombre})</div>
                  <div style={{display:"flex",flexWrap:"wrap",gap:5}}>
                    {grupoOblig.choices.filter(ch=>ch.disponible!==false).map(ch=>(
                      <button key={ch.id} className="btn" onClick={()=>setCfg(c=>({...c,promociones:c.promociones.map((x,j)=>j===i?{...x,varianteId:ch.id}:x)}))}
                        style={{padding:"5px 10px",borderRadius:7,fontSize:11,fontWeight:600,
                          background:p.varianteId===ch.id?"var(--red-light)":"var(--surface)",
                          border:`1px solid ${p.varianteId===ch.id?"var(--red)":"var(--border)"}`,
                          color:p.varianteId===ch.id?"var(--red)":"var(--text3)"}}>
                        {ch.nombre} · {fmt(ch.precio)}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div style={{display:"flex",gap:8,alignItems:"flex-end"}}>
                <div style={{flex:1}}>
                  <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>PRECIO PROMO ($)</div>
                  <input type="number" value={p.precioPromo||""} onChange={e=>setCfg(c=>({...c,promociones:c.promociones.map((x,j)=>j===i?{...x,precioPromo:Number(e.target.value)||null}:x)}))}
                    placeholder={varianteSelec?fmt(varianteSelec.precio):"Vacío = precio normal"}
                    style={{width:"100%",padding:"7px 9px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:7,fontSize:13,fontWeight:700,color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif"}}/>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:10,color:"var(--text3)",marginBottom:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>ETIQUETA</div>
                  <input value={p.etiqueta||""} onChange={e=>setCfg(c=>({...c,promociones:c.promociones.map((x,j)=>j===i?{...x,etiqueta:e.target.value}:x)}))}
                    placeholder="Ej: 2x1, -20%, Nuevo"
                    style={{width:"100%",padding:"7px 9px",background:"var(--surface)",border:"1px solid var(--border)",borderRadius:7,fontSize:12,color:"var(--text)"}}/>
                </div>
                <button className="btn" onClick={()=>setCfg(c=>({...c,promociones:c.promociones.filter((_,j)=>j!==i)}))}
                  style={{width:32,height:32,borderRadius:7,background:"#FFF1F2",border:"1px solid #FECDD3",color:"#CC1F1F",fontSize:14,display:"flex",alignItems:"center",justifyContent:"center",flexShrink:0,marginBottom:1}}>✕</button>
              </div>
            </div>
          );
        })}
        <button className="btn" onClick={()=>setCfg(c=>({...c,promociones:[...(c.promociones||[]),{itemId:"",varianteId:"",precioPromo:null,etiqueta:""}]}))}
          style={{width:"100%",padding:"9px 0",borderRadius:10,background:"var(--red-light)",border:"1px dashed var(--red-border)",color:"var(--red)",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif"}}>
          + AGREGAR PROMOCIÓN
        </button>
      </div>

      <button className="btn" onClick={save}
        style={{width:"100%",padding:"15px 0",borderRadius:14,background:saved?"#16A34A":"var(--red)",color:"#fff",fontSize:17,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5,boxShadow:saved?"0 6px 20px rgba(22,163,74,.3)":"0 6px 20px var(--red-glow)"}}>
        {saved?"✓ GUARDADO":"GUARDAR CONFIGURACIÓN"}
      </button>
    </div>
  );
}

/* ══ NUEVO PEDIDO DESDE ADMIN ═════════════════════════════════ */
function NuevoPedidoAdmin({ menu, mesaId, onClose, onOrderPlaced, appConfig=CONFIG }) {
  const menuVis = menu.map(c=>({...c,items:c.items.filter(i=>i.disponible!==false)})).filter(c=>c.items.length>0);
  const [cart,     setCart]     = useState([]);
  const [form,     setForm]     = useState({nombre:"",telefono:"",tipo:mesaId?"mesa":"retiro",calle:"",numero:"",entreCalle:"",piso:"",barrio:"",pago:"efectivo",notas:"",dni:"",envio:0,zona_envio:"",horaEntrega:""});
  // Día del pedido: hoy, o uno más adelante si lo encargan con anticipación
  const hoyNeg = fechaNegocio();
  const [fechaPedido, setFechaPedido] = useState(hoyNeg);
  const paraOtroDia = !mesaId && fechaPedido > hoyNeg;
  const [loading,  setLoading]  = useState(false);
  const [dniFound, setDniFound] = useState(false);
  const [search,   setSearch]   = useState("");
  const [lastOrders, setLastOrders] = useState([]);

  const [modalAdminItem, setModalAdminItem] = useState(null);
  const [modalKiloItem, setModalKiloItem] = useState(null);
  const [kiloWeight, setKiloWeight] = useState("");
  const [descTipo, setDescTipo] = useState("monto"); // 'monto' | 'porcentaje'
  const [descValor, setDescValor] = useState("");
  const add = (item, selecciones=null, precioUnitario=null) => {
    const key = getCartKey(item, selecciones);
    const precio = precioUnitario ?? item.precio;
    setCart(p => { const ex=p.find(c=>c.cartKey===key); return ex?p.map(c=>c.cartKey===key?{...c,qty:c.qty+1}:c):[...p,{item,qty:1,selecciones,precioUnitario:precio,cartKey:key,catId:item.catId||""}]; });
  };
  const addKilo = (item, kg) => {
    const kgNum = parseFloat(kg);
    if (!kgNum || kgNum<=0) return;
    const precioUnitario = Math.round(kgNum * item.precio);
    const itemConPeso = {...item, nombre:`${item.nombre} (${kgNum} kg)`};
    const cartKey = item.id + "-kilo-" + Date.now();
    setCart(p => [...p, {item:itemConPeso, qty:1, selecciones:null, precioUnitario, cartKey, catId:item.catId||"", kiloQty:kgNum}]);
    setModalKiloItem(null); setKiloWeight("");
  };
  const setQty = (key,q) => setCart(p => q<=0?p.filter(c=>c.cartKey!==key):p.map(c=>c.cartKey===key?{...c,qty:q}:c));
  const getQty = (item) => { if(!item.opciones?.length&&!item.porKilo) return cart.find(c=>c.item.id===item.id&&!c.selecciones?.length)?.qty||0; return 0; };
  const handleAddAdminItem = (item) => { if(item.porKilo) { setModalKiloItem(item); setKiloWeight(""); } else if(item.opciones?.length) { setModalAdminItem(item); } else { add(item); } };
  const subtotalCart = cart.reduce((s,c)=>s+(c.precioUnitario??c.item.precio)*c.qty,0);
  const descValorNum = Number(descValor)||0;
  const descuentoMonto = Math.min(
    subtotalCart,
    Math.max(0, Math.round(descTipo==="porcentaje" ? subtotalCart*descValorNum/100 : descValorNum))
  );
  const total  = subtotalCart - descuentoMonto;
  const fmt    = (n) => `$${Number(n).toLocaleString("es-AR")}`;

  const menuFiltered = search.trim()
    ? menuVis.map(c=>({...c,items:c.items.filter(i=>i.nombre.toLowerCase().includes(search.toLowerCase()))})).filter(c=>c.items.length>0)
    : menuVis;

  const lookupDni = async (val, isPhone=false) => {
    setForm(p=>({...p,[isPhone?"telefono":"dni"]:val}));
    if (val.length < 6) { setDniFound(false); setLastOrders([]); return; }
    const {data} = await supabase.from("customers").select("*").or(`dni.eq.${val},telefono.eq.${val}`).limit(1);
    if (data && data.length > 0) {
      const c = data[0];
      setDniFound(true);
      const {calle:pc2, nro:pn2, entreCalle:pec2, barrio:pb2} = parseDireccion(c.direccion);
      const barrioLower2 = (pb2||"").toLowerCase();
      const zonaAdmin = pc2 ? ZONAS_ENVIO.find(z => barrioLower2.includes(z.nombre.toLowerCase()) || z.nombre.toLowerCase().includes(barrioLower2.split(" ")[0])) : null;
      setForm(p=>({...p,
        nombre:     p.nombre     || c.nombre   || "",
        telefono:   p.telefono   || c.telefono || "",
        calle:      p.calle      || pc2  || "",
        numero:     p.numero     || pn2  || "",
        entreCalle: p.entreCalle || pec2 || "",
        barrio:     p.barrio     || pb2  || "",
        tipo:       pc2 ? "delivery" : p.tipo,
        envio:      p.envio || (zonaAdmin?.precio||0),
        zona_envio: p.zona_envio || (zonaAdmin?`Grupo ${zonaAdmin.grupo}`:""),
      }));
      // Load last 5 orders for this customer
      const {data:ords} = await supabase.from("orders").select("*")
        .or(`nombre.ilike.${c.nombre},telefono.eq.${c.telefono||"__none__"}`)
        .eq("status","entregado")
        .order("created_at",{ascending:false})
        .limit(5);
      setLastOrders(ords||[]);
    } else { setDniFound(false); setLastOrders([]); }
  };

  const placeOrder = async () => {
    if (!cart.length) return;
    if (!mesaId && !form.nombre.trim()) return;
    setLoading(true);
    const genId = () => Date.now().toString(36) + Math.random().toString(36).slice(2,7);
    const {entreCalle:ec2, horaEntrega:he2, ...formRest2} = form;
    const orderNombre = form.nombre.trim() || (mesaId ? 'Mesa '+(mesaId.replace('mv','V').replace('m','')) : '');
    let mesaSession2 = 1;
    if (mesaId) {
      const {data:md2} = await supabase.from("mesas").select("session_num").eq("id",mesaId).maybeSingle();
      mesaSession2 = md2?.session_num || 1;
    }
    const envioAdmin = form.tipo==="delivery" ? (form.envio||0) : 0;
    const descLabel = descuentoMonto>0
      ? `Desc: -${fmt(descuentoMonto)}${descTipo==="porcentaje"?` (${descValorNum}%)`:""}`
      : "";
    // Pedido para otro día: queda con la fecha (y la hora de entrega, o la de apertura) de ese día
    let createdAt = Date.now(), paraLabel = "";
    if (paraOtroDia) {
      const [y, mo, d] = fechaPedido.split("-").map(Number);
      const [hh, mm] = he2 ? he2.split(":").map(Number) : [appConfig.abreH, appConfig.abreM];
      createdAt = new Date(y, mo-1, d, hh, mm, 0).getTime();
      paraLabel = `PARA EL ${fechaCorta(fechaPedido).toUpperCase()}`;
    }
    const notasAdmin = [paraLabel, he2?`Entrega ${he2}`:"", descLabel, form.notas].filter(Boolean).join(" | ");
    const order = { id:genId(), ...formRest2, nombre:orderNombre, entrecalle:ec2||"", notas:notasAdmin, items:cart, subtotal:subtotalCart, total:total+envioAdmin, envio:envioAdmin, source:"admin", status:"nuevo", descuento: descuentoMonto>0?descuentoMonto:null, created_at:createdAt, mesa_id: mesaId||"", mesa_session: mesaSession2 };
    const { error: insErr } = await supabase.from("orders").insert(order);
    if (insErr) {
      setLoading(false);
      alert("No se pudo guardar el pedido: " + insErr.message + "\n\nRevisá internet e intentá de nuevo.");
      return;
    }
    // Mark mesa as ocupada
    if (mesaId) await supabase.from("mesas").update({estado:"ocupada"}).eq("id", mesaId);
    // Guardar / actualizar customer para que el próximo lookup por teléfono traiga la dirección
    if ((order.dni || order.telefono) && !mesaId) {
      const key = `dni.eq.${order.dni||"NADA"},telefono.eq.${order.telefono||"NADA"}`;
      const {data:cu} = await supabase.from("customers").select("id,direccion").or(key).limit(1);
      const hasAddr = !!(order.calle||order.numero||order.barrio||order.entrecalle||"").toString().trim();
      const direccion = hasAddr ? `${order.calle||""}|${order.numero||""}|${order.barrio||""}|${order.entrecalle||""}|${order.piso||""}` : "";
      const storedHasAddr = !!(cu?.[0]?.direccion && cu[0].direccion.replace(/\|/g,"").trim());
      if (!cu || cu.length === 0) {
        supabase.from("customers").insert({nombre: order.nombre, dni: order.dni||"", telefono: order.telefono||"", direccion}).then(()=>{});
      } else if (hasAddr && !storedHasAddr) {
        supabase.from("customers").update({direccion, nombre: order.nombre}).eq("id", cu[0].id).then(()=>{});
      }
    }
    // El ticket del pedido programado sale en el momento (con la fecha del día que se entrega)
    if (paraOtroDia) printTicket(order);
    onOrderPlaced();
    onClose();
    setLoading(false);
  };

  const PAGOS=[{v:"efectivo",l:"Efectivo"},{v:"transferencia",l:"Transferencia"},{v:"tarjeta",l:"Tarjeta"}];

  return (
    <div className="fade-in" style={{padding:14,paddingBottom:40}}>
      {mesaId&&(
        <div style={{background:"#EFF6FF",border:"1px solid #BFDBFE",borderRadius:12,padding:"10px 14px",marginBottom:14,display:"flex",alignItems:"center",gap:10}}>
          <Icon name="mesa" size={20}/>
          <div className="sh" style={{fontSize:16,color:"#2563EB"}}>PEDIDO PARA MESA {mesaId.toUpperCase().replace("M","")}</div>
        </div>
      )}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
        <div className="sh" style={{fontSize:22,color:"var(--text)"}}>NUEVO PEDIDO</div>
        <button className="btn" onClick={onClose} style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"7px 16px",color:"var(--text3)",fontSize:13,fontWeight:600}}>← Volver</button>
      </div>

      {/* Buscador de productos */}
      <div style={{marginBottom:14,background:"var(--surface)",border:"1px solid var(--border)",borderRadius:14,padding:12}}>
        <div style={{display:"flex",alignItems:"center",gap:10,background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"8px 12px",marginBottom:10}}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text3)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar producto..." style={{flex:1,fontSize:13,background:"transparent",border:"none",outline:"none"}}/>
        </div>
        <div style={{maxHeight:280,overflowY:"auto"}}>
          {menuFiltered.map(cat=>(
            <div key={cat.id}>
              <div className="sh" style={{fontSize:12,color:"var(--text4)",padding:"6px 4px 4px",letterSpacing:1}}>{cat.nombre}</div>
              {cat.items.map(item=>{
                const itemConCat = {...item, catId:cat.id};
                const qty=getQty(itemConCat);
                return(
                  <div key={item.id} style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"8px 4px",borderBottom:"1px solid var(--border)"}}>
                    <div style={{flex:1}}>
                      <div style={{fontSize:13,fontWeight:600,color:"var(--text)"}}>{item.nombre}</div>
                      <div style={{fontSize:12,color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>{fmt(item.precio)}{item.porKilo?<span style={{fontSize:10,color:"var(--text4)",marginLeft:3}}>/kg</span>:null}</div>
                    </div>
                    {item.porKilo
                      ?<button className="btn" onClick={()=>handleAddAdminItem(itemConCat)} style={{padding:"0 10px",height:32,borderRadius:8,background:"#FEF3C7",border:"1px solid #FCD34D",color:"#D97706",fontSize:13,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,gap:4}}><Icon name="balanza" size={14}/>kg</button>
                      :qty===0
                        ?<button className="btn" onClick={()=>handleAddAdminItem(itemConCat)} style={{width:32,height:32,borderRadius:8,background:"var(--red-light)",border:"1px solid var(--red-border)",color:"var(--red)",fontSize:item.opciones?.length?14:20,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>{item.opciones?.length?"Ver":"+"}
                        </button>
                        :<div style={{display:"flex",alignItems:"center",gap:6}}>
                          <button className="btn" onClick={()=>setQty(item.id,qty-1)} style={{width:28,height:28,borderRadius:7,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
                          <span style={{fontSize:14,fontWeight:800,minWidth:18,textAlign:"center",color:"var(--red)"}}>{qty}</span>
                          <button className="btn" onClick={()=>handleAddAdminItem(itemConCat)} style={{width:28,height:28,borderRadius:7,background:"var(--red)",color:"#fff",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
                        </div>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      {/* Resumen carrito */}
      {cart.length>0&&(
        <div style={{background:"#F0FDF4",border:"1px solid #BBF7D0",borderRadius:14,padding:14,marginBottom:14}}>
          <div className="sh" style={{fontSize:13,color:"#16A34A",marginBottom:8}}>PRODUCTOS SELECCIONADOS</div>
          {cart.map(c=>(
            <div key={c.cartKey} style={{borderBottom:"1px solid #BBF7D0",padding:"5px 0"}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",fontSize:13,gap:8}}>
                <span style={{flex:1,color:"var(--text2)"}}>{c.item.nombre}</span>
                <div style={{display:"flex",alignItems:"center",gap:5,flexShrink:0}}>
                  {c.kiloQty!=null
                    ?<button className="btn" onClick={()=>setQty(c.cartKey,0)} style={{width:22,height:22,borderRadius:6,background:"#FEE2E2",border:"1px solid #FCA5A5",color:"#DC2626",fontSize:13,display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700}}>×</button>
                    :<><button className="btn" onClick={()=>setQty(c.cartKey,c.qty-1)} style={{width:22,height:22,borderRadius:6,background:"#DCFCE7",border:"1px solid #86EFAC",color:"#16A34A",fontSize:15,display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700}}>−</button>
                    <span style={{fontSize:13,fontWeight:800,minWidth:16,textAlign:"center",color:"var(--text)"}}>{c.qty}</span>
                    <button className="btn" onClick={()=>setQty(c.cartKey,c.qty+1)} style={{width:22,height:22,borderRadius:6,background:"#16A34A",color:"#fff",fontSize:15,display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700}}>+</button></>
                  }
                  <span style={{fontWeight:700,minWidth:52,textAlign:"right"}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
                </div>
              </div>
              {c.selecciones&&<div style={{fontSize:11,color:"#166534",paddingLeft:2}}>{seleccionesLabel(c.item,c.selecciones)}</div>}
            </div>
          ))}
          {/* Descuento */}
          <div style={{marginTop:10,padding:"10px 0 4px",borderTop:"1px dashed #BBF7D0"}}>
            <div style={{fontSize:10,color:"#15803D",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>DESCUENTO (opcional)</div>
            <div style={{display:"flex",gap:6,alignItems:"center"}}>
              <button className="btn" onClick={()=>setDescTipo("monto")}
                style={{padding:"8px 0",width:36,borderRadius:8,fontSize:13,fontWeight:800,background:descTipo==="monto"?"#16A34A":"#fff",color:descTipo==="monto"?"#fff":"#16A34A",border:"1px solid #86EFAC",fontFamily:"'Barlow Condensed',sans-serif"}}>$</button>
              <button className="btn" onClick={()=>setDescTipo("porcentaje")}
                style={{padding:"8px 0",width:36,borderRadius:8,fontSize:13,fontWeight:800,background:descTipo==="porcentaje"?"#16A34A":"#fff",color:descTipo==="porcentaje"?"#fff":"#16A34A",border:"1px solid #86EFAC",fontFamily:"'Barlow Condensed',sans-serif"}}>%</button>
              <input type="number" min="0" max={descTipo==="porcentaje"?"100":undefined} value={descValor}
                onChange={e=>setDescValor(e.target.value)}
                placeholder={descTipo==="porcentaje"?"Ej: 10":"Ej: 2000"}
                style={{flex:1,padding:"8px 12px",background:"#fff",border:"1px solid #86EFAC",borderRadius:8,fontSize:14,fontWeight:700,color:"#15803D",fontFamily:"'Barlow Condensed',sans-serif"}}/>
              {descuentoMonto>0&&(
                <button className="btn" onClick={()=>setDescValor("")}
                  style={{padding:"8px 10px",borderRadius:8,background:"#FEE2E2",border:"1px solid #FCA5A5",color:"#DC2626",fontSize:12,fontWeight:700}}>×</button>
              )}
            </div>
          </div>
          {descuentoMonto>0&&(
            <>
              <div style={{display:"flex",justifyContent:"space-between",padding:"6px 0 0",fontSize:13,color:"#15803D"}}>
                <span>Subtotal</span><span>{fmt(subtotalCart)}</span>
              </div>
              <div style={{display:"flex",justifyContent:"space-between",padding:"4px 0 0",fontSize:13,color:"#16A34A",fontWeight:700}}>
                <span>Descuento{descTipo==="porcentaje"?` (${descValorNum}%)`:""}</span>
                <span>− {fmt(descuentoMonto)}</span>
              </div>
            </>
          )}
          <div style={{display:"flex",justifyContent:"space-between",padding:"8px 0 0",fontWeight:800,fontSize:16,fontFamily:"'Barlow Condensed',sans-serif"}}>
            <span>TOTAL</span><span style={{color:"var(--red)"}}>{fmt(total)}</span>
          </div>
        </div>
      )}

      {/* Datos del cliente */}
      <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:14,padding:14,marginBottom:14}}>
        <div className="sh" style={{fontSize:13,color:"var(--red)",marginBottom:12,letterSpacing:1}}>DATOS DEL CLIENTE</div>
        {!mesaId&&<div style={{display:"flex",gap:8,marginBottom:10}}>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>DNI</div>
            <div style={{position:"relative"}}>
              <input value={form.dni} onChange={e=>lookupDni(e.target.value)} placeholder="DNI"
                style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:`1px solid ${dniFound?"#16A34A":"var(--border)"}`,borderRadius:10,fontSize:13}}/>
              {dniFound&&<span style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",color:"#16A34A",fontSize:14}}>✓</span>}
            </div>
          </div>
          <div style={{flex:1}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>TELÉFONO</div>
            <div style={{position:"relative"}}>
              <input value={form.telefono} onChange={e=>lookupDni(e.target.value,true)} placeholder="Teléfono"
                style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:`1px solid ${dniFound?"#16A34A":"var(--border)"}`,borderRadius:10,fontSize:13}}/>
              {dniFound&&<span style={{position:"absolute",right:10,top:"50%",transform:"translateY(-50%)",color:"#16A34A",fontSize:14}}>✓</span>}
            </div>
          </div>
        </div>}
        {/* Últimos pedidos del cliente */}
        {lastOrders.length>0&&(
          <div style={{marginBottom:12}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>REPETIR PEDIDO ANTERIOR</div>
            <div style={{display:"flex",flexDirection:"column",gap:6}}>
              {lastOrders.map(o=>(
                <button key={o.id} className="btn" onClick={()=>{
                  setCart(o.items||[]);
                }} style={{padding:"8px 12px",borderRadius:10,background:"var(--bg2)",border:"1px solid var(--border)",textAlign:"left",cursor:"pointer"}}>
                  <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                    <div>
                      <div style={{fontSize:12,fontWeight:600,color:"var(--text)"}}>
                        {o.items?.map(c=>`${c.qty}× ${c.item.nombre}`).join(", ").slice(0,50)}{o.items?.length>2?"...":""}
                      </div>
                      <div style={{fontSize:11,color:"var(--text4)",marginTop:2}}>
                        {new Date(Number(o.created_at)).toLocaleDateString("es-AR",{day:"2-digit",month:"2-digit"})} · {o.items?.reduce((s,c)=>s+c.qty,0)} items
                      </div>
                    </div>
                    <div style={{fontSize:13,fontWeight:700,color:"var(--red)",flexShrink:0,marginLeft:8}}>${Number(o.total).toLocaleString("es-AR")}</div>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
        <div style={{marginBottom:10}}>
          <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>{mesaId?"NOMBRE (opcional)":"NOMBRE *"}</div>
          <input value={form.nombre} onChange={e=>setForm(p=>({...p,nombre:e.target.value}))} placeholder="Nombre del cliente"
            style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13}}/>
        </div>
        {!mesaId&&<>
          <div style={{display:"flex",gap:8,marginBottom:10}}>
            {[{v:"retiro",l:"Retiro"},{v:"delivery",l:"Delivery"}].map(t=>(
              <button key={t.v} className="btn" onClick={()=>setForm(p=>({...p,tipo:t.v}))}
                style={{flex:1,padding:"10px 0",borderRadius:10,fontSize:13,fontWeight:700,background:form.tipo===t.v?"var(--red-light)":"var(--bg2)",border:`2px solid ${form.tipo===t.v?"var(--red)":"var(--border)"}`,color:form.tipo===t.v?"var(--red)":"var(--text3)",fontFamily:"'Barlow Condensed',sans-serif"}}>{t.l}</button>
            ))}
          </div>
          {form.tipo==="delivery"&&(
            <div>
              <div style={{display:"flex",gap:8,marginBottom:8}}>
                <div style={{flex:2}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Calle</div>
                  <input value={form.calle} onChange={e=>setForm(p=>({...p,calle:e.target.value}))} placeholder="Calle"
                    style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13}}/>
                </div>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Número</div>
                  <input value={form.numero} onChange={e=>setForm(p=>({...p,numero:e.target.value}))} placeholder="Nro"
                    style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13}}/>
                </div>
              </div>
              <div style={{marginBottom:8}}>
                <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Entre calles (opcional)</div>
                <input value={form.entreCalle} onChange={e=>setForm(p=>({...p,entreCalle:e.target.value}))} placeholder="Ej: 150 y 151"
                  style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13}}/>
              </div>
              <div style={{display:"flex",gap:8}}>
                <div style={{flex:1}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Piso / Depto</div>
                  <input value={form.piso} onChange={e=>setForm(p=>({...p,piso:e.target.value}))} placeholder="Ej: 3° B"
                    style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13}}/>
                </div>
                <div style={{flex:2}}>
                  <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>Barrio / Localidad</div>
                  <input value={form.barrio} onChange={e=>{
                    const b=e.target.value;
                    const bl=b.toLowerCase();
                    const z=ZONAS_ENVIO.find(z=>bl.includes(z.nombre.toLowerCase())||z.nombre.toLowerCase().includes(bl.split(" ")[0])||bl.length>0&&bl.split(" ")[0].length>3&&z.nombre.toLowerCase().startsWith(bl.split(" ")[0]));
                    setForm(p=>({...p,barrio:b,envio:z?z.precio:p.envio,zona_envio:z?`Grupo ${z.grupo}`:p.zona_envio}));
                  }} placeholder="Ej: Hudson, Berazategui..."
                    style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13}}/>
                </div>
              </div>
              {/* Zona de envío */}
              <div style={{marginTop:8}}>
                <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>ZONA DE ENVÍO</div>
                <div style={{display:"flex",gap:6}}>
                  {[{g:1,p:4000},{g:2,p:5000},{g:3,p:6000}].map(({g,p})=>(
                    <button key={g} className="btn" onClick={()=>setForm(f=>({...f,zona_envio:`Grupo ${g}`,envio:p}))}
                      style={{flex:1,padding:"8px 0",borderRadius:10,fontSize:12,fontWeight:700,
                        background:form.zona_envio===`Grupo ${g}`?"var(--red-light)":"var(--bg2)",
                        border:`2px solid ${form.zona_envio===`Grupo ${g}`?"var(--red)":"var(--border)"}`,
                        color:form.zona_envio===`Grupo ${g}`?"var(--red)":"var(--text3)",
                        fontFamily:"'Barlow Condensed',sans-serif"}}>
                      G{g} · ${p.toLocaleString("es-AR")}
                    </button>
                  ))}
                </div>
                {form.zona_envio&&<div style={{fontSize:11,color:"#16A34A",marginTop:5,fontWeight:600}}>✓ {form.zona_envio} · Envío: ${Number(form.envio).toLocaleString("es-AR")}</div>}
              </div>
            </div>
          )}
          <div style={{marginTop:10}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>MÉTODO DE PAGO</div>
            <div style={{display:"flex",gap:6}}>
              {PAGOS.map(p=>(
                <button key={p.v} className="btn" onClick={()=>setForm(f=>({...f,pago:p.v}))}
                  style={{flex:1,padding:"9px 0",borderRadius:10,fontSize:11,fontWeight:700,background:form.pago===p.v?"var(--red-light)":"var(--bg2)",border:`2px solid ${form.pago===p.v?"var(--red)":"var(--border)"}`,color:form.pago===p.v?"var(--red)":"var(--text3)",fontFamily:"'Barlow Condensed',sans-serif"}}>{p.l}</button>
              ))}
            </div>
          </div>
        </>}
        {!mesaId&&(
          <div style={{marginTop:10}}>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>DÍA DEL PEDIDO</div>
            <input type="date" value={fechaPedido} min={hoyNeg} onChange={e=>setFechaPedido(e.target.value && e.target.value>=hoyNeg ? e.target.value : hoyNeg)}
              style={{width:"100%",padding:"10px 12px",background:paraOtroDia?"#F5F3FF":"var(--bg2)",border:`1px solid ${paraOtroDia?"#7C3AED":"var(--border)"}`,borderRadius:10,fontSize:13,color:"var(--text)"}}/>
            {paraOtroDia&&<div style={{fontSize:12,color:"#6D28D9",marginTop:6,lineHeight:1.4}}>
              Pedido para el <b>{fechaCorta(fechaPedido)}</b>. El ticket se imprime ahora; el pedido no aparece en los de hoy: se ve en <b>Pedidos → Programados</b> y pasa a la lista (y a la caja) ese día.
            </div>}
          </div>
        )}
        <div style={{marginTop:10}}>
          <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>HORA DE ENTREGA / RETIRO</div>
          <select value={form.horaEntrega} onChange={e=>setForm(p=>({...p,horaEntrega:e.target.value}))}
            style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13,color:"var(--text)"}}>
            <option value="">Lo antes posible</option>
            {(()=>{const s=[];let h=appConfig.abreH,m=appConfig.abreM;while(h<appConfig.cierraH||(h===appConfig.cierraH&&m<=appConfig.cierraM)){s.push(`${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}`);m+=30;if(m>=60){h++;m-=60;}}return s;})().map(t=><option key={t} value={t}>{t}</option>)}
          </select>
        </div>
        <div style={{marginTop:10}}>
          <div style={{fontSize:11,color:"var(--text3)",marginBottom:5,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>NOTAS</div>
          <textarea value={form.notas} onChange={e=>setForm(p=>({...p,notas:e.target.value}))} placeholder="Aclaraciones..." rows={2}
            style={{width:"100%",padding:"10px 12px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:13,resize:"none",lineHeight:1.5}}/>
        </div>
      </div>

      <button className="btn" onClick={placeOrder} disabled={!cart.length||((!mesaId)&&!form.nombre.trim())||loading}
        style={{width:"100%",padding:"15px 0",borderRadius:14,fontSize:17,fontWeight:800,background:(cart.length&&(mesaId||form.nombre.trim()))?"#16A34A":"var(--border)",color:(cart.length&&(mesaId||form.nombre.trim()))?"#fff":"var(--text4)",boxShadow:(cart.length&&(mesaId||form.nombre.trim()))?"0 6px 20px rgba(22,163,74,.3)":"none",transition:"all .2s",fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5}}>
        {loading?"CREANDO PEDIDO...":`${paraOtroDia?"PROGRAMAR PEDIDO":"CONFIRMAR PEDIDO"} · ${fmt(total)}`}
      </button>
      {modalAdminItem&&<ItemModal item={modalAdminItem} onClose={()=>setModalAdminItem(null)} onConfirm={(sel,precio,qty=1)=>{for(let i=0;i<qty;i++)add(modalAdminItem,sel,precio);setModalAdminItem(null);}}/>}
      {modalKiloItem&&(
        <div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.55)",zIndex:1000,display:"flex",alignItems:"center",justifyContent:"center",padding:20}}>
          <div style={{background:"var(--surface)",borderRadius:18,padding:24,width:"100%",maxWidth:320,boxShadow:"0 20px 60px rgba(0,0,0,.3)"}}>
            <div className="sh" style={{fontSize:18,marginBottom:4}}>PESO DEL PRODUCTO</div>
            <div style={{fontSize:13,color:"var(--text3)",marginBottom:16}}>{modalKiloItem.nombre} — {fmt(modalKiloItem.precio)}/kg</div>
            <div style={{fontSize:11,color:"var(--text3)",marginBottom:6,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:1}}>PESO (kg)</div>
            <input
              type="number" min="0.001" step="0.001" placeholder="Ej: 1.250"
              value={kiloWeight} onChange={e=>setKiloWeight(e.target.value)}
              autoFocus
              style={{width:"100%",padding:"12px 14px",background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,fontSize:20,fontWeight:800,color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif",marginBottom:8,boxSizing:"border-box"}}
            />
            {kiloWeight&&parseFloat(kiloWeight)>0&&(
              <div style={{fontSize:13,color:"var(--text3)",marginBottom:16,textAlign:"center"}}>
                Total: <strong style={{color:"var(--red)"}}>{fmt(Math.round(parseFloat(kiloWeight)*modalKiloItem.precio))}</strong>
              </div>
            )}
            <div style={{display:"flex",gap:10}}>
              <button className="btn" onClick={()=>{setModalKiloItem(null);setKiloWeight("");}} style={{flex:1,padding:"11px 0",borderRadius:10,background:"var(--bg2)",border:"1px solid var(--border)",fontSize:14,fontWeight:600,color:"var(--text3)"}}>Cancelar</button>
              <button className="btn" onClick={()=>addKilo({...modalKiloItem},kiloWeight)}
                disabled={!kiloWeight||parseFloat(kiloWeight)<=0}
                style={{flex:2,padding:"11px 0",borderRadius:10,background:(!kiloWeight||parseFloat(kiloWeight)<=0)?"var(--border)":"var(--red)",color:(!kiloWeight||parseFloat(kiloWeight)<=0)?"var(--text4)":"#fff",fontSize:15,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5}}>
                AGREGAR AL PEDIDO
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/* ══ MODIFICAR PEDIDO DESDE ADMIN ═════════════════════════════ */
function ModificarPedidoAdmin({ order, menu, appConfig=CONFIG, onClose, onOrderSaved }) {
  const menuVis = menu.map(c=>({...c,items:c.items.filter(i=>i.disponible!==false)})).filter(c=>c.items.length>0);
  const [cart, setCart] = useState(() => (order?.items||[]).map(c=>({...c,cartKey:c.cartKey||genId()})));
  const [search, setSearch] = useState("");
  const [loading, setLoading] = useState(false);
  const [modalItem, setModalItem] = useState(null);
  const fmt = (n) => `$${Number(n).toLocaleString("es-AR")}`;

  const add = (item, selecciones=null, precioUnitario=null) => {
    const key = getCartKey(item, selecciones);
    const precio = precioUnitario ?? item.precio;
    setCart(p => { const ex=p.find(c=>c.cartKey===key); return ex?p.map(c=>c.cartKey===key?{...c,qty:c.qty+1}:c):[...p,{item,qty:1,selecciones,precioUnitario:precio,cartKey:key,catId:item.catId||""}]; });
  };
  const setQty = (key,q) => setCart(p => q<=0?p.filter(c=>c.cartKey!==key):p.map(c=>c.cartKey===key?{...c,qty:q}:c));
  const getQty = (item) => { if(!item.opciones?.length&&!item.porKilo) return cart.find(c=>c.item.id===item.id&&!c.selecciones?.length)?.qty||0; return 0; };
  const handleAddItem = (item) => { if(item.opciones?.length) { setModalItem(item); } else { add(item); } };

  const subtotal = cart.reduce((s,c)=>s+(c.precioUnitario??c.item.precio)*c.qty,0);
  const envio = Number(order?.envio)||0;
  // Mantener el recargo de tarjeta (pedidos web) o el descuento (pedidos del local) que ya tenía el pedido
  const subOriginal = Number(order?.subtotal ?? 0);
  const ajusteOriginal = order ? Number(order.total||0) - subOriginal - envio : 0;
  const total = order?.source==="customer" && order?.pago==="tarjeta"
    ? Math.round(subtotal*(1+appConfig.recargoMP)) + envio
    : Math.max(0, subtotal + (order?.subtotal!=null ? ajusteOriginal : 0)) + envio;

  const menuFiltered = search.trim()
    ? menuVis.map(c=>({...c,items:c.items.filter(i=>i.nombre.toLowerCase().includes(search.toLowerCase()))})).filter(c=>c.items.length>0)
    : menuVis;

  const saveChanges = async () => {
    if (!cart.length) return;
    setLoading(true);
    // Si era pago mixto y cambió el total, el desglose viejo ya no suma: se borra para que lo vuelvan a cargar
    const cambioTotal = total !== Number(order.total);
    const extra = order.pago==="mixto" && cambioTotal ? { pago_detalle:null, pago:"efectivo" } : {};
    const { error } = await supabase.from("orders").update({ items: cart, subtotal, total, ...extra }).eq("id", order.id);
    setLoading(false);
    if (error) { alert("No se pudo guardar el cambio: " + error.message); return; }
    if (extra.pago) alert("El total cambió y el pedido era pago mixto: volvé a cargar el desglose del pago.");
    onOrderSaved();
  };

  if (!order) return null;

  return (
    <div className="fade-in" style={{padding:14,paddingBottom:40,maxWidth:600,margin:"0 auto"}}>
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
        <div>
          <div className="sh" style={{fontSize:22,color:"var(--text)"}}>MODIFICAR PEDIDO</div>
          <div style={{fontSize:12,color:"var(--text3)"}}>#{order.id.slice(-5).toUpperCase()} — {order.nombre}</div>
        </div>
        <button className="btn" onClick={onClose} style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"7px 16px",color:"var(--text3)",fontSize:13,fontWeight:600}}>← Volver</button>
      </div>

      {/* Buscador de productos */}
      <div style={{marginBottom:14,background:"var(--surface)",border:"1px solid var(--border)",borderRadius:14,padding:12}}>
        <div style={{display:"flex",alignItems:"center",gap:10,background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"8px 12px",marginBottom:10}}>
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--text3)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>
          <input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Buscar producto para agregar..." style={{flex:1,fontSize:13,background:"transparent",border:"none",outline:"none"}}/>
        </div>
        <div style={{maxHeight:280,overflowY:"auto"}}>
          {menuFiltered.map(cat=>(
            <div key={cat.id}>
              <div className="sh" style={{fontSize:12,color:"var(--text4)",padding:"6px 4px 4px",letterSpacing:1}}>{cat.nombre}</div>
              {cat.items.map(item=>{
                const itemConCat = {...item, catId:cat.id};
                const qty=getQty(itemConCat);
                return(
                  <div key={item.id} style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"8px 4px",borderBottom:"1px solid var(--border)"}}>
                    <div style={{flex:1}}>
                      <div style={{fontSize:13,fontWeight:600,color:"var(--text)"}}>{item.nombre}</div>
                      <div style={{fontSize:12,color:"var(--red)",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>{fmt(item.precio)}</div>
                    </div>
                    {qty===0
                      ?<button className="btn" onClick={()=>handleAddItem(itemConCat)} style={{width:32,height:32,borderRadius:8,background:"var(--red-light)",border:"1px solid var(--red-border)",color:"var(--red)",fontSize:item.opciones?.length?14:20,display:"flex",alignItems:"center",justifyContent:"center",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>{item.opciones?.length?"Ver":"+"}</button>
                      :<div style={{display:"flex",alignItems:"center",gap:6}}>
                        <button className="btn" onClick={()=>setQty(item.id,qty-1)} style={{width:28,height:28,borderRadius:7,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text2)",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>−</button>
                        <span style={{fontSize:14,fontWeight:800,minWidth:18,textAlign:"center",color:"var(--red)"}}>{qty}</span>
                        <button className="btn" onClick={()=>handleAddItem(itemConCat)} style={{width:28,height:28,borderRadius:7,background:"var(--red)",color:"#fff",fontSize:16,display:"flex",alignItems:"center",justifyContent:"center"}}>+</button>
                      </div>}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      {/* Pedido completo */}
      {cart.length>0&&(
        <div style={{background:"#F0FDF4",border:"1px solid #BBF7D0",borderRadius:14,padding:14,marginBottom:14}}>
          <div className="sh" style={{fontSize:13,color:"#16A34A",marginBottom:8}}>PEDIDO COMPLETO</div>
          {cart.map(c=>(
            <div key={c.cartKey} style={{borderBottom:"1px solid #BBF7D0",padding:"5px 0"}}>
              <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",fontSize:13,gap:8}}>
                <span style={{flex:1,color:"var(--text2)"}}>{c.item.nombre}</span>
                <div style={{display:"flex",alignItems:"center",gap:5,flexShrink:0}}>
                  <button className="btn" onClick={()=>setQty(c.cartKey,c.qty-1)} style={{width:22,height:22,borderRadius:6,background:"#DCFCE7",border:"1px solid #86EFAC",color:"#16A34A",fontSize:15,display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700}}>−</button>
                  <span style={{fontSize:13,fontWeight:800,minWidth:16,textAlign:"center",color:"var(--text)"}}>{c.qty}</span>
                  <button className="btn" onClick={()=>setQty(c.cartKey,c.qty+1)} style={{width:22,height:22,borderRadius:6,background:"#16A34A",color:"#fff",fontSize:15,display:"flex",alignItems:"center",justifyContent:"center",fontWeight:700}}>+</button>
                  <span style={{fontWeight:700,minWidth:52,textAlign:"right"}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
                </div>
              </div>
              {c.selecciones&&<div style={{fontSize:11,color:"#166534",paddingLeft:2}}>{seleccionesLabel(c.item,c.selecciones)}</div>}
            </div>
          ))}
          {envio>0&&(
            <div style={{display:"flex",justifyContent:"space-between",padding:"6px 0 0",fontSize:13,color:"var(--text3)"}}>
              <span>Envío</span><span>{fmt(envio)}</span>
            </div>
          )}
          <div style={{display:"flex",justifyContent:"space-between",padding:"8px 0 0",fontWeight:800,fontSize:16,fontFamily:"'Barlow Condensed',sans-serif"}}>
            <span>TOTAL</span><span style={{color:"var(--red)"}}>{fmt(total)}</span>
          </div>
        </div>
      )}

      <button className="btn" onClick={saveChanges} disabled={loading||!cart.length}
        style={{width:"100%",padding:"14px 0",borderRadius:12,background:cart.length?"var(--red)":"var(--border)",color:cart.length?"#fff":"var(--text4)",fontSize:16,fontWeight:800,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5,opacity:loading?.7:1}}>
        {loading?"Guardando...":"GUARDAR CAMBIOS"}
      </button>

      {modalItem&&<ItemModal item={modalItem} onClose={()=>setModalItem(null)} onConfirm={(sel,precio,qty=1)=>{for(let i=0;i<qty;i++)add(modalItem,sel,precio);setModalItem(null);}}/>}
    </div>
  );
}

/* ══ HISTORIAL CAJA RESUMEN (SEMANA / MES) ════════════════════ */
function HistorialCajaResumen({ historial, vista, orders, mesas=[] }) {
  const fmt = (n) => `${Number(n||0).toLocaleString("es-AR")}`;
  // Se compara por texto "YYYY-MM-DD" (new Date("YYYY-MM-DD") es UTC y corría las fechas un día)
  const hoyStr = fechaNegocio();
  const hoyD = new Date(hoyStr+"T12:00:00");
  const lunesD = new Date(hoyD); lunesD.setDate(hoyD.getDate() - ((hoyD.getDay()+6)%7));
  const lunesStr = fechaLocal(lunesD);

  const filtrado = historial.filter(c => vista === "semana"
    ? c.fecha >= lunesStr && c.fecha <= hoyStr
    : c.fecha.slice(0,7) === hoyStr.slice(0,7));

  // Total del día: el guardado al cerrar; si no hay (caja abierta o cerrada sola sin datos), se calcula de los pedidos
  const getTotalCaja = (c) => {
    if (c.estado === "cerrada" && c.total_ventas != null) return Number(c.total_ventas);
    return resumenVentas(pedidosCobrados(orders, mesas, rangoNegocio(c.fecha))).total;
  };
  // Group by day for accurate stats
  const byDay = {};
  filtrado.forEach(c=>{
    if (!byDay[c.fecha]) byDay[c.fecha]={fecha:c.fecha,total:0,hasClosed:false,hasOpen:false};
    // Si hubo dos cajas el mismo día, cada una guardó el total del día entero: se toma uno solo (no se suman)
    byDay[c.fecha].total = Math.max(byDay[c.fecha].total, getTotalCaja(c));
    if (c.estado==="cerrada") byDay[c.fecha].hasClosed=true;
    else byDay[c.fecha].hasOpen=true;
  });
  const dayList = Object.values(byDay).sort((a,b)=>a.fecha.localeCompare(b.fecha));
  const totalVentas   = dayList.reduce((s,d)=>s+d.total,0);
  const diasAbiertos  = dayList.length;
  const promDiario    = diasAbiertos>0 ? totalVentas/diasAbiertos : 0;
  const maxDiaObj     = dayList.reduce((max,d)=>d.total>max.total?d:max, dayList[0]||{total:0});
  const maxDia        = maxDiaObj; // used for display
  // Days elapsed in period
  const diasDelPeriodo = vista === "semana" ? ((hoyD.getDay()+6)%7) + 1 : hoyD.getDate();

  // Bar chart data - already grouped in dayList
  const barDays = dayList;
  const maxVal = Math.max(...barDays.map(d=>d.total), 1);

  return (
    <div className="fade-in">
      {/* KPIs */}
      <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginBottom:14}}>
        {[
          {l:vista==="semana"?"TOTAL SEMANA":"TOTAL MES",    v:fmt(totalVentas),  bg:"#F0FDF4",bc:"#BBF7D0",c:"#16A34A"},
          {l:"PROMEDIO DIARIO",  v:fmt(promDiario),  bg:"#EFF6FF",bc:"#BFDBFE",c:"#2563EB"},
          {l:"DÍAS TRABAJADOS",  v:`${diasAbiertos}/${diasDelPeriodo}`, bg:"#FAF5FF",bc:"#E9D5FF",c:"#7C3AED"},
          {l:"MEJOR DÍA",        v:maxDia?.fecha?new Date(maxDia.fecha+"T12:00:00").toLocaleDateString("es-AR",{weekday:"short",day:"numeric",month:"short"}):"—", bg:"#FEF3C7",bc:"#FDE68A",c:"#D97706"},
        ].map(k=>(
          <div key={k.l} style={{background:k.bg,border:`1px solid ${k.bc}`,borderRadius:12,padding:"12px 14px"}}>
            <div style={{fontSize:9,fontWeight:700,color:k.c,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:1,marginBottom:4}}>{k.l}</div>
            <div className="sh" style={{fontSize:20,color:k.c}}>{k.v}</div>
          </div>
        ))}
      </div>

      {/* Gráfico de barras */}
      {filtrado.length > 0 && (
        <div style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:16,padding:16,marginBottom:14}}>
          <div style={{fontSize:11,fontWeight:700,color:"var(--red)",letterSpacing:2,marginBottom:14,fontFamily:"'Barlow Condensed',sans-serif"}}>
            VENTAS POR DÍA
          </div>
          <div style={{display:"flex",alignItems:"flex-end",gap:4,height:120,overflowX:"auto",paddingBottom:8}}>
            {barDays.map(d=>{
              const pct = (d.total/maxVal)*100;
              const fecha = new Date(d.fecha+"T12:00:00");
              const label = fecha.toLocaleDateString("es-AR",{weekday:"short",day:"numeric"});
              const isHoy = d.fecha === fechaNegocio();
              return(
                <div key={d.fecha} style={{display:"flex",flexDirection:"column",alignItems:"center",flex:1,minWidth:32}}>
                  <div style={{fontSize:9,color:"var(--text4)",marginBottom:3,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700}}>
                    {pct>5?`$${(d.total/1000).toFixed(0)}k`:""}
                  </div>
                  <div style={{width:"100%",background:isHoy?"var(--red)":"#CBD5E1",borderRadius:"4px 4px 0 0",height:`${Math.max(pct,2)}%`,minHeight:2,transition:"height .4s",position:"relative"}}>
                    {d.hasOpen&&<div style={{position:"absolute",top:-4,left:"50%",transform:"translateX(-50%)",width:6,height:6,borderRadius:"50%",background:"#D97706"}}/>}
                  </div>
                  <div style={{fontSize:8,color:isHoy?"var(--red)":"var(--text4)",marginTop:4,fontFamily:"'Barlow Condensed',sans-serif",fontWeight:isHoy?700:400,textAlign:"center",lineHeight:1.2}}>
                    {label}
                  </div>
                </div>
              );
            })}
          </div>
          <div style={{fontSize:10,color:"var(--text4)",marginTop:4,display:"flex",alignItems:"center",gap:8}}>
            <span style={{display:"inline-flex",alignItems:"center",gap:4}}><span style={{width:8,height:8,borderRadius:"50%",background:"#D97706",display:"inline-block"}}/> Caja aún abierta</span>
            <span style={{display:"inline-flex",alignItems:"center",gap:4}}><span style={{width:8,height:8,borderRadius:2,background:"var(--red)",display:"inline-block"}}/> Hoy</span>
          </div>
        </div>
      )}

      {filtrado.length === 0 && (
        <div style={{textAlign:"center",padding:"32px 0",color:"var(--text4)"}}>
          <div style={{marginBottom:8}}><Icon name="grafico" size={32} color="var(--text4)" stroke={1.5}/></div>
          <div className="sh" style={{fontSize:16,color:"var(--text3)"}}>Sin datos para este período</div>
        </div>
      )}
    </div>
  );
}

/* ══ HISTORIAL CAJA TABLA ═════════════════════════════════════ */
function HistorialCajaTabla({ historial, onReload, orders=[], mesas=[], onReabrir }) {
  const fmt = (n) => `$${Number(n||0).toLocaleString("es-AR")}`;
  const [expandedId,      setExpandedId]      = useState(null);
  const [expandedOrderId, setExpandedOrderId] = useState(null);
  // Pedidos de días viejos: se piden a Supabase recién al abrir ese día (el panel solo tiene los últimos 8 días)
  const [pedidosDia, setPedidosDia] = useState({});
  const cargarDia = async (c) => {
    if (pedidosDia[c.fecha]) return;
    const [ini, fin] = rangoNegocio(c.fecha);
    const { data, error } = await supabase.from("orders").select("*").gte("created_at", ini).lt("created_at", fin).limit(500);
    if (!error) setPedidosDia(p => ({...p, [c.fecha]: data||[]}));
  };

  useEffect(() => { onReload(); }, []);

  // Pedidos del día de negocio de la caja (06:00 a 06:00): la misma ventana que usa el cierre
  const getPedidosCaja = (c) => {
    const [inicio, fin] = rangoNegocio(c.fecha);
    return (pedidosDia[c.fecha] || orders)
      .filter(o => { const ts = Number(o.created_at); return ts >= inicio && ts < fin && o.status !== "eliminado"; })
      .sort((a,b) => Number(a.created_at) - Number(b.created_at));
  };

  const toggleDia = (c) => { if (expandedId !== c.id) cargarDia(c); setExpandedId(p => p === c.id ? null : c.id); };

  const ESTADOS = {
    pendiente_pago: {label:"Pend. pago", color:"#D97706", bg:"rgba(217,119,6,.1)", ring:"#D97706", next:"nuevo", nextLabel:"✓ Confirmar pago"},
    nuevo:     {label:"Nuevo",     color:"#CC1F1F"},
    preparando:{label:"Preparando",color:"#D97706"},
    listo:     {label:"Listo",     color:"#16A34A"},
    entregado: {label:"Entregado", color:"#9CA3AF"},
  };

  return (
    <div className="fade-in">
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
        <div className="sh" style={{fontSize:20,color:"var(--text)"}}>HISTORIAL DE CAJA</div>
        <button className="btn" onClick={onReload}
          style={{background:"var(--bg2)",border:"1px solid var(--border)",borderRadius:10,padding:"6px 12px",fontSize:12,color:"var(--text3)",fontWeight:600}}>↻ Actualizar</button>
      </div>

      {historial.length === 0 && (
        <div style={{textAlign:"center",padding:"32px 0",color:"var(--text4)"}}>
          <div style={{marginBottom:8}}><Icon name="archivo" size={32} color="var(--text4)" stroke={1.5}/></div>
          <div className="sh" style={{fontSize:16,color:"var(--text3)"}}>No hay registros de caja todavía</div>
        </div>
      )}

      {historial.map(c => {
        const isExp   = expandedId === c.id;
        const abierta = c.estado === "abierta";
        const fecha   = new Date(c.fecha+"T12:00:00").toLocaleDateString("es-AR",{weekday:"long",day:"numeric",month:"long"});
        const pedidos = getPedidosCaja(c);
        const ventasLive = resumenVentas(pedidosCobrados(pedidos, mesas, rangoNegocio(c.fecha)));
        // Al cerrar se guardan los números: se muestran esos (los mismos que se vieron al cerrar)
        const totalVentas = !abierta && c.total_ventas != null ? Number(c.total_ventas) : ventasLive.total;
        return (
          <div key={c.id} style={{background:"var(--surface)",border:`1px solid ${isExp?"var(--red-border)":"var(--border)"}`,borderRadius:14,marginBottom:8,overflow:"hidden",boxShadow:"0 1px 3px rgba(0,0,0,.04)"}}>
            {/* Header del día */}
            <div style={{display:"flex",alignItems:"center",gap:12,padding:"12px 14px",cursor:"pointer"}} onClick={()=>toggleDia(c)}>
              <div style={{width:9,height:9,borderRadius:"50%",background:abierta?"#D97706":"#16A34A",flexShrink:0,boxShadow:`0 0 5px ${abierta?"#D97706":"#16A34A"}`}}/>
              <div style={{flex:1,minWidth:0}}>
                <div style={{fontSize:13,fontWeight:600,color:"var(--text)",textTransform:"capitalize"}}>{fecha}</div>
                <div style={{fontSize:11,color:"var(--text3)",marginTop:2}}>
                  {c.hora_apertura&&`Apertura: ${c.hora_apertura}`}
                  {c.hora_cierre&&` · Cierre: ${c.hora_cierre}`}
                </div>
              </div>
              <div style={{textAlign:"right"}}>
                <div className="sh" style={{fontSize:17,color:abierta?"#D97706":"#16A34A"}}>
                  {fmt(totalVentas)}
                </div>
                <div style={{fontSize:10,color:"var(--text4)",marginTop:1,fontWeight:600}}>{abierta?"EN CURSO":"CERRADA"}</div>
              </div>
              <span style={{color:"var(--text4)",fontSize:12}}>{isExp?"▲":"▼"}</span>
            </div>

            {/* Detalle expandido */}
            {isExp&&(
              <div className="fade-in" style={{padding:"0 14px 14px",borderTop:"1px solid var(--border)"}}>
                {/* KPIs del día */}
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:8,marginTop:12,marginBottom:14}}>
                  {(()=>{
                    const guardado  = !abierta && c.esperado != null;
                    const ventasEf  = guardado && c.ventas_efectivo != null ? Number(c.ventas_efectivo) : ventasLive.efectivo;
                    const hEsperado = guardado ? Number(c.esperado) : efectivoEsperado(c, ventasEf);
                    const sinArqueo = !abierta && c.monto_cierre == null;
                    const hDif      = abierta || sinArqueo ? null : (c.diferencia != null ? Number(c.diferencia) : Number(c.monto_cierre) - hEsperado);
                    return [
                      {l:"Efectivo apertura", v:fmt(c.monto_apertura),                                          col:"#2563EB"},
                      {l:"Efectivo cierre",   v:abierta?"—":sinArqueo?"Sin contar":fmt(c.monto_cierre),          col:abierta||sinArqueo?"var(--text4)":"#16A34A"},
                      {l:"Total ventas",      v:fmt(totalVentas), col:"var(--red)"},
                      {l:"Ventas efectivo",   v:fmt(ventasEf),    col:"#16A34A"},
                      {l:"Esperado en caja",  v:fmt(hEsperado),   col:"var(--text2)"},
                      {l:"Diferencia caja",   v:abierta?"—":sinArqueo?"Sin arqueo":(hDif===0?"$0":(hDif>0?"+":"")+fmt(hDif)), col:hDif==null?"var(--text4)":hDif===0?"#16A34A":hDif>0?"#D97706":"#DC2626"},
                    ];
                  })().map(k=>(
                    <div key={k.l} style={{background:"var(--bg2)",borderRadius:10,padding:"10px 12px",border:"1px solid var(--border)"}}>
                      <div style={{fontSize:9,color:"var(--text4)",fontFamily:"'Barlow Condensed',sans-serif",fontWeight:700,letterSpacing:.5,marginBottom:3}}>{k.l.toUpperCase()}</div>
                      <div className="sh" style={{fontSize:17,color:k.col}}>{k.v}</div>
                    </div>
                  ))}
                </div>

                {/* Notas */}
                {c.notas_apertura&&<div style={{marginBottom:6,fontSize:12,color:"var(--text2)",background:"var(--bg2)",borderRadius:9,padding:"8px 12px",border:"1px solid var(--border)"}}><strong>Nota de apertura:</strong> <em>{c.notas_apertura}</em></div>}
                {c.notas_cierre&&<div style={{marginBottom:14,fontSize:12,color:"var(--text2)",background:"var(--bg2)",borderRadius:9,padding:"8px 12px",border:"1px solid var(--border)"}}><strong>Nota de cierre:</strong> <em>{c.notas_cierre}</em></div>}

                {/* Pedidos del día */}
                <div style={{fontSize:11,fontWeight:700,color:"var(--red)",letterSpacing:2,marginBottom:10,fontFamily:"'Barlow Condensed',sans-serif"}}>
                  PEDIDOS DE LA CAJA ({pedidos.length})
                </div>

                {pedidos.length===0&&(
                  <div style={{textAlign:"center",padding:"16px 0",color:"var(--text4)",fontSize:12}}>No hay pedidos registrados este día</div>
                )}

                {(()=>{
                  // Group by mesa_id + mesa_session
                  const sessionMap = {};
                  const individuales = [];
                  pedidos.forEach(o=>{
                    if (!o.mesa_id) { individuales.push(o); return; }
                    const key = o.mesa_id+"-"+(o.mesa_session||1);
                    if (!sessionMap[key]) sessionMap[key]={mesaId:o.mesa_id, sessionKey:key, session:o.mesa_session||1, orders:[]};
                    sessionMap[key].orders.push(o);
                  });
                  const mesaSessions = Object.values(sessionMap).sort((a,b)=>
                    Number(b.orders[0]?.created_at||0)-Number(a.orders[0]?.created_at||0)
                  );

                  const mesaNombre = (id) => "Mesa "+id.replace("mv","V").replace("m","");

                  const PedidoRow = ({o}) => {
                    const est = ESTADOS[o.status]||ESTADOS.entregado;
                    const isExpO = expandedOrderId === o.id;
                    return(
                      <div style={{borderBottom:"1px solid var(--border)"}}>
                        <div style={{display:"flex",alignItems:"center",gap:10,padding:"8px 0",cursor:"pointer"}} onClick={()=>setExpandedOrderId(isExpO?null:o.id)}>
                          <div style={{width:6,height:6,borderRadius:"50%",background:est.color,flexShrink:0}}/>
                          <div style={{flex:1,minWidth:0}}>
                            <div style={{display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
                              <span style={{fontSize:12,fontWeight:600,color:"var(--text)"}}>{o.nombre||"—"}</span>
                              <span style={{fontSize:10,color:"var(--text4)",fontFamily:"monospace"}}>#{o.id.slice(-5).toUpperCase()}</span>
                              <span style={{fontSize:10,fontWeight:700,color:est.color,background:est.color+"15",padding:"1px 6px",borderRadius:20}}>{est.label}</span>
                              {o.tipo==="delivery"&&<Tag icon="delivery">Delivery</Tag>}
                            </div>
                            <div style={{fontSize:11,color:"var(--text3)",marginTop:1}}>
                              {new Date(Number(o.created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false})}
                              {" · "}{o.items?.reduce((s,c)=>s+c.qty,0)||0} items
                              {o.pago&&<span style={{marginLeft:4}}>· <PagoTag pago={o.pago} size={11}/></span>}
                            </div>
                          </div>
                          <div style={{textAlign:"right",flexShrink:0,display:"flex",alignItems:"center",gap:6}}>
                            <button className="btn" onClick={e=>{e.stopPropagation();printTicket(o);}} style={{padding:"3px 7px",borderRadius:7,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text3)",fontSize:10,display:"flex"}} title="Imprimir"><Icon name="imprimir" size={13}/></button>
                            <div className="sh" style={{fontSize:13,color:o.status==="entregado"?"#16A34A":"var(--text3)"}}>{fmt(o.total)}</div>
                            <span style={{fontSize:10,color:"var(--text4)"}}>{isExpO?"▲":"▼"}</span>
                          </div>
                        </div>
                        {isExpO&&(
                          <div className="fade-in" style={{background:"var(--bg2)",borderRadius:9,padding:"9px 11px",marginBottom:7,border:"1px solid var(--border)"}}>
                            {o.items?.filter(c=>c.item).map(c=>(
                              <div key={c.item.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"3px 0",borderBottom:"1px solid var(--border)"}}>
                                <span style={{color:"var(--text2)"}}>{c.qty}× {c.item.nombre}</span>
                                <span style={{color:"var(--text3)",fontWeight:600}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
                              </div>
                            ))}
                            {o.notas&&<div style={{marginTop:5,fontSize:11,color:"var(--text3)",fontStyle:"italic"}}>Nota: {o.notas}</div>}
                          </div>
                        )}
                      </div>
                    );
                  };

                  return(<>
                    {/* Sesiones de mesa */}
                    {mesaSessions.map(session=>{
                      const {mesaId, sessionKey, orders:mOrders} = session;
                      const isExp = expandedOrderId === "s-"+sessionKey;
                      const total = mOrders.reduce((s,o)=>s+Number(o.total),0);
                      const allOk = mOrders.every(o=>o.status==="entregado");
                      const hora = new Date(Number(mOrders[0].created_at)).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false});
                      return(
                        <div key={sessionKey} style={{background:"var(--surface)",border:"1px solid var(--border)",borderRadius:12,marginBottom:8,overflow:"hidden",boxShadow:"0 1px 3px rgba(0,0,0,.04)"}}>
                          <div style={{display:"flex",alignItems:"center",gap:10,padding:"10px 12px",cursor:"pointer"}} onClick={()=>setExpandedOrderId(isExp?null:"s-"+sessionKey)}>
                            <div style={{width:9,height:9,borderRadius:"50%",background:allOk?"#16A34A":"#EA580C",flexShrink:0}}/>
                            <div style={{flex:1}}>
                              <div className="sh" style={{fontSize:14,color:"var(--text)"}}>{mesaNombre(mesaId)}</div>
                              <div style={{fontSize:11,color:"var(--text3)"}}>{hora} · {mOrders.length} pedido{mOrders.length!==1?"s":""} · {mOrders.reduce((s,o)=>s+(o.items?.reduce((a,c)=>a+c.qty,0)||0),0)} items</div>
                            </div>
                            <div style={{display:"flex",alignItems:"center",gap:8}}>
                              <button className="btn" onClick={e=>{e.stopPropagation();printTicket({...mOrders[0],nombre:mesaNombre(mesaId),items:mOrders.flatMap(o=>o.items||[]),total,notas:mOrders.map(o=>o.notas).filter(Boolean).join(" | ")});}} style={{padding:"3px 7px",borderRadius:7,background:"var(--bg2)",border:"1px solid var(--border)",color:"var(--text3)",fontSize:10,display:"flex"}} title="Imprimir"><Icon name="imprimir" size={13}/></button>
                              <div className="sh" style={{fontSize:14,color:allOk?"#16A34A":"var(--text)"}}>{fmt(total)}</div>
                              <span style={{fontSize:10,color:"var(--text4)"}}>{isExp?"▲":"▼"}</span>
                            </div>
                          </div>
                          {isExp&&(
                            <div style={{padding:"0 12px 10px",borderTop:"1px solid var(--border)"}}>
                              {mOrders.map(o=><PedidoRow key={o.id} o={o}/>)}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {/* Delivery / Retiro */}
                    {individuales.length>0&&mesaSessions.length>0&&(
                      <div style={{fontSize:10,fontWeight:700,color:"var(--text4)",letterSpacing:1,margin:"10px 0 6px",fontFamily:"'Barlow Condensed',sans-serif"}}>DELIVERY / RETIRO</div>
                    )}
                    {individuales.map(o=><PedidoRow key={o.id} o={o}/>)}

                    {/* Resumen */}
                    {pedidos.length>0&&(
                      <div style={{marginTop:10,padding:"10px 0 0",borderTop:"1px solid var(--border)",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                        <div style={{fontSize:11,color:"var(--text3)"}}>
                          {pedidos.filter(o=>o.status==="entregado").length} entregados · {individuales.filter(o=>o.tipo==="delivery").length} delivery · {mesaSessions.length} turno{mesaSessions.length!==1?"s":""} de mesa
                        </div>
                        <div className="sh" style={{fontSize:15,color:"var(--red)"}}>
                          {fmt(pedidos.filter(o=>o.status==="entregado").reduce((s,o)=>s+Number(o.total),0))}
                        </div>
                      </div>
                    )}
                  </>);
                })()}

                {/* Movimientos de caja */}
                {(c.movimientos||[]).length>0&&(
                  <div style={{marginTop:14}}>
                    <div style={{fontSize:11,fontWeight:700,color:"#D97706",letterSpacing:2,marginBottom:8,fontFamily:"'Barlow Condensed',sans-serif"}}>MOVIMIENTOS DE EFECTIVO</div>
                    {(c.movimientos||[]).map((m,i)=>(
                      <div key={i} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"7px 10px",borderRadius:9,background:"var(--bg2)",border:"1px solid var(--border)",marginBottom:4}}>
                        <div>
                          <span style={{fontSize:12,fontWeight:700,color:m.tipo==="salida"?"#DC2626":"#16A34A",fontFamily:"'Barlow Condensed',sans-serif"}}>{m.tipo==="salida"?"↑ RETIRO":"↓ ENTRADA"}</span>
                          <span style={{fontSize:11,color:"var(--text3)",marginLeft:8}}>{m.hora} · {m.descripcion}</span>
                        </div>
                        <span style={{fontSize:13,fontWeight:700,color:m.tipo==="salida"?"#DC2626":"#16A34A",fontFamily:"'Barlow Condensed',sans-serif"}}>
                          {m.tipo==="salida"?"-":"+"}{fmt(m.monto)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Reabrir caja (solo cerradas) */}
                {!abierta&&onReabrir&&(
                  <div style={{marginTop:14,paddingTop:12,borderTop:"1px solid var(--border)"}}>
                    <button className="btn" onClick={()=>onReabrir(c.id)}
                      style={{width:"100%",padding:"11px 0",background:"#FFF1F2",border:"1px solid #FECDD3",borderRadius:11,color:"#DC2626",fontSize:13,fontWeight:700,fontFamily:"'Barlow Condensed',sans-serif",letterSpacing:.5}}>
                      <span style={{display:"inline-flex",alignItems:"center",gap:6}}><Icon name="candado" size={14}/>REABRIR CAJA (REQUIERE PIN)</span>
                    </button>
                    <div style={{fontSize:10,color:"var(--text4)",marginTop:6,textAlign:"center",lineHeight:1.4}}>
                      Usar solo si faltó cargar un retiro o hay un error en el cierre.
                    </div>
                  </div>
                )}

              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/* ══ MESAS VIEW ═══════════════════════════════════════════════ */
// onCambio: avisa al panel que se cobró / unió / cambió una mesa, para que la caja se actualice al instante
// (sin depender de que llegue el aviso en tiempo real de Supabase)
// mesaInicial: mesa que queda abierta al volver de cargar un pedido. onEditar(pedido): abre "Modificar pedido".
// recargar: cambia cuando el panel modificó un pedido, para volver a leer las mesas.
function MesasView({ onNewOrder, onCambio, onEditar, mesaInicial=null, recargar=0 }) {
  const [mesas,       setMesas]       = useState([]);
  const [orders,      setOrders]      = useState([]);
  const [selectedMesa,setSelectedMesa]= useState(mesaInicial);
  const [avanzando,   setAvanzando]   = useState(null);
  const [cobroMixto,  setCobroMixto]  = useState(false);
  const [descAbierto, setDescAbierto] = useState(false);
  const [descTipo,    setDescTipo]    = useState("porcentaje");
  const [descValor,   setDescValor]   = useState("");
  const [unirMode,    setUnirMode]    = useState(false);
  const [unirTarget,  setUnirTarget]  = useState(null);
  const [loading,     setLoading]     = useState(true);

  const fmt = (n) => `$${Number(n||0).toLocaleString("es-AR")}`;

  const SECTORES = ["Salón","Vereda","Barra"];
  const ESTADOS_COLOR = {
    // Libre = blanca; ocupada = oscura; pidiendo la cuenta = ámbar. Se distinguen de un vistazo sin colores pastel.
    libre:   {bg:"#FFFFFF", border:"#E4E4E7", text:"#18181B", sub:"#A1A1AA", dot:"#FFFFFF"},
    ocupada: {bg:"#18181B", border:"#18181B", text:"#FFFFFF", sub:"#A1A1AA", dot:"#18181B"},
    cuenta:  {bg:"#B45309", border:"#B45309", text:"#FFFFFF", sub:"#FDE68A", dot:"#B45309"},
  };

  const load = useCallback(async () => {
    const [{ data: mesasData }, { data: ordersData }] = await Promise.all([
      supabase.from("mesas").select("*").order("id"),
      // Solo pedidos de mesa recientes (48h) — las sesiones de mesa nunca duran más; bajar historial completo quemaba egress
      supabase.from("orders").select("*").neq("mesa_id","").gte("created_at", Date.now() - 48*60*60*1000).order("created_at",{ascending:false}).limit(200),
    ]);
    const mesas_ = mesasData || [];
    const orders_ = ordersData || [];
    setMesas(mesas_);
    setOrders(orders_);
    setLoading(false);
    // Si la mesa tiene descuento y después se cargó otro pedido, el descuento se vuelve a aplicar a toda la cuenta
    for (const m of mesas_) {
      const ses = orders_.filter(o => o.mesa_id===m.id && (o.mesa_session||1)===(m.session_num||1) && o.status!=="eliminado");
      const reglas = [...new Set(ses.map(o => o.descuento_regla || ""))];
      if (reglas.length > 1) {
        const { cambios } = calcularDescuento(ses, parseRegla(reglas.find(Boolean)));
        const res = await Promise.all(cambios.map(({id, ...c}) => supabase.from("orders").update(c).eq("id", id)));
        if (!res.some(r => r.error)) setOrders(p => p.map(o => { const c = cambios.find(x => x.id === o.id); return c ? {...o, ...c} : o; }));
      }
    }
    // Una mesa libre con pedidos sin terminar de su cuenta actual (ej: pedido por QR) pasa a ocupada
    const activeOrders_ = orders_.filter(o=>{
      if (!ESTADOS_ACTIVOS.includes(o.status)) return false;
      const m = mesas_.find(x=>x.id===o.mesa_id);
      return m && (o.mesa_session||1) === (m.session_num||1);
    });
    const mesasConPedidos = [...new Set(activeOrders_.map(o=>o.mesa_id).filter(Boolean))];
    for (const mId of mesasConPedidos) {
      const mesa = mesas_.find(m=>m.id===mId);
      if (mesa?.estado==="libre") {
        await supabase.from("mesas").update({estado:"ocupada"}).eq("id",mId);
        setMesas(p=>p.map(m=>m.id===mId?{...m,estado:"ocupada"}:m));
      }
    }
  }, []);

  useEffect(() => {
    load();
    // 60s como fallback — realtime avisa al instante; polling cada 5s quemaba el egress de Supabase
    const iv = setInterval(() => { if (document.visibilityState === "visible") load(); }, 60000);
    const ch = supabase.channel("mesas-rt")
      .on("postgres_changes",{event:"*",schema:"public",table:"mesas"},()=>load())
      .on("postgres_changes",{event:"*",schema:"public",table:"orders"},()=>load())
      .subscribe();
    return () => { clearInterval(iv); supabase.removeChannel(ch); };
  }, [load]);
  useEffect(() => { if (recargar) load(); }, [recargar, load]);

  const getMesaOrders = (mesaId) => {
    const mesa = mesas.find(m=>m.id===mesaId);
    if (mesa?.estado==="libre") return [];
    const currentSession = mesa?.session_num || 1;
    return orders.filter(o => o.mesa_id === mesaId && (o.mesa_session||1) === currentSession);
  };
  // Pedidos de la sesión actual que todavía no se llevaron a la mesa (incluye los del QR que esperan confirmar la transferencia)
  const getMesaActiveOrders = (mesaId) => getMesaOrders(mesaId).filter(o => ESTADOS_ACTIVOS.includes(o.status));
  // Total de la cuenta = todos los pedidos de la sesión actual (también los ya llevados a la mesa)
  const getMesaTotal  = (mesaId) => getMesaOrders(mesaId).filter(o=>o.status!=="eliminado").reduce((s,o)=>s+Number(o.total),0);
  const getMesaSubtotal = (mesaId) => getMesaOrders(mesaId).filter(o=>o.status!=="eliminado").reduce((s,o)=>s+totalSinDescuento(o),0);

  // Pedidos de la sesión actual de una mesa, directo de Supabase (sin el límite de 48h de la pantalla)
  const pedidosSesionDB = async (mesaId) => {
    const {data:mesaActual, error:e1} = await supabase.from("mesas").select("session_num").eq("id",mesaId).maybeSingle();
    if (e1) throw e1;
    const ses = mesaActual?.session_num || 1;
    let q = supabase.from("orders").select("*").eq("mesa_id", mesaId).neq("status","eliminado");
    q = ses === 1 ? q.or("mesa_session.eq.1,mesa_session.is.null") : q.eq("mesa_session", ses);
    const {data, error} = await q.order("created_at");
    if (error) throw error;
    return { ses, ords: data||[] };
  };

  const setEstado = async (mesaId, estado) => {
    if (estado === "libre" && getMesaOrders(mesaId).length > 0) {
      alert("Esta mesa tiene pedidos. Para liberarla cobrá la cuenta con los botones Efectivo, Transferencia o Tarjeta, así la plata entra a la caja.");
      return;
    }
    await supabase.from("mesas").update({estado}).eq("id", mesaId);
    setMesas(p => p.map(m => m.id===mesaId ? {...m,estado} : m));
    onCambio?.();
  };

  // detalle (opcional): [{metodo, monto}] cuando la mesa paga con varios medios
  const liberarMesa = async (mesaId, pago="efectivo", detalle=null) => {
    if (!window.confirm("¿Cerrar la cuenta y liberar la mesa?")) return;
    const mesaNombre = mesas.find(m=>m.id===mesaId)?.nombre||mesaId;
    try {
      const { ses, ords: mesaOrds } = await pedidosSesionDB(mesaId);
      const totalMesa = mesaOrds.reduce((s,o)=>s+Number(o.total),0);
      // Toda la sesión queda entregada y con el medio de pago con que se cobró (también lo ya llevado a la mesa)
      if (detalle) {
        // varios medios: la suma tiene que dar justo lo que debe la mesa (si cambió algo mientras tanto, se avisa)
        const suma = detalle.reduce((s,d)=>s+Number(d.monto),0);
        if (suma !== totalMesa) { alert(`La cuenta de la mesa cambió: ahora es ${fmt(totalMesa)} y los montos suman ${fmt(suma)}. Revisá y cobrá de nuevo.`); load(); return; }
        const res = await Promise.all(repartirPago(mesaOrds, detalle).map(({id, ...c}) =>
          supabase.from("orders").update({status:"entregado", ...c}).eq("id", id)));
        const err = res.find(r=>r.error)?.error; if (err) throw err;
      } else if (mesaOrds.length > 0) {
        const {error} = await supabase.from("orders").update({status:"entregado", pago, pago_detalle:null}).in("id", mesaOrds.map(o=>o.id));
        if (error) throw error;
      }
      const {error: e2} = await supabase.from("mesas").update({estado:"libre", pedidos_ids:[], session_num: ses + 1}).eq("id", mesaId);
      if (e2) throw e2;
      setSelectedMesa(null);
      load();
      onCambio?.();
      // Print ticket after closing
      if (mesaOrds.length > 0) {
        printTicket({
          ...mesaOrds[0],
          pago,
          nombre: mesaNombre,
          items: mesaOrds.flatMap(o=>o.items||[]),
          subtotal: mesaOrds.reduce((s,o)=>s+totalSinDescuento(o),0),
          envio: 0,
          total: totalMesa,
          notas: mesaOrds.map(o=>o.notas).filter(Boolean).join(" | "),
        });
      }
    } catch (e) {
      alert("No se pudo cerrar la cuenta: " + (e?.message || "error de conexión") + "\n\nRevisá internet e intentá de nuevo.");
      load();
    }
  };

  const unirMesas = async (mesa1Id, mesa2Id) => {
    try {
      // Los pedidos de la mesa 2 pasan a la sesión ACTUAL de la mesa 1 (si no, nunca entraban a la caja)
      const {data:m1, error:e1} = await supabase.from("mesas").select("session_num").eq("id",mesa1Id).maybeSingle();
      if (e1) throw e1;
      const { ses: ses2, ords } = await pedidosSesionDB(mesa2Id);
      if (ords.length > 0) {
        const {error} = await supabase.from("orders").update({mesa_id: mesa1Id, mesa_session: m1?.session_num || 1}).in("id", ords.map(o=>o.id));
        if (error) throw error;
      }
      await supabase.from("mesas").update({estado:"libre", pedidos_ids:[], session_num: ses2 + 1}).eq("id", mesa2Id);
      await supabase.from("mesas").update({estado:"ocupada"}).eq("id", mesa1Id);
    } catch (e) {
      alert("No se pudieron unir las mesas: " + (e?.message || "error de conexión"));
    }
    setUnirMode(false); setUnirTarget(null);
    load();
    onCambio?.();
    setSelectedMesa(mesa1Id);
  };

  const mesaSeleccionada = mesas.find(m => m.id === selectedMesa);
  const mesaOrders = selectedMesa ? getMesaOrders(selectedMesa) : [];
  const pedidos = mesaOrders;
  const pedidosActivos = selectedMesa ? getMesaActiveOrders(selectedMesa) : [];

  // Texto del botón para pasar cada pedido al paso siguiente, dentro de la mesa
  const SIGUIENTE_EN_MESA = {
    pendiente_pago: "Confirmar pago",
    nuevo:          "Mandar a cocina",
    preparando:     "Marcar listo",
    listo:          "Llevado a la mesa",
  };

  // Aplica (o quita, con valor 0) un descuento a toda la cuenta actual de la mesa
  const aplicarDescuentoMesa = async (mesaId, regla) => {
    try {
      const { ords } = await pedidosSesionDB(mesaId);
      if (!ords.length) return;
      const { cambios } = calcularDescuento(ords, regla);
      const res = await Promise.all(cambios.map(({id, ...c}) => supabase.from("orders").update(c).eq("id", id)));
      const err = res.find(r=>r.error)?.error; if (err) throw err;
      setDescAbierto(false);
      load(); onCambio?.();
    } catch (e) { alert("No se pudo aplicar el descuento: " + (e?.message || "error de conexión")); }
  };

  const avanzarPedido = async (o) => {
    const next = ESTADOS[o.status]?.next;
    if (!next) return;
    setAvanzando(o.id);
    setOrders(p => p.map(x => x.id===o.id ? {...x, status:next} : x));
    const { error } = await supabase.from("orders").update({status:next}).eq("id", o.id);
    setAvanzando(null);
    if (error) { alert("No se pudo actualizar el pedido: " + error.message); load(); return; }
    if (next === "preparando") printKitchenTickets(o); // comanda para cocina
    load(); onCambio?.();
  };

  const eliminarPedido = async (o) => {
    if (!window.confirm(`¿Eliminar el pedido #${o.id.slice(-5).toUpperCase()} (${fmt(o.total)}) de esta mesa?\nNo se puede deshacer.`)) return;
    setOrders(p => p.filter(x => x.id !== o.id));
    const { error } = await supabase.from("orders").delete().eq("id", o.id);
    if (error) alert("No se pudo eliminar el pedido: " + error.message);
    load(); onCambio?.();
  };

  if (loading) return <div style={{padding:40,textAlign:"center",color:"var(--text4)"}}>Cargando mesas...</div>;

  return (
    <div className="fade-in" style={{padding:14,paddingBottom:40}}>
      {/* Header */}
      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:16}}>
        <div style={{fontSize:20,fontWeight:700,color:"var(--text)"}}>Mesas</div>
        <div style={{display:"flex",gap:8}}>
          <button className="btn" onClick={()=>{setUnirMode(!unirMode);setUnirTarget(null);}}
            style={{padding:"8px 14px",borderRadius:10,background:unirMode?"#18181B":"var(--surface)",border:`1px solid ${unirMode?"#18181B":"var(--border2)"}`,color:unirMode?"#fff":"var(--text2)",fontSize:13,fontWeight:600}}>
            {unirMode?"Cancelar":"Unir mesas"}
          </button>
          <button className="btn" onClick={load} title="Actualizar"
            style={{padding:"8px 10px",borderRadius:10,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",display:"flex"}}><Icon name="refrescar" size={16}/></button>
        </div>
      </div>

      {unirMode && (
        <div style={{background:"var(--surface)",border:"1px solid var(--border2)",borderRadius:10,padding:"10px 14px",marginBottom:14,fontSize:13,color:"var(--text2)"}}>
          {!unirTarget
            ? "Tocá la mesa ORIGEN (la que va a absorber los pedidos)"
            : `Mesa ${mesas.find(m=>m.id===unirTarget)?.nombre} seleccionada. Ahora tocá la mesa que querés UNIR a ella.`}
        </div>
      )}

      {/* Leyenda */}
      <div style={{display:"flex",gap:12,marginBottom:16,flexWrap:"wrap"}}>
        {[{e:"libre",l:"Libre"},{e:"ocupada",l:"Ocupada"},{e:"cuenta",l:"Pidiendo cuenta"}].map(x=>(
          <div key={x.e} style={{display:"flex",alignItems:"center",gap:6,fontSize:12,color:"var(--text3)"}}>
            <div style={{width:12,height:12,borderRadius:4,background:ESTADOS_COLOR[x.e].bg,border:`1px solid ${ESTADOS_COLOR[x.e].border}`}}/>
            {x.l}
          </div>
        ))}
      </div>

      {/* Mesas por sector */}
      {SECTORES.map(sector => {
        const mesasSector = mesas.filter(m => m.sector === sector);
        if (!mesasSector.length) return null;
        return (
          <div key={sector} style={{marginBottom:20}}>
            <div style={{fontSize:11,fontWeight:700,color:"var(--text4)",letterSpacing:2,fontFamily:"'Barlow Condensed',sans-serif",marginBottom:10}}>{sector.toUpperCase()}</div>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(84px,1fr))",gap:8}}>
              {mesasSector.map(mesa => {
                const ec = ESTADOS_COLOR[mesa.estado] || ESTADOS_COLOR.libre;
                const total = getMesaTotal(mesa.id);
                const nOrders = getMesaActiveOrders(mesa.id).length;
                const isSelected = selectedMesa === mesa.id;
                const isUnirTarget = unirTarget === mesa.id;

                const handleClick = () => {
                  if (unirMode) {
                    if (!unirTarget) { setUnirTarget(mesa.id); return; }
                    if (mesa.id !== unirTarget) unirMesas(unirTarget, mesa.id);
                    return;
                  }
                  setCobroMixto(false); setDescAbierto(false);
                  setSelectedMesa(isSelected ? null : mesa.id);
                };

                return (
                  <div key={mesa.id} onClick={handleClick}
                    style={{
                      minHeight:76, borderRadius:10, padding:"12px 8px",
                      background:ec.bg,
                      border:`1px solid ${ec.border}`,
                      outline:isUnirTarget?"2px solid #B45309":isSelected?"2px solid var(--red)":"none", outlineOffset:2,
                      cursor:"pointer", transition:"all .15s", textAlign:"center",
                      display:"flex",flexDirection:"column",justifyContent:"center",
                    }}>
                    <div style={{fontSize:15,fontWeight:700,color:ec.text}}>{mesa.nombre.replace(/^Mesas*/i,"")}</div>
                    {mesa.estado === "libre"
                      ? <div style={{fontSize:11,color:ec.sub,marginTop:2}}>Libre</div>
                      : <>
                          <div style={{fontSize:11,color:ec.sub,marginTop:2}}>{mesa.estado==="cuenta"?"Pide la cuenta":`${nOrders} pedido${nOrders!==1?"s":""}`}</div>
                          {total>0&&<div style={{fontSize:13,fontWeight:700,color:ec.text,marginTop:2}}>{fmt(total)}</div>}
                        </>
                    }
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}

      {/* Panel de mesa seleccionada */}
      {mesaSeleccionada && (
        <div className="slide-up" style={{background:"var(--surface)",border:"1px solid var(--border2)",borderRadius:12,padding:16,marginTop:12,boxShadow:"0 6px 20px rgba(0,0,0,.06)"}}>
          <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:14}}>
            <div className="sh" style={{fontSize:20,color:"var(--text)"}}>{mesaSeleccionada.nombre}</div>
            <div style={{display:"flex",gap:8}}>
              {/* Cambiar estado */}
              {["libre","ocupada","cuenta"].map(e=>(
                <button key={e} className="btn" onClick={()=>setEstado(mesaSeleccionada.id,e)}
                  style={{padding:"6px 12px",borderRadius:9,fontSize:11,fontWeight:700,
                    background:mesaSeleccionada.estado===e?ESTADOS_COLOR[e].bg:"var(--bg2)",
                    border:`1px solid ${mesaSeleccionada.estado===e?ESTADOS_COLOR[e].border:"var(--border)"}`,
                    color:mesaSeleccionada.estado===e?ESTADOS_COLOR[e].text:"var(--text4)",
                    fontFamily:"'Barlow Condensed',sans-serif",textTransform:"capitalize"}}>
                  {e==="libre"?"Libre":e==="ocupada"?"Ocupada":"Cuenta"}
                </button>
              ))}
            </div>
          </div>

          {/* Pedidos de la mesa */}
          {pedidos.length === 0
            ? <div style={{textAlign:"center",padding:"20px 0",color:"var(--text4)",fontSize:13}}>Sin pedidos hoy en esta mesa</div>
            : <>
                {pedidosActivos.map(o => {
                  const est = ESTADOS[o.status]||ESTADOS.nuevo;
                  const sig = SIGUIENTE_EN_MESA[o.status];
                  return(
                    <div key={o.id} style={{background:"var(--surface)",borderRadius:10,padding:"12px 14px",marginBottom:8,border:"1px solid var(--border)"}}>
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:8}}>
                        <div style={{display:"flex",alignItems:"center",gap:8}}>
                          <span style={{fontSize:14,fontWeight:700,color:"var(--text)"}}>#{o.id.slice(-5).toUpperCase()}</span>
                          <span style={{fontSize:11,fontWeight:700,color:est.color,background:est.bg,padding:"2px 8px",borderRadius:6}}>{est.label}</span>
                          <span style={{fontSize:11,color:"var(--text4)"}}>{timeAgo(o.created_at)}</span>
                        </div>
                        <span style={{fontSize:15,fontWeight:700,color:"var(--text)"}}>{fmt(o.total)}</span>
                      </div>
                      {o.items?.filter(c=>c.item).map((c,i)=>(
                        <div key={c.cartKey||c.item.id+"-"+i} style={{padding:"3px 0",borderBottom:"1px solid var(--border)"}}>
                          <div style={{display:"flex",justifyContent:"space-between",fontSize:13}}>
                            <span style={{color:"var(--text2)"}}>{c.qty}× {c.item.nombre}</span>
                            <span style={{color:"var(--text3)"}}>{fmt((c.precioUnitario??c.item.precio)*c.qty)}</span>
                          </div>
                          {c.selecciones&&<div style={{fontSize:11,color:"var(--text4)",paddingLeft:14}}>{seleccionesLabel(c.item,c.selecciones)}</div>}
                        </div>
                      ))}
                      {o.notas&&<div style={{fontSize:12,color:"var(--text3)",marginTop:6,display:"flex",gap:6}}><Icon name="nota" size={13} style={{marginTop:2}}/>{o.notas}</div>}
                      {/* Acciones del pedido, sin salir de la mesa */}
                      <div style={{display:"flex",gap:6,marginTop:10,flexWrap:"wrap"}}>
                        {sig&&(
                          <button className="btn" onClick={()=>avanzarPedido(o)} disabled={avanzando===o.id}
                            style={{flex:"1 1 100%",padding:"10px 0",borderRadius:8,background:est.ring,color:"#fff",fontSize:14,fontWeight:700,display:"flex",alignItems:"center",justifyContent:"center",gap:6,opacity:avanzando===o.id?.6:1}}>
                            {sig}<Icon name="flecha" size={15}/>
                          </button>
                        )}
                        {o.status!=="pendiente_pago"&&onEditar&&(
                          <button className="btn" onClick={()=>onEditar(o)}
                            style={{flex:1,padding:"8px 0",borderRadius:8,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:5}}>
                            <Icon name="editar" size={13}/>Modificar
                          </button>
                        )}
                        <button className="btn" onClick={()=>eliminarPedido(o)}
                          style={{flex:1,padding:"8px 0",borderRadius:8,background:"var(--surface)",border:"1px solid #FECACA",color:"#DC2626",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:5}}>
                          <Icon name="borrar" size={13}/>Eliminar
                        </button>
                      </div>
                    </div>
                  );
                })}
                {pedidos.filter(o=>o.status==="entregado").length > 0 && (
                  <div style={{marginTop:4,marginBottom:8}}>
                    <div style={{fontSize:10,color:"var(--text4)",fontWeight:700,letterSpacing:1,fontFamily:"'Barlow Condensed',sans-serif",marginBottom:6}}>YA ENTREGADOS</div>
                    {pedidos.filter(o=>o.status==="entregado").map(o=>(
                      <div key={o.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"5px 8px",background:"var(--bg2)",borderRadius:8,marginBottom:4,border:"1px solid var(--border)",opacity:.7}}>
                        <span style={{color:"var(--text3)"}}>#{o.id.slice(-5).toUpperCase()} · {o.items?.reduce((s,c)=>s+c.qty,0)||0} items</span>
                        <span style={{color:"#16A34A",fontWeight:600}}>{fmt(o.total)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {/* Total y acciones (en el celular los botones van en grilla para que entren todos) */}
                <div style={{padding:"12px 0 0",borderTop:"1px solid var(--border)",marginTop:4}}>
                  {(()=>{
                    const base = getMesaSubtotal(mesaSeleccionada.id), total = getMesaTotal(mesaSeleccionada.id);
                    const regla = mesaOrders.map(o=>o.descuento_regla).find(Boolean);
                    return (<>
                      {base>total&&(<>
                        <div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:"var(--text3)",marginBottom:4}}><span>Subtotal</span><span>{fmt(base)}</span></div>
                        <div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:"#B45309",fontWeight:600,marginBottom:6}}><span>Descuento{regla&&regla.endsWith("%")?" ("+regla+")":""}</span><span>− {fmt(base-total)}</span></div>
                      </>)}
                      <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
                        <span style={{fontSize:14,color:"var(--text3)",fontWeight:600}}>Total de la mesa</span>
                        <span style={{fontSize:22,fontWeight:700,color:"var(--text)"}}>{fmt(total)}</span>
                      </div>
                    </>);
                  })()}
                  <div style={{display:"flex",gap:6,marginBottom:10}}>
                    <button className="btn" onClick={()=>printTicket({
                      ...mesaOrders[0],
                      nombre: mesaSeleccionada.nombre,
                      items: mesaOrders.flatMap(o=>o.items||[]),
                      subtotal: getMesaSubtotal(mesaSeleccionada.id),
                      envio: 0,
                      total: getMesaTotal(mesaSeleccionada.id),
                      notas: mesaOrders.map(o=>o.notas).filter(Boolean).join(" | "),
                    })}
                      style={{flex:1,padding:"10px 0",borderRadius:10,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontSize:14,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                      <Icon name="imprimir" size={15}/>Imprimir pre-cuenta
                    </button>
                    <button className="btn" onClick={()=>{ const r=parseRegla(mesaOrders.map(o=>o.descuento_regla).find(Boolean)); setDescTipo(r?.tipo||"porcentaje"); setDescValor(r?String(r.valor):""); setDescAbierto(v=>!v); }}
                      style={{flex:1,padding:"10px 0",borderRadius:10,background:descAbierto?"var(--surface2)":"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)",fontSize:14,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                      <Icon name="etiqueta" size={15}/>Descuento
                    </button>
                  </div>
                  {descAbierto&&(()=>{
                    const prev = calcularDescuento(mesaOrders, { tipo: descTipo, valor: Number(descValor)||0 });
                    return (
                      <div style={{background:"var(--bg2)",border:"1px solid var(--border2)",borderRadius:10,padding:12,marginBottom:10}}>
                        <DescuentoInput tipo={descTipo} setTipo={setDescTipo} valor={descValor} setValor={setDescValor}/>
                        <div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:"var(--text3)",marginBottom:4}}><span>Cuenta sin descuento</span><span>{fmt(prev.baseTotal)}</span></div>
                        {prev.monto>0&&<div style={{display:"flex",justifyContent:"space-between",fontSize:13,color:"#B45309",marginBottom:4}}><span>Descuento</span><span>− {fmt(prev.monto)}</span></div>}
                        <div style={{display:"flex",justifyContent:"space-between",fontSize:16,fontWeight:700,marginBottom:10}}><span>Total con descuento</span><span>{fmt(prev.baseTotal-prev.monto)}</span></div>
                        <div style={{display:"flex",gap:6}}>
                          <button className="btn" onClick={()=>setDescAbierto(false)}
                            style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:13,fontWeight:600,background:"var(--surface)",border:"1px solid var(--border2)",color:"var(--text2)"}}>Cancelar</button>
                          <button className="btn" onClick={()=>aplicarDescuentoMesa(mesaSeleccionada.id, { tipo: descTipo, valor: Number(descValor)||0 })}
                            style={{flex:1,padding:"9px 0",borderRadius:8,fontSize:13,fontWeight:600,background:"#18181B",border:"none",color:"#fff"}}>{prev.monto>0?"Aplicar descuento":"Sin descuento"}</button>
                        </div>
                      </div>
                    );
                  })()}
                  <div style={{fontSize:11,color:"var(--text3)",fontWeight:700,letterSpacing:.5,marginBottom:6}}>COBRAR Y LIBERAR LA MESA</div>
                  <div style={{display:"grid",gridTemplateColumns:"repeat(3,1fr)",gap:6}}>
                    {["efectivo","transferencia","tarjeta"].map(v=>(
                      <button key={v} className="btn" onClick={()=>liberarMesa(mesaSeleccionada.id,v)}
                        style={{padding:"12px 4px",borderRadius:10,background:"#18181B",color:"#fff",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                        <Icon name={PAGO_INFO[v].icon} size={15}/>{v==="transferencia"?"Transf.":PAGO_INFO[v].label}
                      </button>
                    ))}
                  </div>
                  <div style={{marginTop:6}}>
                    {!cobroMixto
                      ? <button className="btn" onClick={()=>setCobroMixto(true)}
                          style={{width:"100%",padding:"10px 0",borderRadius:10,background:"var(--surface)",border:"1px dashed var(--border2)",color:"var(--text2)",fontSize:13,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
                          <Icon name="mixto" size={15}/>Paga con varios medios
                        </button>
                      : <PagoMixtoForm total={getMesaTotal(mesaSeleccionada.id)} textoConfirmar="Cobrar"
                          onCancel={()=>setCobroMixto(false)}
                          onConfirm={(det)=>{ setCobroMixto(false); liberarMesa(mesaSeleccionada.id, det.length===1?det[0].metodo:"mixto", det.length===1?null:det); }}/>}
                  </div>
                </div>
              </>
          }

          {/* Nuevo pedido para esta mesa */}
          <button className="btn" onClick={()=>onNewOrder(mesaSeleccionada.id)}
            style={{width:"100%",marginTop:12,padding:"12px 0",borderRadius:10,background:"var(--surface)",border:"1px dashed var(--border2)",color:"var(--text2)",fontSize:14,fontWeight:600,display:"flex",alignItems:"center",justifyContent:"center",gap:6}}>
            <Icon name="nuevo" size={15}/>Agregar pedido a {mesaSeleccionada.nombre}
          </button>
        </div>
      )}
    </div>
  );
}
