"use strict";
// VINILO (web): escanea el QR de una carta y hace sonar el tema por Spotify, sin mostrar título, artista ni año
// hasta que se toque «Mostrar info». Modo digital: sin cartas, la web elige el tema (igual que ColaDigital.kt en Android).
// Requiere Spotify Premium y la app de Spotify en el celular: la web le manda las órdenes por la Web API (login PKCE).

const $ = (id) => document.getElementById(id);
const QR_RE = /(?:open\.spotify\.com\/(?:intl-[a-zA-Z-]+\/)?track\/|spotify:track:)([A-Za-z0-9]{22})/;
const VERSION = "web-2026-12-05";
const CLAVE_MAZO = "VINILO no espia los anios";   // la misma que en scripts/generar_web.py

// ---------- Almacenamiento del navegador (en modo privado puede fallar: entonces nada queda guardado) ----------
const almacen = {
  leer(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  poner(k, v) { try { localStorage.setItem(k, String(v)); } catch (e) { /* sin almacenamiento */ } },
  quitar(k) { try { localStorage.removeItem(k); } catch (e) { /* sin almacenamiento */ } },
  json(k, porDefecto) { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? porDefecto : v; } catch (e) { return porDefecto; } },
};

let DATOS = { cartas: {}, redir: {} };
let actual = null;            // track_id cargado en el vinilo
let pausado = true;
let esperandoPlay = false;    // modo digital: el primer tema queda cargado hasta que toquen play
let modoDigital = false;
let cola = null;
let ultimoLeido = "";
let ultimoCambio = 0;
let ultimoAvisoQr = 0;
let escaneando = false;
let detector = null;

// ---------- Surcos del disco ----------
(function surcos() {
  const g = $("surcos"); let k = 0;
  for (let r = 40; r < 91; r += 1.7, k++) {
    const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    c.setAttribute("r", r);
    c.setAttribute("stroke", k % 7 === 0 ? "#050505" : "#1b1b1b");
    c.setAttribute("stroke-width", k % 7 === 0 ? 0.6 : 0.25);
    g.appendChild(c);
  }
})();

// ---------- Mazo (mazo.dat va ofuscado para que los años no se lean a simple vista) ----------
async function cargarDatos() {
  try {
    const b64 = (await (await fetch("mazo.dat")).text()).trim();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const clave = new TextEncoder().encode(CLAVE_MAZO);
    for (let i = 0; i < bytes.length; i++) bytes[i] ^= clave[i % clave.length];
    DATOS = JSON.parse(new TextDecoder().decode(bytes));
  } catch (e) { /* sin datos: igual suena, pero sin info ni modo digital */ }
}
const datosListos = cargarDatos();

// ---------- Spotify: listas de acceso (apps de Spotify de Jona, Urba…), como Cuentas.kt ----------
// Cada app de Spotify tiene su lista de usuarios aprobados. Al vincular se prueban en orden (primero la que funcionó
// la última vez en este navegador) hasta que Spotify acepta la cuenta, y se recuerda cuál fue.
const CUENTAS = (window.VINILO_CUENTAS || []).filter((c) => /^[0-9a-f]{32}$/i.test(c.clientId || ""));
const SCOPES = "user-modify-playback-state user-read-playback-state user-read-private";
const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, "");
let ultimaOrden = 0;

function ordenCuentas() {
  const ok = almacen.leer("sp_ok");
  return CUENTAS.slice().sort((a, b) => (a.clientId === ok ? 0 : 1) - (b.clientId === ok ? 0 : 1));
}
function cuentaActual() {
  const cid = almacen.leer("sp_cid");
  return CUENTAS.find((c) => c.clientId === cid) || ordenCuentas()[0] || null;
}

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** Los tokens llevan el Client ID con el que se pidieron (cid). Sin cid son de la versión vieja: hay que volver a vincular. */
function leerTokens() { const t = almacen.json("sp_tokens", null); return t && t.cid ? t : null; }
function guardarTokens(t) { if (t) almacen.poner("sp_tokens", JSON.stringify(t)); else almacen.quitar("sp_tokens"); }

async function iniciarSesionSpotify(cuenta) {
  const verificador = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const desafio = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verificador)));
  almacen.poner("sp_verificador", verificador);
  almacen.poner("sp_cid", cuenta.clientId);
  const p = new URLSearchParams({ client_id: cuenta.clientId, response_type: "code", redirect_uri: REDIRECT, scope: SCOPES, code_challenge_method: "S256", code_challenge: desafio });
  location.href = "https://accounts.spotify.com/authorize?" + p;
}

/** Pide un token. Devuelve null si Spotify lo rechaza; si no hay conexión, tira el error. */
async function pedirToken(cid, cuerpo) {
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: cid, ...cuerpo }),
  });
  if (!r.ok) return null;
  const j = await r.json();
  const prev = leerTokens() || {};
  const t = { cid, access: j.access_token, refresh: j.refresh_token || (prev.cid === cid ? prev.refresh : undefined), exp: Date.now() + (j.expires_in - 60) * 1000 };
  guardarTokens(t);
  return t;
}

/** Si volvemos de Spotify con ?code=..., lo cambia por el token. */
async function terminarLogin() {
  const q = new URLSearchParams(location.search);
  if (!q.get("code") && !q.get("error")) return "";
  history.replaceState({}, "", REDIRECT);
  if (q.get("error")) {
    almacen.quitar("sp_probados");
    return q.get("error") === "access_denied" ? "Cancelaste el inicio de sesión con Spotify" : "Spotify no autorizó la app: " + q.get("error");
  }
  const cuenta = cuentaActual();
  if (!cuenta) return "Falta configurar la app de Spotify";
  try {
    const t = await pedirToken(cuenta.clientId, { grant_type: "authorization_code", code: q.get("code"), redirect_uri: REDIRECT, code_verifier: almacen.leer("sp_verificador") || "" });
    return t ? "" : "No se pudo completar el inicio de sesión con Spotify";
  } catch (e) { return "Sin conexión: no se pudo completar el inicio de sesión"; }
}

let refrescando = null;   // un solo refresco a la vez (Spotify puede cambiar el refresh token en cada uno)
async function tokenValido() {
  const t = leerTokens();
  if (!t) return null;
  if (Date.now() < t.exp) return t.access;
  if (!t.refresh) return null;
  if (!refrescando) refrescando = pedirToken(t.cid, { grant_type: "refresh_token", refresh_token: t.refresh }).finally(() => { refrescando = null; });
  const n = await refrescando;
  return n ? n.access : null;
}

/** Llama a la Web API. status 0 = sin conexión; 401 = sin sesión válida. */
async function api(metodo, ruta, cuerpo) {
  try {
    const tk = await tokenValido();
    if (!tk) return { status: 401 };
    const r = await fetch("https://api.spotify.com/v1" + ruta, {
      method: metodo, headers: { Authorization: "Bearer " + tk, ...(cuerpo ? { "Content-Type": "application/json" } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    });
    let json = null;
    if (r.status === 200) { try { json = await r.json(); } catch (e) { /* sin cuerpo */ } }
    return { status: r.status, json };
  } catch (e) { return { status: 0 }; }
}

// ---------- Dónde suena (Spotify Connect) ----------
// Una cuenta puede tener muchos lugares donde sonar (el celu, parlantes de la casa, la tele…). Sin decirle dónde,
// Spotify usa el último activo, que puede ser cualquiera. Por eso se elige un lugar (por defecto el único celular)
// y todas las órdenes van ahí, con device_id. Si ese lugar no está disponible no se manda a otro: se avisa.
const TIPOS = { Smartphone: "Celular", Speaker: "Parlante", Computer: "Compu", TV: "Tele", Tablet: "Tablet", AVR: "Equipo de audio",
  CastAudio: "Parlante", CastVideo: "Tele", AudioDongle: "Parlante", Automobile: "Auto", GameConsole: "Consola", STB: "Tele" };

/** El lugar elegido: {id, nombre}, o null. */
function lugarGuardado() { return almacen.json("sp_lugar", null); }
function guardarLugar(d) {
  if (d) almacen.poner("sp_lugar", JSON.stringify({ id: d.id, nombre: d.name })); else almacen.quitar("sp_lugar");
  mostrarDondeSuena();
}
const conLugar = (ruta) => { const g = lugarGuardado(); return g ? ruta + (ruta.includes("?") ? "&" : "?") + "device_id=" + encodeURIComponent(g.id) : ruta; };

function mostrarDondeSuena() {
  const g = lugarGuardado();
  $("nombreDonde").textContent = g ? "Suena en: " + g.nombre : "Todavía no elegiste dónde suena";
  $("btnDonde").textContent = g ? "Cambiar" : "Elegir";
}

async function listarLugares() {
  const d = await api("GET", "/me/player/devices");
  return { status: d.status, lista: ((d.json && d.json.devices) || []).filter((x) => x.id && !x.is_restricted) };
}

/** Decide dónde sonar. Devuelve {lugar} o {error}; si hay que preguntar, abre el selector y devuelve {esperar: true}. */
async function decidirLugar() {
  const { status, lista } = await listarLugares();
  if (status === 0) return { error: "Sin conexión: no pude hablar con Spotify" };
  const g = lugarGuardado();
  if (g) {
    const sigue = lista.find((x) => x.id === g.id);
    if (sigue) return { lugar: sigue };
    return { error: `Spotify no encuentra «${g.nombre}». Si es este celu, abrí la app de Spotify, poné un tema un segundo y volvé a tocar play. Para otro lugar, tocá «Cambiar».` };
  }
  const celus = lista.filter((x) => x.type === "Smartphone");
  if (celus.length === 1) { guardarLugar(celus[0]); return { lugar: celus[0] }; }
  if (!lista.length) return { error: "Abrí la app de Spotify en este celu, poné cualquier tema un segundo y volvé a tocar play" };
  abrirSelectorLugar();   // varios celulares o solo parlantes: que elijan
  return { esperar: true };
}

async function reproducir(id) {
  ultimaOrden = Date.now();
  marcarPausa(false);
  const cuerpo = { uris: ["spotify:track:" + id] };
  const g = lugarGuardado();
  let r = g ? await api("PUT", conLugar("/me/player/play"), cuerpo) : { status: 404 };
  if (r.status === 404) {   // todavía no hay lugar elegido, o el elegido ya no está disponible
    const d = await decidirLugar();
    if (id !== actual) return;
    if (!d.lugar) { marcarPausa(true); estado(d.esperar ? "Elegí dónde suena" : d.error); return; }
    r = await api("PUT", conLugar("/me/player/play"), cuerpo);
  }
  if (id !== actual) return;   // mientras tanto cargaron otro tema
  if (r.status === 204 || r.status === 200 || r.status === 202) {
    estado(DATOS.cartas[id] ? "" : "Esta carta no es de tu mazo");
    if (modoDigital) temaEmpezo(id);
    return;
  }
  marcarPausa(true);
  const lugar = lugarGuardado();
  if (r.status === 0) estado("Sin conexión: no pude hablar con Spotify");
  else if (r.status === 401) estado("Se venció la sesión de Spotify: cerrá y abrí la web");
  else if (r.status === 403) estado("Spotify respondió que hace falta Premium o que esta cuenta no está autorizada");
  else if (r.status === 404 && lugar) estado(`No pude hacer sonar en «${lugar.nombre}». Abrí la app de Spotify ahí, poné un tema un segundo y volvé a tocar play, o tocá «Cambiar».`);
  else estado("Spotify respondió con error " + r.status);
}

async function alternarPausa() {
  if (esperandoPlay) { arrancarTema(); return; }
  if (!actual) { aviso(modoDigital ? "Tocá «Próxima canción»" : "Escaneá una carta para que suene"); return; }
  ultimaOrden = Date.now();
  if (pausado) {
    marcarPausa(false);
    const r = await api("PUT", conLugar("/me/player/play"));
    if (r.status === 404) reproducir(actual);   // el lugar se durmió o cambió: lo vuelve a buscar
  }
  else { marcarPausa(true); await api("PUT", conLugar("/me/player/pause")); }
}

/** Pausa lo que esté sonando (al pasar de carta y al entrar y salir del modo digital). */
function pausarSpotify() {
  ultimaOrden = Date.now();
  marcarPausa(true);
  api("PUT", conLugar("/me/player/pause"));
}

// Selector «¿Dónde suena?»
async function abrirSelectorLugar() {
  const dlg = $("dlgDonde");
  if (!dlg.open) dlg.showModal();
  const caja = $("listaDonde");
  caja.textContent = "Buscando…";
  const { status, lista } = await listarLugares();
  caja.textContent = "";
  if (!lista.length) {
    caja.textContent = status === 0 ? "Sin conexión con Spotify." : "Spotify no ve ningún lugar. Abrí la app de Spotify en este celu, poné un tema un segundo y tocá «Actualizar lista».";
    return;
  }
  const g = lugarGuardado();
  for (const d of lista) {
    const b = document.createElement("button");
    b.className = "borde grande donde" + (g && g.id === d.id ? " elegido" : "");
    const nombre = document.createElement("span"); nombre.textContent = d.name;
    const tipo = document.createElement("small"); tipo.textContent = (TIPOS[d.type] || d.type) + (g && g.id === d.id ? " · elegido" : "");
    b.append(nombre, tipo);
    b.addEventListener("click", () => elegirLugar(d));
    caja.appendChild(b);
  }
}

function elegirLugar(d) {
  guardarLugar(d);
  $("dlgDonde").close();
  estado("");
  // Si hay un tema cargado, que suene en el lugar nuevo.
  if (actual && !esperandoPlay && !$("capaVinilo").hidden) reproducir(actual);
}

$("btnDonde").addEventListener("click", abrirSelectorLugar);
$("btnActualizarDonde").addEventListener("click", abrirSelectorLugar);
$("btnCancelarDonde").addEventListener("click", () => $("dlgDonde").close());

// Sincroniza el icono si se pausa desde la propia app de Spotify.
setInterval(async () => {
  if ($("principal").hidden || $("capaVinilo").hidden || document.hidden || esperandoPlay || Date.now() - ultimaOrden < 3000) return;
  const r = await api("GET", "/me/player");
  if (r.status === 200 && r.json && Date.now() - ultimaOrden >= 3000) marcarPausa(!r.json.is_playing);
}, 3000);

function marcarPausa(p) {
  pausado = p;
  $("disco").classList.toggle("suena", !p);
  // Son <svg>: la propiedad .hidden no existe en SVG, hay que cambiar el atributo.
  $("icoPausa").toggleAttribute("hidden", p);
  $("icoPlay").toggleAttribute("hidden", !p);
  $("btnPlay").setAttribute("aria-label", p ? "Reanudar" : "Pausar");
}

$("btnPlay").addEventListener("click", alternarPausa);

function estado(t) { $("estado").textContent = t || ""; }

let avisoReloj = 0;
/** Mensaje corto que se va solo, como los Toast de Android. */
function aviso(t, ms = 2500) {
  const a = $("aviso");
  a.textContent = t; a.hidden = false;
  clearTimeout(avisoReloj);
  avisoReloj = setTimeout(() => { a.hidden = true; }, ms);
}

// ---------- Pantalla siempre encendida (bloqueada, el celu mostraría el tema que suena) ----------
let bloqueoPantalla = null;
async function pantallaEncendida() {
  if (!("wakeLock" in navigator) || bloqueoPantalla) return;
  try {
    bloqueoPantalla = await navigator.wakeLock.request("screen");
    bloqueoPantalla.addEventListener("release", () => { bloqueoPantalla = null; });
  } catch (e) { /* no disponible: queda a cargo del celu */ }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden && !$("principal").hidden) pantallaEncendida(); });

// ---------- Cámara + lectura de QR (pantalla del escáner) ----------
async function iniciarCamara() {
  const video = $("video");
  const flujo = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false,
  });
  video.srcObject = flujo;
  await video.play();
  if ("BarcodeDetector" in window) {
    try { detector = new BarcodeDetector({ formats: ["qr_code"] }); } catch (e) { detector = null; }
  }
  if (!detector && !window.jsQR) {   // Safari no trae lector propio: sin jsQR no hay con qué leer
    $("textoEscaner").textContent = "No pude cargar el lector de QR";
    $("subEscaner").textContent = "Revisá la conexión y recargá la página, o jugá en Modo digital";
  }
  escaneando = true;
  bucleEscaneo();
}

const lienzo = document.createElement("canvas");
const ctx = lienzo.getContext("2d", { willReadFrequently: true });

/** Solo se escanea con la pantalla del escáner a la vista: no en el vinilo, las instrucciones ni un cuadro de diálogo. */
function escanerEnPausa() { return modoDigital || !$("capaVinilo").hidden || !$("reglas").hidden || $("dlgReporte").open || $("dlgFeedback").open || $("dlgDonde").open || $("dlgAnio").open; }

async function bucleEscaneo() {
  const video = $("video");
  while (escaneando) {
    await new Promise((r) => setTimeout(r, 220));
    if (video.readyState < 2 || escanerEnPausa()) continue;
    let texto = null;
    try {
      if (detector) {
        const r = await detector.detect(video);
        if (r.length) texto = r[0].rawValue;
      } else if (window.jsQR) {
        const w = 640, h = Math.round(640 * video.videoHeight / video.videoWidth) || 480;
        lienzo.width = w; lienzo.height = h;
        ctx.drawImage(video, 0, 0, w, h);
        const r = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: "dontInvert" });
        if (r) texto = r.data;
      }
    } catch (e) { /* frame fallido: se reintenta */ }
    if (texto && !escanerEnPausa()) leido(texto);
  }
}

function leido(texto) {
  if (escanerEnPausa()) return;
  const m = QR_RE.exec(texto);
  if (!m) {
    const ahora = Date.now();
    if (ahora - ultimoAvisoQr > 2500) {
      ultimoAvisoQr = ahora;
      aviso(/hitster/i.test(texto) ? "Es una carta oficial: esta app lee tus cartas propias" : "Este QR no es de una canción de Spotify");
    }
    return;
  }
  const impreso = m[1];
  const ahora = Date.now();
  // Mínimo 1,5 s entre una lectura y la siguiente.
  if (impreso === ultimoLeido) return;
  if (ahora - ultimoCambio < 1500) return;
  ultimoLeido = impreso;
  ultimoCambio = ahora;
  const destino = DATOS.redir[impreso] || impreso;   // QR impresos con error → tema correcto
  mostrarVinilo();
  cargarTema(destino, true);
  if (navigator.vibrate) navigator.vibrate(40);
}

// ---------- Pantallas: escáner ↔ vinilo (como capaEscaner y capaVinilo en Android) ----------
/** Pasa a la pantalla del vinilo. Deja una entrada en el historial para que «atrás» vuelva al escáner. */
function mostrarVinilo() {
  $("capaEscaner").hidden = true;
  $("capaVinilo").hidden = false;
  mostrarDondeSuena();
  if (!(history.state && history.state.capa === "vinilo")) history.pushState({ capa: "vinilo" }, "");
}

/** Vuelve a la pantalla del escáner, listo para leer otra carta (incluso la misma). */
function mostrarEscaner() {
  $("capaVinilo").hidden = true;
  $("capaPrevia").hidden = true;
  $("capaEscaner").hidden = false;
  ocultarInfo();
  $("textoPlay").hidden = true;
  estado("");
  ultimoLeido = "";
  const video = $("video");
  if (video.srcObject) video.play().catch(() => {});
  if (history.state && (history.state.capa === "vinilo" || history.state.capa === "previa")) history.back();
}

/** «Siguiente carta»: corta el tema y vuelve al escáner. */
function siguienteCarta() {
  esperandoPlay = false;
  pausarSpotify();
  mostrarEscaner();
}

// Botón «atrás» del celu en el vinilo: como en Android, vuelve al escáner (o sale del modo digital).
window.addEventListener("popstate", () => {
  if (!$("reglas").hidden) {   // con las reglas abiertas solo las cierra, como en Android
    cerrarReglas();
    const capa = !$("capaPrevia").hidden ? "previa" : !$("capaVinilo").hidden ? "vinilo" : null;
    if (capa) history.pushState({ capa }, "");
    return;
  }
  if (!$("capaPrevia").hidden) { salirModoDigital(); return; }
  if ($("capaVinilo").hidden) return;
  if (modoDigital) salirModoDigital(); else siguienteCarta();
});

$("btnSiguiente").addEventListener("click", () => { if (modoDigital) proximaCancion(); else siguienteCarta(); });

// ---------- Vinilo ----------
/** Carga un tema en el vinilo. Con sonar = false queda en pausa con «Clickea en PLAY» (primer tema del modo digital). */
function cargarTema(id, sonar) {
  actual = id;
  esperandoPlay = !sonar;
  ocultarInfo();
  $("textoPlay").hidden = sonar;
  estado("");
  if (modoDigital) actualizarProgreso();
  if (sonar) reproducir(id); else marcarPausa(true);
}

/** Tocaron play en el primer tema del modo digital: recién ahí empieza a sonar. */
function arrancarTema() {
  if (!actual) return;
  esperandoPlay = false;
  $("textoPlay").hidden = true;
  reproducir(actual);
}

function ocultarInfo() {
  $("info").hidden = true;
  $("btnAnioMal").hidden = true;
  $("btnInfo").textContent = "Mostrar info";
}

$("btnInfo").addEventListener("click", () => {
  const info = $("info");
  if (!info.hidden) { ocultarInfo(); return; }
  const c = actual && DATOS.cartas[actual];
  info.textContent = c ? `${c[0]}\n${c[1]}\n${c[2]}` : actual ? "Esta carta no está en tu mazo" : "Todavía no suena ningún tema";
  info.hidden = false;
  $("btnAnioMal").hidden = !(c && parseInt(c[2], 10) > 0);   // solo con un año a la vista
  $("btnInfo").textContent = "Ocultar info";
});

// ---------- Modo digital: cola al azar propia de este celu (igual que ColaDigital.kt) ----------
// Recorre el mazo entero, aunque se cierre la web y se siga otro día, antes de repetir un tema. Al terminar la vuelta
// mezcla de nuevo, con un orden que este celu nunca usó y sin repetir seguido el último tema de la vuelta anterior.
// Un tema cuenta como escuchado cuando Spotify acepta reproducirlo. Todo queda guardado en el navegador.

/** Entero al azar en [0, n), con el azar del sistema y sin sesgo. */
function azarHasta(n) {
  const limite = Math.floor(0x100000000 / n) * n;
  const b = new Uint32Array(1);
  do { crypto.getRandomValues(b); } while (b[0] >= limite);
  return b[0] % n;
}

/** Fisher-Yates. */
function barajar(lista) {
  const a = lista.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = azarHasta(i + 1); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** Huella corta de un orden (cyrb53), para no repetir uno ya usado. */
function huella(lista) {
  const s = lista.join(",");
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

class ColaDigital {
  constructor(mazo) {
    this.mazo = [...new Set(mazo)];
    this.vuelta = +almacen.leer("md_vuelta") || 1;
    const guardado = (almacen.leer("md_orden") || "").split(",").filter(Boolean);
    if (!guardado.length) { this.orden = this.mezclar(null); this.pos = 0; this.guardar(); }   // primera vez en este celu
    else this.ajustarAlMazo(guardado, +almacen.leer("md_pos") || 0);
  }

  /** El tema que toca ahora (todavía no cuenta como escuchado). */
  actual() { return this.orden[this.pos] || null; }

  /** Temas que ya sonaron en esta vuelta. */
  get escuchadas() { return this.pos; }

  /** Spotify aceptó [id]: cuenta como escuchado y la cola avanza. Devuelve su número en la vuelta, o null. */
  marcarOida(id) {
    if (this.actual() !== id) return null;
    const veces = almacen.json("md_veces", {});
    veces[id] = (veces[id] || 0) + 1;
    almacen.poner("md_veces", JSON.stringify(veces));
    const numero = this.pos + 1;
    this.avanzar();
    return numero;
  }

  avanzar() {
    this.pos++;
    if (this.pos >= this.orden.length) this.nuevaVuelta(this.orden[this.orden.length - 1]);   // sonaron todos
    this.guardar();
  }

  nuevaVuelta(ultimo) {
    this.orden = this.mezclar(ultimo);
    this.pos = 0;
    this.vuelta++;
    almacen.poner("md_vuelta", this.vuelta);
  }

  /** Descarta el orden si ya se usó en este celu o si empezaría con el tema que acaba de sonar. */
  mezclar(evitarPrimero) {
    const usadas = new Set(almacen.json("md_huellas", []));
    let nueva = this.mazo.slice();
    for (let intento = 0; intento < 50; intento++) {   // con 528 temas repetir es imposible; esto evita un bucle con mazos de 2 o 3
      nueva = barajar(this.mazo);
      if (!(nueva.length > 1 && nueva[0] === evitarPrimero) && !usadas.has(huella(nueva))) break;
    }
    usadas.add(huella(nueva));
    almacen.poner("md_huellas", JSON.stringify([...usadas]));
    return nueva;
  }

  /** Si cambió el mazo: conserva lo escuchado, quita lo que ya no está y mete lo nuevo al azar en lo que falta. */
  ajustarAlMazo(guardado, posGuardada) {
    const enMazo = new Set(this.mazo);
    const pos = Math.min(Math.max(posGuardada, 0), guardado.length);
    const vistos = new Set();
    const sirve = (id) => enMazo.has(id) && !vistos.has(id) && !!vistos.add(id);
    const oidas = guardado.slice(0, pos).filter(sirve);
    const faltan = guardado.slice(pos).filter(sirve);
    for (const id of this.mazo) if (!vistos.has(id)) faltan.splice(azarHasta(faltan.length + 1), 0, id);
    this.orden = oidas.concat(faltan);
    this.pos = oidas.length;
    if (this.orden.length && this.pos >= this.orden.length) this.nuevaVuelta(oidas[oidas.length - 1] || null);
    this.guardar();
  }

  guardar() {
    almacen.poner("md_orden", this.orden.join(","));
    almacen.poner("md_pos", this.pos);
  }
}

/** Entra por la pantalla previa: instrucciones y un año de referencia por jugador. */
async function entrarModoDigital() {
  await datosListos;
  const ids = Object.keys(DATOS.cartas);
  if (!ids.length) { aviso("No pude cargar el mazo: revisá la conexión y recargá"); return; }
  if (!cola) cola = new ColaDigital(ids);
  modoDigital = true;
  pausarSpotify();
  mostrarModo();
  mostrarPrevia();
}

// ---------- Pantalla previa: años de referencia ----------
let aniosGenerados = [];   // los que ya salieron en esta pantalla, para no repetirlos

function mostrarPrevia() {
  aniosGenerados = [];
  $("cajaAnio").hidden = true;
  $("capaEscaner").hidden = true;
  $("capaVinilo").hidden = true;
  $("capaPrevia").hidden = false;
  $("capaPrevia").scrollTop = 0;
  if (!(history.state && history.state.capa === "previa")) history.pushState({ capa: "previa" }, "");
}

/** Año de una carta al azar del mazo, como la carta de referencia del juego con cartas: así cae donde hay temas.
 *  No repite un año que ya salió en esta pantalla (salvo que ya hayan salido todos). */
function generarAnio() {
  const anios = Object.values(DATOS.cartas).map((c) => parseInt(c[2], 10)).filter((n) => n > 0);
  if (!anios.length) return;
  const libres = anios.filter((a) => !aniosGenerados.includes(a));
  const opciones = libres.length ? libres : anios;
  const anio = opciones[azarHasta(opciones.length)];
  aniosGenerados.push(anio);
  const n = $("anioRandom");
  n.textContent = anio;
  n.classList.remove("nuevo"); void n.offsetWidth; n.classList.add("nuevo");   // reinicia la animación
  const previos = aniosGenerados.slice(0, -1);
  $("aniosPrevios").textContent = previos.length ? "Ya salieron: " + previos.join(" · ") : "";
  $("cajaAnio").hidden = false;
  $("btnComenzarDigital").scrollIntoView({ block: "nearest", behavior: "smooth" });   // que se vean el año y «comenzar»
  if (navigator.vibrate) navigator.vibrate(30);
}

/** «Todos los años generados, comenzar juego»: el vinilo con el primer tema en pausa y «Clickea en PLAY». */
function comenzarDigital() {
  $("capaPrevia").hidden = true;
  history.replaceState({ capa: "vinilo" }, "");   // «atrás» desde el vinilo vuelve al escáner, no a esta pantalla
  mostrarVinilo();
  cargarTema(cola.actual(), false);
}

/** «Volver a cartas con QR». */
function salirModoDigital() {
  modoDigital = false;
  esperandoPlay = false;
  actual = null;
  pausarSpotify();
  mostrarModo();
  mostrarEscaner();
}

/** El vinilo en modo digital suma la cabecera y «Volver a cartas con QR», y el botón grande pasa a «Próxima canción». */
function mostrarModo() {
  $("cabDigital").hidden = !modoDigital;
  $("btnModoCartas").hidden = !modoDigital;
  $("btnSiguiente").textContent = modoDigital ? "Próxima canción" : "Siguiente carta";
}

function proximaCancion() { if (cola && cola.actual()) cargarTema(cola.actual(), true); }

function temaEmpezo(id) {
  const vuelta = cola.vuelta;   // antes de marcar: el último tema de la vuelta pasa a la siguiente
  const numero = cola.marcarOida(id);
  if (numero) $("progreso").textContent = `Vuelta ${vuelta} · tema ${numero}`;
}

/** Número del tema cargado (todavía no cuenta como escuchado). */
function actualizarProgreso() { $("progreso").textContent = `Vuelta ${cola.vuelta} · tema ${cola.escuchadas + 1}`; }

$("btnModoDigital").addEventListener("click", entrarModoDigital);
$("btnModoCartas").addEventListener("click", salirModoDigital);
$("btnVolverCartas").addEventListener("click", salirModoDigital);
$("btnGenerarAnio").addEventListener("click", generarAnio);
$("btnComenzarDigital").addEventListener("click", comenzarDigital);
$("btnReglasDigital").addEventListener("click", abrirReglas);

// ---------- Reportes y feedback: van a la planilla de reportes (Google), como en Android ----------
// Se guardan primero en el navegador y se mandan al Apps Script. Sin conexión quedan pendientes y se reintentan
// al abrir la web, al volver la conexión y con el siguiente reporte. En el celu nunca se muestra el tema.
const REPORTES = window.VINILO_REPORTES || {};

function dispositivo() {   // identificador al azar de este navegador, para agrupar reportes; no es personal
  let d = almacen.leer("dispositivo");
  if (!d) { d = "w" + Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) => b.toString(16).padStart(2, "0")).join("").slice(0, 7); almacen.poner("dispositivo", d); }
  return d;
}

function fechaLocal() {
  const f = new Date(), d2 = (n) => String(n).padStart(2, "0");
  return `${f.getFullYear()}-${d2(f.getMonth() + 1)}-${d2(f.getDate())} ${d2(f.getHours())}:${d2(f.getMinutes())}`;
}

/** extra: campos de más para la planilla (los de «Año mal»: anio_carta y anio_propuesto). */
function agregarReporte(trackId, motivo, texto, quien = "", extra = {}) {
  const c = (trackId && DATOS.cartas[trackId]) || null;
  const r = { fecha: fechaLocal(), motivo, texto, cancion: c ? c[1] : "", artista: c ? c[0] : "", track_id: trackId || "", version: VERSION, dispositivo: dispositivo(), quien, ...extra };
  almacen.poner("reportes_pendientes", JSON.stringify([...almacen.json("reportes_pendientes", []), r]));
  enviarReportes();
}

let enviando = false;
async function enviarReportes() {
  if (enviando || !REPORTES.url) return;
  const lista = almacen.json("reportes_pendientes", []);
  if (!lista.length) return;
  enviando = true;
  let enviado = false;
  try {
    // no-cors: Apps Script no deja leer la respuesta desde otra web; si el pedido llegó, se da por enviado.
    await fetch(REPORTES.url, { method: "POST", mode: "no-cors", headers: { "Content-Type": "text/plain;charset=utf-8" }, body: JSON.stringify({ clave: REPORTES.clave, reportes: lista }) });
    // Saca solo lo que se mandó: si entró un reporte mientras tanto, queda para el próximo envío.
    almacen.poner("reportes_pendientes", JSON.stringify(almacen.json("reportes_pendientes", []).slice(lista.length)));
    enviado = true;
  } catch (e) { /* sin conexión: queda pendiente */ }
  enviando = false;
  if (enviado && almacen.json("reportes_pendientes", []).length) enviarReportes();   // entró otro mientras se mandaba
}

/** Reportes que la versión anterior de la web guardaba solo en el teléfono: pasan a la cola de envío. */
(function migrarReportesViejos() {
  const viejos = almacen.json("reportes", null);
  almacen.quitar("reportes");
  if (!Array.isArray(viejos) || !viejos.length) return;
  const motivo = { "demasiado evidente": "Demasiado evidente", imposible: "Imposible" };
  const lista = almacen.json("reportes_pendientes", []);
  for (const r of viejos) {
    lista.push({ fecha: r.fecha || "", motivo: motivo[r.motivo] || r.motivo || "", texto: "", cancion: r.cancion || "", artista: r.artista || "", track_id: r.track_id || "", version: "web-anterior", dispositivo: dispositivo(), quien: "" });
  }
  almacen.poner("reportes_pendientes", JSON.stringify(lista));
})();

let trackReporte = null;
let motivoElegido = "";

$("btnReportar").addEventListener("click", () => {
  trackReporte = actual;
  $("tituloReporte").textContent = "Reportar";
  $("motivos").hidden = false;
  $("textoReporte").hidden = true;
  $("dlgReporte").showModal();
});
$("motivos").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-motivo]");
  if (!b) return;
  const max = +b.dataset.max || 0;
  if (!max) { $("dlgReporte").close(); guardarReporte(b.dataset.motivo, ""); return; }
  // «Problema técnico» y «Otro»: cuadro de texto con límite
  motivoElegido = b.dataset.motivo;
  $("tituloReporte").textContent = motivoElegido;
  $("motivos").hidden = true;
  $("textoReporte").hidden = false;
  const campo = $("inputReporte");
  campo.value = ""; campo.maxLength = max; campo.placeholder = `Contanos (máx. ${max})`;
  $("errorReporte").textContent = "";
  campo.focus();
});
function enviarTextoReporte() {
  const t = $("inputReporte").value.trim();
  if (!t) { $("errorReporte").textContent = "Escribí algo"; return; }
  $("dlgReporte").close();
  guardarReporte(motivoElegido, t);
}
$("btnEnviarReporte").addEventListener("click", enviarTextoReporte);
$("inputReporte").addEventListener("keydown", (e) => { if (e.key === "Enter") enviarTextoReporte(); });
$("btnCancelarReporte").addEventListener("click", () => $("dlgReporte").close());

function guardarReporte(motivo, texto) {
  agregarReporte(trackReporte, motivo, texto);
  aviso("¡Gracias! Reporte enviado");
}

// ---------- «¿Año mal?»: el jugador propone el año correcto con − y +. ----------
// Solo informativo: va a la pestaña «Años» de la planilla (Apps Script); el mazo no cambia.
const ANIO_MIN = 1900, ANIO_MAX = new Date().getFullYear();
let anioTrack = null, anioCarta = 0, anioPropuesto = 0;

$("btnAnioMal").addEventListener("click", () => {
  const c = actual && DATOS.cartas[actual];
  const a = c ? parseInt(c[2], 10) : 0;
  if (!(a > 0)) return;
  anioTrack = actual; anioCarta = a; anioPropuesto = a;
  $("valorAnio").textContent = a;
  $("errorAnio").textContent = "";
  $("dlgAnio").showModal();
});
function moverAnio(d) {
  anioPropuesto = Math.min(ANIO_MAX, Math.max(ANIO_MIN, anioPropuesto + d));
  $("valorAnio").textContent = anioPropuesto;
  $("errorAnio").textContent = "";
}
$("btnAnioMenos").addEventListener("click", () => moverAnio(-1));
$("btnAnioMas").addEventListener("click", () => moverAnio(1));
$("btnOkAnio").addEventListener("click", () => {
  if (anioPropuesto === anioCarta) { $("errorAnio").textContent = "Cambiá el año con − y +"; return; }
  agregarReporte(anioTrack, "Año mal", `Propone ${anioPropuesto} (la carta dice ${anioCarta})`, "", { anio_carta: anioCarta, anio_propuesto: anioPropuesto });
  $("dlgAnio").close();
  aviso("¡Gracias! Lo vamos a investigar");
});
$("btnCancelarAnio").addEventListener("click", () => $("dlgAnio").close());

$("btnFeedback").addEventListener("click", () => {
  $("inputQuien").value = ""; $("inputFeedback").value = ""; $("errorFeedback").textContent = "";
  $("dlgFeedback").showModal();
});
function enviarFeedback() {
  const quien = $("inputQuien").value.trim();
  const texto = $("inputFeedback").value.trim();
  if (!quien) { $("errorFeedback").textContent = "Poné tu nombre"; return; }
  if (!texto) { $("errorFeedback").textContent = "Escribí algo"; return; }
  agregarReporte(null, "Feedback del juego", texto, quien);
  $("dlgFeedback").close();
  aviso("¡Gracias por el feedback!");
}
$("btnEnviarFeedback").addEventListener("click", enviarFeedback);
$("inputFeedback").addEventListener("keydown", (e) => { if (e.key === "Enter") enviarFeedback(); });
$("btnCancelarFeedback").addEventListener("click", () => $("dlgFeedback").close());

// ---------- Instrucciones (render de reglas.txt) ----------
async function cargarReglas() {
  let txt = "";
  try { txt = await (await fetch("reglas.txt")).text(); } catch (e) { return; }
  const raiz = $("reglasLista");
  raiz.textContent = "";
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const neg = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
  let destino = raiz, ul = null;
  const add = (html, cls) => { const d = document.createElement("div"); if (cls) d.className = cls; d.innerHTML = html; destino.appendChild(d); return d; };
  const li = (html, cls, n) => {
    if (!ul) { ul = document.createElement("ul"); destino.appendChild(ul); }
    const l = document.createElement("li"); l.innerHTML = html; if (cls) l.className = cls; if (n) l.dataset.n = n + "."; ul.appendChild(l);
  };
  for (const bruta of txt.split(/\r?\n/)) {
    const l = bruta.trimEnd();
    if (!l.trim() || l.startsWith("# ")) continue;
    const marca = l.split(" ")[0];
    const resto = l.slice(marca.length + 1);
    if (!/^(-|--|\d+\.)$/.test(marca)) ul = null;
    if (marca === "T") add(`<h1>${esc(resto)}</h1>`);
    else if (marca === "S") add(`<p class="s">${neg(resto)}</p>`);
    else if (marca === "##") {
      const [n, nombre] = resto.split("|");
      const sec = document.createElement("div"); sec.className = "sec";
      sec.innerHTML = `<div class="cab"><span class="num">${esc(n)}</span><span>${esc(nombre || "")}</span><span class="fl">▾</span></div><div class="cont"></div>`;
      sec.querySelector(".cab").addEventListener("click", () => {
        const abrir = !sec.classList.contains("abierta");
        raiz.querySelectorAll(".sec").forEach((s) => s.classList.remove("abierta"));
        if (abrir) sec.classList.add("abierta");
      });
      raiz.appendChild(sec); destino = sec.querySelector(".cont");
    }
    else if (marca === "###") add(`<h3>${neg(resto)}</h3>`);
    else if (marca === "P") add(`<p>${neg(resto)}</p>`);
    else if (marca === "K") add(resto.split(";").map((c) => { const [n, e] = c.split("|"); return `<div class="kpi"><b>${esc(n)}</b>${esc(e || "")}</div>`; }).join(""), "kpis");
    else if (marca === "-") li(neg(resto));
    else if (marca === "--") li(neg(resto), "sub");
    else if (/^\d+\.$/.test(marca)) li(neg(resto), "paso", marca.slice(0, -1));
    else if (marca === "F") {
      const p = resto.split("|"); const dest = /^[45]/.test((p[1] || "").trim());
      add(`<div class="t"><span>${esc(p[0])}</span><span>${esc(p[1] || "")}</span></div><p>${neg(p[2] || "")}</p>`, "ficha" + (dest ? " dest" : ""));
    }
    else if (marca === "B") add(neg(resto), "caja");
    else if (marca === "C") {
      const p = resto.split("|");
      const chips = p.slice(1).map((c) => { const k = c.startsWith("Carta para") ? "ok" : (c.startsWith("Se descarta") || c.startsWith("Ficha gastada")) ? "neu" : ""; return `<span class="chip ${k}">${esc(c)}</span>`; }).join("");
      add(`<span>${esc(p[0])}</span><div class="chips">${chips}</div>`, "caso");
    }
    else if (marca === "Q") add(esc(resto), "q");
    else if (marca === "A") add(`<p>${neg(resto)}</p>`);
    else if (marca === "N") add(esc(resto), "nota");
  }
}

function abrirReglas() { $("reglas").hidden = false; }
function cerrarReglas() { $("reglas").hidden = true; }
$("btnReglas").addEventListener("click", abrirReglas);
$("btnReglas0").addEventListener("click", abrirReglas);
$("btnCerrarReglas").addEventListener("click", cerrarReglas);

// ---------- Inicio ----------
/** Paso 1: vincular la cuenta. Muestra quién está vinculado y si sirve (Premium y en alguna lista de acceso). */
async function actualizarCuenta() {
  const lbl = $("cuenta");
  const vinculada = !!leerTokens();
  lbl.className = "";
  $("btnEmpezar").disabled = true;
  $("btnVincular").disabled = !CUENTAS.length;
  $("btnVincular").textContent = vinculada ? "Cambiar" : "Vincular";
  $("btnDesvincular").hidden = !vinculada;
  if (!CUENTAS.length) { lbl.textContent = "Falta configurar la app de Spotify (config.js)"; return; }
  if (!vinculada) { lbl.textContent = "Sin vincular"; return; }
  lbl.textContent = "Comprobando cuenta…";
  const r = await api("GET", "/me");
  if (r.status === 200 && r.json) {
    almacen.quitar("sp_probados");
    almacen.poner("sp_ok", leerTokens().cid);
    if (r.json.product && r.json.product !== "premium") { lbl.textContent = "Esta cuenta no es Premium: no puede reproducir"; return; }
    lbl.textContent = "Vinculada: " + (r.json.display_name || r.json.id) + " ✓"; lbl.className = "ok";
    $("btnEmpezar").disabled = false;
  } else if (r.status === 403) {
    // Esta app de Spotify no tiene aprobada la cuenta: se prueba la siguiente lista.
    guardarTokens(null);
    const probados = almacen.json("sp_probados", []);
    const siguiente = ordenCuentas().find((c) => !probados.includes(c.clientId));
    if (siguiente && probados.length) {
      almacen.poner("sp_probados", JSON.stringify([...probados, siguiente.clientId]));
      lbl.textContent = "Probando otra lista de acceso…";
      iniciarSesionSpotify(siguiente);
      return;
    }
    almacen.quitar("sp_probados");
    lbl.textContent = "Tu cuenta de Spotify no está en ninguna lista de VINILO. Pedile a Jona o a Urba que agreguen el mail de tu cuenta de Spotify.";
    $("btnVincular").textContent = "Vincular"; $("btnDesvincular").hidden = true;
  } else if (r.status === 401) {
    guardarTokens(null);
    lbl.textContent = "La sesión venció: volvé a vincular";
    $("btnVincular").textContent = "Vincular"; $("btnDesvincular").hidden = true;
  } else if (r.status === 0) {
    lbl.textContent = "Sin conexión: no pude comprobar la cuenta"; $("btnEmpezar").disabled = false;
  } else {
    lbl.textContent = "No pude comprobar la cuenta (error " + r.status + ")"; $("btnEmpezar").disabled = false;
  }
}

$("btnVincular").addEventListener("click", () => {
  $("errorInicio").textContent = "";
  const primera = ordenCuentas()[0];
  if (!primera) return;
  guardarTokens(null);
  almacen.quitar("sp_lugar");   // otra cuenta puede tener otros lugares
  almacen.poner("sp_probados", JSON.stringify([primera.clientId]));
  iniciarSesionSpotify(primera);   // va a Spotify y vuelve a esta página
});
$("btnDesvincular").addEventListener("click", () => {
  guardarTokens(null);
  almacen.quitar("sp_probados");
  almacen.quitar("sp_lugar");
  actualizarCuenta();
});

$("btnEmpezar").addEventListener("click", async () => {
  $("errorInicio").textContent = "";
  if (!leerTokens()) { $("errorInicio").textContent = "Primero vinculá tu cuenta de Spotify."; return; }
  $("inicio").hidden = true;
  $("principal").hidden = false;
  $("capaVinilo").hidden = true;
  $("capaEscaner").hidden = false;
  marcarPausa(true);
  mostrarModo();
  mostrarDondeSuena();
  pantallaEncendida();
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("sin cámara");
    await iniciarCamara();
  } catch (e) {
    $("textoEscaner").textContent = "La app necesita la cámara para leer las cartas.";
    $("subEscaner").textContent = "Dale permiso y recargá la página, o jugá en Modo digital";
  }
});

// Restos de la versión anterior: Client ID propio y sesión sin lista de acceso.
almacen.quitar("sp_client_id");
if (almacen.json("sp_tokens", null) && !leerTokens()) almacen.quitar("sp_tokens");

terminarLogin().then((err) => { if (err) $("errorInicio").textContent = err; actualizarCuenta(); });
cargarReglas();
enviarReportes();
window.addEventListener("online", enviarReportes);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
