/* =========================================================================
 *  DOCUMENTOS FAMILIA — app (PWA)
 *  Funciona sin internet: la app y los PDF quedan guardados en el teléfono.
 *  Con conexión, sincroniza con el motor (Apps Script + Drive) de la familia.
 * ========================================================================= */
import * as pdfjsLib from './pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = './pdf.worker.min.mjs';

const VERSION = '1.1.0';
const PREFIJO_CODIGO = 'DOCFAM1:';
const TIPOS_TITULAR = ['Persona', 'Mascota', 'Vehículo', 'Otro'];
const BLOQUEO_TRAS_MS = 60 * 1000;   // vuelve a pedir Face ID tras 1 minuto en segundo plano
const RESYNC_TRAS_MS = 5 * 60 * 1000;

/* ---------------- Estado ---------------- */
const S = {
  config: null,        // {url, clave, familia}
  estado: null,        // lo que devuelve el motor
  ultimaSync: null,
  online: navigator.onLine,
  syncing: false,
  syncMsg: '',
  vista: localStorage.getItem('vista') || 'cat',
  buscar: '',
  pantalla: 'inicio',
  params: {},
  bloqueado: false,
  ocultoDesde: 0,
  hayActualizacion: false,
  entradaCant: 0,
};
let F = null; // estado del formulario de carga/edición

const $app = document.getElementById('app');

/* ---------------- Base local (IndexedDB) ---------------- */
const DB = {
  _db: null,
  open() {
    if (this._db) return Promise.resolve(this._db);
    return new Promise((res, rej) => {
      const r = indexedDB.open('documentos-familia', 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('pdfs')) d.createObjectStore('pdfs');
      };
      r.onsuccess = () => { this._db = r.result; res(this._db); };
      r.onerror = () => rej(r.error);
    });
  },
  async _tx(store, modo, fn) {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, modo);
      const req = fn(t.objectStore(store));
      let out;
      if (req) req.onsuccess = () => { out = req.result; };
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  },
  get(s, k) { return this._tx(s, 'readonly', st => st.get(k)); },
  put(s, k, v) { return this._tx(s, 'readwrite', st => st.put(v, k)); },
  del(s, k) { return this._tx(s, 'readwrite', st => st.delete(k)); },
  keys(s) { return this._tx(s, 'readonly', st => st.getAllKeys()); },
  clear(s) { return this._tx(s, 'readwrite', st => st.clear()); },
};

/* ---------------- Utilidades ---------------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function b64ToBuf(b64) {
  const bin = atob(b64);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
}
function bufToB64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64urlDecodeTexto(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return new TextDecoder().decode(new Uint8Array(b64ToBuf(s)));
}
function azar(n) { const u = new Uint8Array(n); crypto.getRandomValues(u); return u; }

function fmtFecha(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}
function hoyISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function diasHasta(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  const [hy, hm, hd] = hoyISO().split('-').map(Number);
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(hy, hm - 1, hd)) / 86400000);
}
function fmtBytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
function fmtHora(d) { return d ? d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }) : ''; }

const esIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const esInstalada = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

/* ---------------- Datos derivados ---------------- */
const cats = () => (S.estado?.categorias || []).slice().sort((a, b) => a.orden - b.orden);
const catsActivas = () => cats().filter(c => c.activa);
const tits = () => (S.estado?.titulares || []).slice().sort((a, b) => a.orden - b.orden || a.nombre.localeCompare(b.nombre));
const titsActivos = () => tits().filter(t => t.activo);
const docs = () => (S.estado?.documentos || []);
const catPorId = id => cats().find(c => c.id === id);
const titPorId = id => tits().find(t => t.id === id);
const docPorId = id => docs().find(d => d.id === id);
const nombresTit = d => d.titulares.map(id => titPorId(id)?.nombre).filter(Boolean);

// Campos de datos: unión de los campos de las categorías (sin repetir)
function camposDeCats(ids) {
  const vistos = new Set(), out = [];
  cats().filter(c => ids.includes(c.id)).forEach(c => (c.campos || []).forEach(f => {
    if (f && f.n && !vistos.has(f.n)) { vistos.add(f.n); out.push(f); }
  }));
  return out;
}
function camposDeDoc(d) {
  const out = camposDeCats(d.categorias);
  Object.keys(d.datos || {}).forEach(k => { if (!out.some(f => f.n === k)) out.push({ n: k, t: /^\d{4}-\d{2}-\d{2}$/.test(d.datos[k]) ? 'fecha' : 'texto' }); });
  return out;
}
const valorDato = (f, v) => f.t === 'fecha' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? fmtFecha(v) : v;
function textoDatos(d) {
  const l = ['*' + d.nombre + '*'];
  camposDeDoc(d).forEach(f => { const v = (d.datos || {})[f.n]; if (v) l.push(f.n + ': ' + valorDato(f, v)); });
  if (d.vencimiento) l.push('Vencimiento: ' + fmtFecha(d.vencimiento));
  return l.join('\n');
}
const camposATexto = cs => (cs || []).map(f => f.n + (f.t === 'fecha' ? ' (fecha)' : '')).join('\n');
function textoACampos(t) {
  return String(t || '').split('\n').map(x => x.trim()).filter(Boolean).map(x => {
    const m = x.match(/^(.*?)\s*\((fecha)\)\s*$/i);
    return m ? { n: m[1].trim(), t: 'fecha' } : { n: x, t: 'texto' };
  });
}

// Estado de vencimiento: igual criterio que el motor (ventana = meses de aviso)
function infoVenc(d) {
  if (!d.vencimiento) return null;
  const dias = diasHasta(d.vencimiento);
  let meses = d.avisar_meses_antes;
  if (meses == null) {
    const m = d.categorias.map(id => catPorId(id)?.avisar_meses_antes).filter(x => x != null);
    meses = m.length ? Math.max(...m) : null;
  }
  let nivel = 'ok';
  if (dias < 0) nivel = 'vencido';
  else if (meses != null) {
    const [y, mo, da] = d.vencimiento.split('-').map(Number);
    const ini = new Date(y, mo - 1 - meses, da);
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    if (hoy >= ini) nivel = 'pronto';
  }
  return { dias, nivel };
}
function badgeVenc(d) {
  const v = infoVenc(d);
  if (!v) return '';
  if (v.nivel === 'vencido') return `<span class="badge b-rojo">Vencido ${fmtFecha(d.vencimiento)}</span>`;
  if (v.nivel === 'pronto') return `<span class="badge b-ambar">Vence ${fmtFecha(d.vencimiento)}</span>`;
  return `<span class="badge b-gris">Vence ${fmtFecha(d.vencimiento)}</span>`;
}

/* ---------------- Mensajes ---------------- */
let toastT;
function toast(msg) {
  document.querySelector('.toast')?.remove();
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg;
  document.body.appendChild(t);
  clearTimeout(toastT);
  toastT = setTimeout(() => t.remove(), 3200);
}
function cargando(msg) {
  document.querySelector('.cargando')?.remove();
  if (msg === false) return;
  const c = document.createElement('div');
  c.className = 'cargando';
  c.innerHTML = `<div class="spin"></div><div>${esc(msg || 'Un momento…')}</div>`;
  document.body.appendChild(c);
}

// Ventana modal. botones: [{texto, valor, clase}] → devuelve {valor, campos}
function modal({ titulo, texto = '', html = '', botones }) {
  return new Promise(res => {
    const v = document.createElement('div');
    v.className = 'velo';
    v.innerHTML = `<div class="modal" role="dialog">
      ${titulo ? `<h3>${esc(titulo)}</h3>` : ''}
      ${texto ? `<p>${esc(texto)}</p>` : ''}
      ${html}
      <div class="botones">${botones.map((b, i) => `<button class="btn ${b.clase || ''}" data-i="${i}">${esc(b.texto)}</button>`).join('')}</div>
    </div>`;
    document.body.appendChild(v);
    const campos = () => {
      const o = {};
      v.querySelectorAll('[name]').forEach(el => {
        if (el.type === 'checkbox') {
          if (el.dataset.multi) { (o[el.name] = o[el.name] || []); if (el.checked) o[el.name].push(el.value); }
          else o[el.name] = el.checked;
        } else o[el.name] = el.value;
      });
      return o;
    };
    v.addEventListener('click', e => {
      const b = e.target.closest('[data-i]');
      if (!b) return;
      const boton = botones[+b.dataset.i];
      if (boton.validar) { const err = boton.validar(campos()); if (err) { toast(err); return; } }
      const out = { valor: boton.valor, campos: campos() };
      v.remove();
      res(out);
    });
    const primero = v.querySelector('input,select,textarea');
    if (primero && !esIOS) primero.focus();
  });
}
async function confirmar(titulo, texto, si = 'Aceptar', clase = 'pri') {
  const r = await modal({ titulo, texto, botones: [{ texto: si, valor: true, clase }, { texto: 'Cancelar', valor: false }] });
  return r.valor;
}

/* ---------------- Conexión con el motor ---------------- */
async function api(accion, datos = {}) {
  if (!S.config) throw new Error('App no vinculada');
  let r;
  try {
    r = await fetch(S.config.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ clave: S.config.clave, accion, datos }),
    });
  } catch (e) {
    throw new Error('Sin conexión con el servidor');
  }
  let j;
  try { j = await r.json(); } catch (e) { throw new Error('Respuesta inválida del servidor'); }
  if (!j.ok) {
    const err = new Error(j.error || 'Error del servidor');
    err.codigo = j.codigo;
    if (j.codigo === 'AUTH') await desvinculadoRemoto();
    throw err;
  }
  return j.datos;
}

// Si la clave fue anulada en la planilla (ej. teléfono perdido), se borra todo lo local
async function desvinculadoRemoto() {
  await borrarTodoLocal();
  S.config = null; S.estado = null;
  go('vincular');
  modal({ titulo: 'Dispositivo desvinculado', texto: 'Este dispositivo ya no tiene acceso. Se borraron los documentos guardados en él. Para volver a usarlo, pedí un código nuevo.', botones: [{ texto: 'Entendido', valor: 1, clase: 'pri' }] });
}

async function borrarTodoLocal() {
  await DB.clear('kv');
  await DB.clear('pdfs');
  localStorage.removeItem('bio');
}

function requiereConexion() {
  if (!navigator.onLine) { toast('Necesitás conexión para esto'); return false; }
  return true;
}

/* ---------------- Sincronización ---------------- */
async function sincronizar(manual = false) {
  if (!S.config || S.syncing) return;
  if (!navigator.onLine) { if (manual) toast('Sin conexión: se muestran los documentos guardados'); return; }
  S.syncing = true; S.syncMsg = 'Sincronizando…'; pintarEncabezado();
  try {
    const est = await api('estado');
    S.estado = est;
    await DB.put('kv', 'estado', est);
    if (S.pantalla === 'inicio') render();

    const necesarios = new Set(est.documentos.map(d => d.archivo_id));
    const tengo = new Set(await DB.keys('pdfs'));
    const faltan = est.documentos.filter(d => !tengo.has(d.archivo_id));
    let i = 0;
    for (const d of faltan) {
      i++;
      S.syncMsg = `Guardando documentos ${i}/${faltan.length}…`; pintarEncabezado();
      const a = await api('archivo', { id: d.id });
      await DB.put('pdfs', a.archivo_id, { mime: a.mime, nombre: a.nombre, data: b64ToBuf(a.b64) });
    }
    for (const k of tengo) if (!necesarios.has(k)) await DB.del('pdfs', k);

    S.ultimaSync = new Date();
    await DB.put('kv', 'ultimaSync', S.ultimaSync.toISOString());
    S.syncMsg = '';
    if (manual) toast('Todo al día');
    actualizarEntradaCant();
  } catch (e) {
    S.syncMsg = '';
    if (e.codigo !== 'AUTH' && manual) toast('No se pudo sincronizar: ' + e.message);
  } finally {
    S.syncing = false;
    if (S.config) { if (S.pantalla === 'inicio') render(); else pintarEncabezado(); }
  }
}

async function actualizarEntradaCant() {
  try {
    const l = await api('entrada');
    S.entradaCant = l.length;
    if (S.pantalla === 'inicio') pintarBarra();
  } catch (e) { /* sin importancia */ }
}

/* ---------------- Face ID (bloqueo local) ---------------- */
async function bioDisponible() {
  try {
    return !!(window.PublicKeyCredential && await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
  } catch (e) { return false; }
}
async function bioActivar() {
  const u = S.estado?.usuario || { email: 'usuario', nombre: 'Usuario' };
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: azar(32),
      rp: { name: 'Documentos Familia' },
      user: { id: azar(16), name: u.email, displayName: u.nombre + ' — Documentos' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'discouraged' },
      timeout: 60000,
    },
  });
  localStorage.setItem('bio', bufToB64(cred.rawId));
}
async function bioVerificar() {
  const id = localStorage.getItem('bio');
  await navigator.credentials.get({
    publicKey: {
      challenge: azar(32),
      allowCredentials: [{ type: 'public-key', id: b64ToBuf(id) }],
      userVerification: 'required',
      timeout: 60000,
    },
  });
}
const bioActivo = () => !!localStorage.getItem('bio');

async function desbloquear() {
  try {
    await bioVerificar();
    S.bloqueado = false;
    go(S.pantallaPrevia || 'inicio', S.paramsPrevios || {});
    if (!S.ultimaSync || Date.now() - S.ultimaSync > RESYNC_TRAS_MS) sincronizar();
  } catch (e) {
    toast('No se pudo verificar. Probá de nuevo.');
  }
}
function bloquear() {
  if (!bioActivo() || S.bloqueado) return;
  S.pantallaPrevia = S.pantalla === 'visor' || S.pantalla === 'inicio' ? S.pantalla : 'inicio';
  S.paramsPrevios = S.params;
  S.bloqueado = true;
  F = null;
  go('bloqueo');
}

/* ---------------- Navegación y render ---------------- */
function go(pantalla, params = {}) {
  S.pantalla = pantalla;
  S.params = params;
  window.scrollTo(0, 0);
  render();
}

function render() {
  const p = S.pantalla;
  if (p === 'vincular') return pVincular();
  if (p === 'bloqueo') return pBloqueo();
  if (p === 'inicio') return pInicio();
  if (p === 'visor') return pVisor();
  if (p === 'form') return pForm();
  if (p === 'ajustes') return pAjustes();
  if (p === 'entrada') return pEntrada();
  if (p === 'papelera') return pPapelera();
}

function encabezado(titulo, { atras = null, derecha = '' } = {}) {
  let sub = '';
  if (S.pantalla === 'inicio') {
    if (!S.online) sub = 'Sin conexión · documentos guardados';
    else if (S.syncMsg) sub = S.syncMsg;
    else if (S.ultimaSync) sub = 'Al día · ' + fmtHora(S.ultimaSync);
  }
  return `${S.hayActualizacion ? `<button class="actualizar" data-a="actualizar-app">Hay una versión nueva · tocá para actualizar</button>` : ''}
  <header class="top" id="top">
    ${atras ? `<button class="btn-ic" data-a="${atras}" aria-label="Volver">‹</button>` : ''}
    <h1>${esc(titulo)}${sub ? `<span class="sub">${esc(sub)}</span>` : ''}</h1>
    ${derecha}
  </header>`;
}
function pintarEncabezado() {
  if (S.pantalla !== 'inicio') return;
  const h = document.getElementById('top');
  if (!h) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = encabezado(tituloInicio(), { derecha: botonSync() });
  h.replaceWith(tmp.querySelector('#top'));
}
const tituloInicio = () => 'Documentos' + (S.estado?.familia ? ' ' + S.estado.familia : '');
const botonSync = () => `<button class="btn-ic" data-a="sync" aria-label="Sincronizar">${S.syncing ? '…' : '⟳'}</button>`;

function barraInicio() {
  return `<nav class="barra" id="barra">
    <button class="pri" data-a="agregar">＋ Agregar</button>
    <button data-a="ir-entrada">Entrada${S.entradaCant ? `<span class="cont">${S.entradaCant}</span>` : ''}</button>
    <button data-a="ir-ajustes">Ajustes</button>
  </nav>`;
}
function pintarBarra() {
  const b = document.getElementById('barra');
  if (!b) return;
  const t = document.createElement('div'); t.innerHTML = barraInicio();
  b.replaceWith(t.firstElementChild);
}

/* ---------- Pantalla: vincular ---------- */
function pVincular() {
  const codigoHash = (location.hash.match(/codigo=([^&]+)/) || [])[1] || '';
  $app.innerHTML = `<div class="centro">
    <img class="logo" src="icon-192.png" alt="">
    <h1>Documentos Familia</h1>
    <p>Para empezar, pegá el código de vinculación que te llegó por mail.</p>
    ${esIOS && !esInstalada ? `<div class="aviso-ios"><b>Primero instalala:</b> tocá el botón Compartir de Safari → <b>Agregar a pantalla de inicio</b>. Después abrila desde el ícono y pegá el código ahí (lo que hagas en Safari no pasa a la app instalada).</div>` : ''}
    <textarea id="codigo" class="in" rows="4" placeholder="DOCFAM1:…" autocapitalize="off" autocorrect="off" spellcheck="false">${esc(decodeURIComponent(codigoHash))}</textarea>
    <div style="height:12px"></div>
    <button class="btn pri ancho" data-a="vincular">Vincular este dispositivo</button>
    <div class="version">Versión ${VERSION}</div>
  </div>`;
}

// Busca el bloque que empieza con "eyJ" (así empieza siempre el código) y lo decodifica,
// ignorando lo que haya pegado antes o después.
function extraerCodigo(texto) {
  const limpio = String(texto || '').replace(/[\u00AD\u200B-\u200D\uFEFF]/g, '');
  for (const v of [limpio, limpio.replace(/\s+/g, '')]) {
    const re = /eyJ[A-Za-z0-9_\-+/]+/g;
    let m;
    while ((m = re.exec(v))) {
      let b = m[0].replace(/-/g, '+').replace(/_/g, '/');
      if (b.length % 4 === 1) b = b.slice(0, -1);
      while (b.length % 4) b += '=';
      try {
        const t = new TextDecoder().decode(new Uint8Array(b64ToBuf(b)));
        const fin = t.indexOf('}');
        if (fin < 0) continue;
        const o = JSON.parse(t.slice(0, fin + 1));
        if (o.u && o.k) return o;
      } catch (e) { /* probar el siguiente */ }
    }
  }
  return null;
}

async function vincular() {
  // Acepta el código con o sin "DOCFAM1:", copiado de más, partido en líneas o con caracteres invisibles
  const o = extraerCodigo(document.getElementById('codigo').value);
  if (!o) { toast('No reconozco el código. Copiá el texto largo del mail y pegalo de nuevo.'); return; }
  let cfg;
  try {
    cfg = { url: o.u, clave: o.k, familia: o.f || '' };
    if (!/^https:\/\/script\.google\.com\//.test(cfg.url) || !cfg.clave) throw 0;
  } catch (e) { toast('El código no es válido'); return; }
  if (!requiereConexion()) return;

  cargando('Vinculando…');
  S.config = cfg;
  try {
    const est = await api('estado');
    await DB.put('kv', 'config', cfg);
    S.estado = est;
    await DB.put('kv', 'estado', est);
    try { await navigator.storage?.persist?.(); } catch (e) { }
    history.replaceState(null, '', location.pathname);
    cargando(false);
    go('inicio');
    if (await bioDisponible()) {
      const r = await modal({
        titulo: 'Proteger con Face ID',
        texto: 'Como hay DNI y pasaportes, te recomiendo que la app pida Face ID (o el código del teléfono) cada vez que se abre.',
        botones: [{ texto: 'Activar Face ID', valor: true, clase: 'pri' }, { texto: 'Ahora no', valor: false }],
      });
      if (r.valor) { try { await bioActivar(); toast('Face ID activado'); } catch (e) { toast('No se pudo activar Face ID'); } }
    }
    sincronizar();
  } catch (e) {
    cargando(false);
    S.config = null;
    if (e.codigo !== 'AUTH') toast('No se pudo vincular: ' + e.message);
  }
}

/* ---------- Pantalla: bloqueo ---------- */
function pBloqueo() {
  $app.innerHTML = `<div class="centro">
    <img class="logo" src="icon-192.png" alt="">
    <h1>Documentos${S.estado?.familia ? ' ' + esc(S.estado.familia) : ''}</h1>
    <p>Bloqueada</p>
    <button class="btn pri ancho" data-a="desbloquear">Desbloquear con Face ID</button>
    <div style="height:28px"></div>
    <button class="btn-link" data-a="olvide-bio" style="align-self:center">¿No funciona Face ID?</button>
  </div>`;
}

/* ---------- Pantalla: inicio ---------- */
function filaDoc(d) {
  const t = nombresTit(d);
  const v = badgeVenc(d);
  return `<button class="item" data-a="ver" data-id="${d.id}">
    <span class="ic">📄</span>
    <span class="tx"><div class="t1">${esc(d.nombre)}</div>
      <div class="t2">${v}${v && t.length ? ' ' : ''}${esc(t.join(', '))}</div></span>
    <span class="fl">›</span></button>`;
}

function pInicio() {
  const q = S.buscar.trim().toLowerCase();
  const lista = docs().filter(d => !q || d.nombre.toLowerCase().includes(q) || (d.notas || '').toLowerCase().includes(q) || nombresTit(d).join(' ').toLowerCase().includes(q) || Object.values(d.datos || {}).join(' ').toLowerCase().includes(q))
    .sort((a, b) => a.nombre.localeCompare(b.nombre, 'es'));

  const atencion = lista.filter(d => { const v = infoVenc(d); return v && v.nivel !== 'ok'; })
    .sort((a, b) => a.vencimiento.localeCompare(b.vencimiento));

  let grupos = [];
  if (S.vista === 'cat') {
    catsActivas().forEach(c => {
      const ds = lista.filter(d => d.categorias.includes(c.id));
      if (ds.length) grupos.push({ titulo: c.nombre, ds });
    });
    const sinCat = lista.filter(d => !d.categorias.some(id => catPorId(id)?.activa));
    if (sinCat.length) grupos.push({ titulo: 'Otras', ds: sinCat });
  } else {
    tits().forEach(t => {
      const ds = lista.filter(d => d.titulares.includes(t.id));
      if (ds.length) grupos.push({ titulo: t.nombre, ds });
    });
    const sinTit = lista.filter(d => !d.titulares.length);
    if (sinTit.length) grupos.push({ titulo: 'Sin titular', ds: sinTit });
  }

  $app.innerHTML = `${encabezado(tituloInicio(), { derecha: botonSync() })}
  ${!S.online ? '' : ''}
  <main>
    <input class="buscar" id="buscar" type="search" placeholder="Buscar documento…" value="${esc(S.buscar)}">
    <div class="segmento">
      <button data-a="vista" data-v="cat" class="${S.vista === 'cat' ? 'on' : ''}">Por categoría</button>
      <button data-a="vista" data-v="tit" class="${S.vista === 'tit' ? 'on' : ''}">Por titular</button>
    </div>
    ${atencion.length && !q ? `<section class="grupo atencion"><h2>⚠️ Atención</h2><div class="lista">${atencion.map(filaDoc).join('')}</div></section>` : ''}
    ${grupos.map(g => `<section class="grupo"><h2>${esc(g.titulo)}</h2><div class="lista">${g.ds.map(filaDoc).join('')}</div></section>`).join('')}
    ${!docs().length ? `<div class="vacio">Todavía no hay documentos.<br>Tocá <b>＋ Agregar</b> para cargar el primero.</div>` : ''}
    ${docs().length && !lista.length ? `<div class="vacio">No hay resultados para “${esc(S.buscar)}”.</div>` : ''}
  </main>
  ${barraInicio()}`;
}

/* ---------- Pantalla: visor ---------- */
let visorPdf = null;
async function pVisor() {
  const d = docPorId(S.params.id);
  if (!d) return go('inicio');
  const zoom = S.params.zoom || 1;
  const cs = d.categorias.map(id => catPorId(id)?.nombre).filter(Boolean);
  const ts = nombresTit(d);
  $app.innerHTML = `${encabezado(d.nombre, { atras: 'inicio', derecha: `<button class="btn-ic" data-a="pantalla-completa" aria-label="Pantalla completa">⛶</button><button class="btn-ic" data-a="compartir" data-id="${d.id}">Compartir</button>` })}
  <div class="visor" id="visor"><div class="msg">Abriendo…</div></div>
  <div class="zoom" id="zoom" style="display:none">
    <button data-a="zoom" data-z="-1" aria-label="Achicar">−</button><span>${Math.round(zoom * 100)}%</span><button data-a="zoom" data-z="1" aria-label="Agrandar">＋</button>
    <button data-a="pantalla-completa" style="font-size:14px;padding:0 12px">⛶ Pantalla completa</button>
  </div>
  <div class="info-doc">${htmlDatosVisor(d)}<div class="card">
    <div><b>Categoría:</b> ${esc(cs.join(', ') || '—')}</div>
    <div><b>Titular:</b> ${esc(ts.join(', ') || '—')}</div>
    <div><b>Vencimiento:</b> ${d.vencimiento ? fmtFecha(d.vencimiento) + ' ' + badgeVenc(d) : 'sin vencimiento'}</div>
    ${d.notas ? `<div><b>Notas:</b> ${esc(d.notas)}</div>` : ''}
    <div style="color:var(--sub);font-size:13px;margin-top:8px">Cargado por ${esc(d.cargado_por || '—')}${d.archivo_original ? ` · archivo original: ${esc(d.archivo_original)}` : ''}</div>
  </div></div>
  <nav class="barra">
    <button data-a="editar" data-id="${d.id}">Editar</button>
    <button data-a="borrar" data-id="${d.id}" style="color:var(--rojo)">Borrar</button>
  </nav>`;

  const cont = document.getElementById('visor');
  let reg = await DB.get('pdfs', d.archivo_id);
  if (!reg) {
    if (!navigator.onLine) { cont.innerHTML = `<div class="msg">Este documento todavía no se guardó en el teléfono.<br>Abrilo una vez con conexión.</div>`; return; }
    try {
      cont.innerHTML = `<div class="msg">Descargando…</div>`;
      const a = await api('archivo', { id: d.id });
      reg = { mime: a.mime, nombre: a.nombre, data: b64ToBuf(a.b64) };
      await DB.put('pdfs', a.archivo_id, reg);
    } catch (e) { cont.innerHTML = `<div class="msg">No se pudo descargar: ${esc(e.message)}</div>`; return; }
  }
  if (S.pantalla !== 'visor' || S.params.id !== d.id) return;

  if ((reg.mime || '').startsWith('image/')) {
    const url = URL.createObjectURL(new Blob([reg.data], { type: reg.mime }));
    cont.innerHTML = `<img class="pagina" src="${url}" alt="${esc(d.nombre)}" style="width:calc(${zoom * 100}% - 20px)">`;
    document.getElementById('zoom').style.display = 'flex';
    return;
  }

  try {
    visorPdf = await pdfjsLib.getDocument({ data: new Uint8Array(reg.data.slice(0)), isEvalSupported: false }).promise;
    cont.innerHTML = '';
    const ancho = Math.min(cont.clientWidth, 720) - 20;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    for (let n = 1; n <= visorPdf.numPages; n++) {
      if (S.pantalla !== 'visor' || S.params.id !== d.id) return;
      const pag = await visorPdf.getPage(n);
      const v1 = pag.getViewport({ scale: 1 });
      const escala = (ancho * zoom) / v1.width;
      const vp = pag.getViewport({ scale: escala * dpr });
      const c = document.createElement('canvas');
      c.className = 'pagina';
      c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
      c.style.width = Math.floor(vp.width / dpr) + 'px';
      c.style.height = Math.floor(vp.height / dpr) + 'px';
      cont.appendChild(c);
      await pag.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    }
    document.getElementById('zoom').style.display = 'flex';
  } catch (e) {
    cont.innerHTML = `<div class="msg">No se pudo mostrar el PDF.<br>Probá con “Compartir” para abrirlo en otra app.</div>`;
  }
}

function htmlDatosVisor(d) {
  const campos = camposDeDoc(d);
  const conValor = campos.filter(f => (d.datos || {})[f.n]);
  if (!campos.length) return '';
  if (!conValor.length) return `<div class="card"><h3>Datos</h3><div class="ayuda">Todavía no cargaste los datos. Tocá <b>Editar</b> para completarlos.</div></div>`;
  return `<div class="card datos"><h3>Datos</h3>
    ${conValor.map(f => `<button class="dato" data-a="copiar-valor" data-v="${esc(d.datos[f.n])}"><span>${esc(f.n)}</span><b>${esc(valorDato(f, d.datos[f.n]))}</b></button>`).join('')}
    <div class="ayuda">Tocá un dato para copiarlo.</div>
    <div class="fila" style="margin-top:10px">
      <button class="btn" data-a="copiar-datos" data-id="${d.id}">Copiar todo</button>
      <button class="btn pri" data-a="whatsapp-datos" data-id="${d.id}">WhatsApp</button>
    </div></div>`;
}

async function copiarTexto(t, msg) {
  try { await navigator.clipboard.writeText(t); toast(msg || 'Copiado'); }
  catch (e) {
    const ta = document.createElement('textarea'); ta.value = t; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast(msg || 'Copiado'); } catch (x) { toast('No se pudo copiar'); }
    ta.remove();
  }
}

// Pantalla completa: solo el documento, fondo blanco, con opción de girar
function rotarImagen(src, grados) {
  return new Promise(res => {
    const im = new Image();
    im.onload = () => {
      const c = document.createElement('canvas');
      const g = grados % 180 !== 0;
      c.width = g ? im.height : im.width; c.height = g ? im.width : im.height;
      const x = c.getContext('2d');
      x.translate(c.width / 2, c.height / 2); x.rotate(grados * Math.PI / 180);
      x.drawImage(im, -im.width / 2, -im.height / 2);
      res(c.toDataURL('image/jpeg', 0.92));
    };
    im.src = src;
  });
}
async function pantallaCompleta() {
  const pags = [...document.querySelectorAll('#visor .pagina')];
  if (!pags.length) { toast('Esperá a que termine de abrir'); return; }
  const originales = pags.map(p => p.tagName === 'CANVAS' ? p.toDataURL('image/jpeg', 0.92) : p.src);
  const ov = document.createElement('div');
  ov.className = 'pcompleta';
  ov.innerHTML = `<div class="pc-cont"></div><div class="pc-bar"><button data-pc="girar">⟳ Girar</button><button data-pc="cerrar">✕ Cerrar</button></div>`;
  const cont = ov.querySelector('.pc-cont');
  let giro = 0;
  const pintar = async () => {
    const srcs = giro ? await Promise.all(originales.map(o => rotarImagen(o, giro))) : originales;
    cont.innerHTML = srcs.map(s => `<img src="${s}" alt="">`).join('');
  };
  ov.addEventListener('click', async e => {
    const b = e.target.closest('[data-pc]');
    if (!b) return;
    if (b.dataset.pc === 'cerrar') { try { if (document.fullscreenElement) await document.exitFullscreen(); } catch (x) { } ov.remove(); return; }
    giro = (giro + 90) % 360; await pintar();
  });
  document.body.appendChild(ov);
  await pintar();
  try { await ov.requestFullscreen?.(); } catch (e) { }
}

async function compartir(id) {
  const d = docPorId(id);
  const reg = d && await DB.get('pdfs', d.archivo_id);
  if (!reg) { toast('El documento todavía no está guardado en el teléfono'); return; }
  const ext = (reg.nombre || '').match(/\.[A-Za-z0-9]{2,5}$/)?.[0] || '.pdf';
  const file = new File([reg.data], d.nombre.replace(/[\\/:*?"<>|]/g, '-') + ext, { type: reg.mime || 'application/pdf' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: d.nombre }); } catch (e) { /* cancelado */ }
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = file.name;
    document.body.appendChild(a); a.click(); a.remove();
  }
}

/* ---------- Pantalla: formulario (agregar / editar) ---------- */
function nuevoForm(extra = {}) {
  F = {
    modo: 'nuevo', docId: null, entrada: null, archivo: null,
    categorias: [], titulares: [], nombre: '', nombreManual: false,
    vencimiento: '', avisar: '', repetir: '', notas: '', datos: {}, intentosDNI: 0,
    ...extra,
  };
}
function formDesdeDoc(d) {
  nuevoForm({
    modo: 'editar', docId: d.id,
    categorias: d.categorias.slice(), titulares: d.titulares.slice(),
    nombre: d.nombre, nombreManual: true, vencimiento: d.vencimiento || '',
    avisar: d.avisar_meses_antes ?? '', repetir: d.repetir_cada_dias ?? '', notas: d.notas || '',
    datos: { ...(d.datos || {}) },
  });
}

function sugerirNombre() {
  const cs = cats().filter(c => F.categorias.includes(c.id));
  const pref = cs.length ? (cs[0].prefijo || cs[0].nombre) : '';
  const ts = tits().filter(t => F.titulares.includes(t.id)).map(t => t.nombre);
  return [pref, ts.join(' y ')].filter(Boolean).join(' ').trim();
}

function titularesParaForm() {
  const tipos = new Set(cats().filter(c => F.categorias.includes(c.id)).map(c => c.titular_tipo || 'Cualquiera'));
  return titsActivos().filter(t =>
    F.titulares.includes(t.id) || !tipos.size || tipos.has('Cualquiera') || tipos.has(t.tipo));
}

function pForm() {
  if (!F) return go('inicio');
  const editar = F.modo === 'editar';
  const archivoHtml = F.entrada
    ? `<div class="archivo"><span>📥</span><div class="tx"><b>${esc(F.entrada.nombre)}</b><div class="ayuda">Desde la carpeta Entrada</div></div></div>`
    : F.archivo
      ? `<div class="archivo"><span>📄</span><div class="tx"><b>${esc(F.archivo.nombre)}</b><div class="ayuda">${fmtBytes(F.archivo.bytes)}${editar ? ' · reemplaza al PDF actual' : ''}</div></div><button class="btn-link" data-a="elegir-archivo">Cambiar</button></div>`
      : editar
        ? `<div class="archivo"><span>📄</span><div class="tx">Se mantiene el PDF actual</div><button class="btn-link" data-a="elegir-archivo">Reemplazar PDF</button></div>`
        : `<button class="btn ancho" data-a="elegir-archivo" style="border:1px dashed #9FB0C0;background:#FAFBFC">📎 Elegir PDF (Archivos o Fotos)</button>`;

  const sugerido = sugerirNombre();
  $app.innerHTML = `${encabezado(editar ? 'Editar documento' : 'Agregar documento', { atras: 'cancelar-form' })}
  <main>
    <div class="card">
      <label class="lb">Archivo</label>
      ${archivoHtml}
      <input type="file" id="archivo" accept="application/pdf,image/*" hidden>
    </div>
    <div class="card">
      <label class="lb">Categoría (podés elegir varias)</label>
      <div class="chips">
        ${catsActivas().map(c => `<button class="chip ${F.categorias.includes(c.id) ? 'on' : ''}" data-a="tg-cat" data-id="${c.id}">${esc(c.nombre)}</button>`).join('')}
        <button class="chip nuevo" data-a="nueva-cat">＋ Nueva</button>
      </div>
      <label class="lb">Titular (de quién es)</label>
      <div class="chips">
        ${titularesParaForm().map(t => `<button class="chip ${F.titulares.includes(t.id) ? 'on' : ''}" data-a="tg-tit" data-id="${t.id}">${esc(t.nombre)}</button>`).join('')}
        <button class="chip nuevo" data-a="nuevo-tit">＋ Nuevo</button>
      </div>
      <label class="lb" for="f-nombre">Nombre del documento</label>
      <input class="in" id="f-nombre" value="${esc(F.nombre)}" placeholder="Ej.: Pasaporte Danny" autocapitalize="sentences">
      ${sugerido && F.nombre !== sugerido ? `<button class="btn-link" data-a="usar-sugerido">Usar “${esc(sugerido)}”</button>` : ''}
      <label class="lb" for="f-venc">Vencimiento (opcional)</label>
      <input class="in" id="f-venc" type="date" value="${esc(F.vencimiento)}">
      ${F.vencimiento ? `<button class="btn-link" data-a="sin-venc">Quitar vencimiento</button>` : ''}
    </div>
    ${htmlDatosForm()}
    <div class="card">
      <details ${F.avisar !== '' || F.repetir !== '' || F.notas ? 'open' : ''}>
        <summary>Más opciones</summary>
        <div class="ayuda" style="margin-top:8px">Avisos solo para este documento. Si los dejás vacíos, usa lo de la categoría.</div>
        <div class="fila">
          <div><label class="lb" for="f-avisar">Avisar meses antes</label><input class="in" id="f-avisar" type="number" min="0" inputmode="numeric" value="${esc(F.avisar)}"></div>
          <div><label class="lb" for="f-repetir">Repetir cada (días)</label><input class="in" id="f-repetir" type="number" min="1" inputmode="numeric" value="${esc(F.repetir)}"></div>
        </div>
        <label class="lb" for="f-notas">Notas</label>
        <textarea class="in" id="f-notas" rows="2" placeholder="Ej.: número de póliza, teléfono de asistencia…">${esc(F.notas)}</textarea>
      </details>
    </div>
    <button class="btn pri ancho" data-a="guardar-doc">${editar ? 'Guardar cambios' : 'Guardar documento'}</button>
    <div style="height:10px"></div>
    <button class="btn ancho" data-a="cancelar-form">Cancelar</button>
  </main>`;
}

function esDNI() { return cats().some(c => F.categorias.includes(c.id) && /\bdni\b/i.test(c.nombre)); }

function htmlDatosForm() {
  const campos = camposDeCats(F.categorias);
  if (!campos.length) return '';
  const lector = esDNI() ? (F.intentosDNI >= 2
    ? `<div class="ayuda" style="margin-bottom:6px">No pude leer el código de barras. Completá los datos a mano.</div>`
    : `<button class="btn ancho" data-a="leer-dni" style="margin-bottom:6px">🔎 Leer datos del código del DNI</button>
       <div class="ayuda" style="margin-bottom:6px">Lee el código de barras del PDF y completa los campos.${F.intentosDNI ? ' Primer intento sin éxito: probá una vez más.' : ''}</div>`) : '';
  return `<div class="card"><h3>Datos del documento</h3>${lector}
    ${campos.map((f, i) => `<label class="lb" for="dato-${i}">${esc(f.n)}</label>
      <input class="in" id="dato-${i}" data-campo="${esc(f.n)}" ${f.t === 'fecha' ? 'type="date"' : 'autocapitalize="characters"'} value="${esc(F.datos[f.n] || '')}">`).join('')}
    <div class="ayuda">Todos opcionales. Después los copiás o mandás por WhatsApp desde el documento.</div></div>`;
}

function leerCamposForm() {
  const v = id => document.getElementById(id)?.value ?? '';
  if (!document.getElementById('f-nombre')) return;
  F.nombre = v('f-nombre');
  F.vencimiento = v('f-venc');
  F.avisar = v('f-avisar');
  F.repetir = v('f-repetir');
  F.notas = v('f-notas');
  document.querySelectorAll('[data-campo]').forEach(el => { F.datos[el.dataset.campo] = el.value.trim(); });
}

// Vuelve a dibujar el formulario SIN releer los campos (para no pisar datos recién cargados)
function repintarForm() {
  const y = window.scrollY;
  pForm();
  window.scrollTo(0, y);
}

function reRenderForm() {
  leerCamposForm();
  if (!F.nombreManual) F.nombre = sugerirNombre();
  const y = window.scrollY;
  pForm();
  window.scrollTo(0, y);
}

async function archivoElegido(file) {
  if (!file) return;
  if (file.size > 25 * 1024 * 1024) { toast('El archivo es muy grande (máximo 25 MB)'); return; }
  leerCamposForm();
  const buf = await file.arrayBuffer();
  F.archivo = { nombre: file.name, mime: file.type || 'application/pdf', bytes: file.size, buf };
  reRenderForm();
}

async function guardarDoc() {
  leerCamposForm();
  const editar = F.modo === 'editar';
  if (!editar && !F.archivo && !F.entrada) return toast('Elegí el archivo');
  if (!F.categorias.length) return toast('Elegí al menos una categoría');
  F.nombre = F.nombre.trim();
  if (!F.nombre) return toast('Poné un nombre');
  if (!requiereConexion()) return;

  let reemplaza = '';
  const igual = docs().find(d => d.id !== F.docId && d.nombre.trim().toLowerCase() === F.nombre.toLowerCase());
  if (igual) {
    const r = await modal({
      titulo: `Ya existe “${igual.nombre}”`,
      texto: '¿Es una renovación? Si reemplaza al anterior, el viejo va a la papelera (30 días) y los avisos arrancan de nuevo con la fecha nueva.',
      botones: [
        { texto: 'Sí, reemplaza al anterior', valor: 'reemplazar', clase: 'pri' },
        { texto: 'Guardar los dos', valor: 'ambos' },
        { texto: 'Cancelar', valor: 'cancelar' },
      ],
    });
    if (r.valor === 'cancelar') return;
    if (r.valor === 'reemplazar') {
      if (editar) {
        if (!await confirmar('Confirmar', `“${igual.nombre}” va a ir a la papelera.`, 'Sí, continuar')) return;
      }
      reemplaza = igual.id;
    }
  }

  const datos = {
    nombre: F.nombre,
    categorias: F.categorias,
    titulares: F.titulares,
    vencimiento: F.vencimiento || '',
    avisar_meses_antes: F.avisar === '' ? null : Number(F.avisar),
    repetir_cada_dias: F.repetir === '' ? null : Number(F.repetir),
    notas: F.notas.trim(),
    datos: Object.fromEntries(Object.entries(F.datos).filter(([k, v]) => v)),
  };
  if (F.archivo) {
    datos.archivo_b64 = bufToB64(F.archivo.buf);
    datos.mime = F.archivo.mime;
    datos.archivo_original = F.archivo.nombre;
  }

  cargando(editar ? 'Guardando cambios…' : 'Subiendo a Drive…');
  try {
    let doc;
    if (editar) {
      doc = await api('editar', { id: F.docId, ...datos });
      if (reemplaza) await api('borrar', { id: reemplaza });
    } else {
      if (F.entrada) datos.entrada_id = F.entrada.id;
      if (reemplaza) datos.reemplaza_a = reemplaza;
      doc = await api('subir', datos);
    }
    if (F.archivo) await DB.put('pdfs', doc.archivo_id, { mime: F.archivo.mime, nombre: F.archivo.nombre, data: F.archivo.buf });
    // actualizar estado local al instante
    const lista = docs().filter(d => d.id !== doc.id && d.id !== reemplaza);
    lista.push(doc);
    S.estado.documentos = lista;
    await DB.put('kv', 'estado', S.estado);
    cargando(false);
    F = null;
    toast(editar ? 'Cambios guardados' : 'Documento guardado');
    go('visor', { id: doc.id });
    sincronizar();
  } catch (e) {
    cargando(false);
    if (e.codigo !== 'AUTH') toast('No se pudo guardar: ' + e.message);
  }
}

/* ---------- Categorías y titulares (modales) ---------- */
function htmlCategoria(c = {}) {
  const usuarios = S.estado?.usuarios || [];
  const dest = c.id ? c.destinatarios : usuarios.map(u => u.email);
  const tipo = c.titular_tipo || 'Persona';
  return `
    <label class="lb">Nombre de la categoría</label>
    <input class="in" name="nombre" value="${esc(c.nombre || '')}" placeholder="Ej.: Boarding Buquebus">
    <label class="lb">Prefijo para el nombre del documento</label>
    <input class="in" name="prefijo" value="${esc(c.prefijo || '')}" placeholder="Ej.: Boarding → “Boarding Danny”">
    <label class="lb">¿De quién son estos documentos?</label>
    <select class="in" name="titular_tipo">
      ${[...TIPOS_TITULAR, 'Cualquiera'].map(t => `<option ${t === tipo ? 'selected' : ''}>${t}</option>`).join('')}
    </select>
    <div class="fila">
      <div><label class="lb">Avisar meses antes</label><input class="in" name="avisar" type="number" min="0" inputmode="numeric" value="${esc(c.avisar_meses_antes ?? '')}" placeholder="sin aviso"></div>
      <div><label class="lb">Repetir cada (días)</label><input class="in" name="repetir" type="number" min="1" inputmode="numeric" value="${esc(c.repetir_cada_dias ?? '')}" placeholder="15"></div>
    </div>
    <label class="lb">Mandar los avisos a</label>
    ${usuarios.map(u => `<label class="check"><input type="checkbox" name="destinatarios" data-multi="1" value="${esc(u.email)}" ${dest.map(x => x.toLowerCase()).includes(u.email.toLowerCase()) ? 'checked' : ''}> ${esc(u.nombre)} <span style="color:var(--sub);font-size:13px">${esc(u.email)}</span></label>`).join('')}
    <label class="lb">Datos de cada documento (uno por renglón)</label>
    <textarea class="in" name="campos" rows="6" placeholder="N° de socio&#10;Vence (fecha)">${esc(camposATexto(c.campos))}</textarea>
    <div class="ayuda">Agregá “(fecha)” al final para que pida una fecha.</div>
    ${c.id ? `<label class="check"><input type="checkbox" name="activa" ${c.activa ? 'checked' : ''}> Categoría activa (si la desactivás, no aparece)</label>` : ''}`;
}
async function editarCategoria(c) {
  if (!requiereConexion()) return null;
  const r = await modal({
    titulo: c ? 'Editar categoría' : 'Nueva categoría',
    html: htmlCategoria(c || {}),
    botones: [{ texto: 'Guardar', valor: true, clase: 'pri', validar: x => !x.nombre.trim() && 'Poné un nombre' }, { texto: 'Cancelar', valor: false }],
  });
  if (!r.valor) return null;
  const x = r.campos;
  const datos = {
    nombre: x.nombre.trim(),
    prefijo: (x.prefijo || x.nombre).trim(),
    titular_tipo: x.titular_tipo,
    avisar_meses_antes: x.avisar === '' ? null : Number(x.avisar),
    repetir_cada_dias: x.repetir === '' ? null : Number(x.repetir),
    destinatarios: x.destinatarios || [],
    campos: textoACampos(x.campos),
  };
  if (c) { datos.id = c.id; datos.activa = !!x.activa; }
  cargando('Guardando…');
  try {
    const out = await api('guardar_categoria', datos);
    S.estado.categorias = cats().filter(k => k.id !== out.id).concat(out);
    await DB.put('kv', 'estado', S.estado);
    cargando(false);
    return out;
  } catch (e) { cargando(false); toast('No se pudo guardar: ' + e.message); return null; }
}

async function editarTitular(t) {
  if (!requiereConexion()) return null;
  const tipo = t?.tipo || 'Persona';
  const r = await modal({
    titulo: t ? 'Editar titular' : 'Nuevo titular',
    html: `<label class="lb">Nombre</label>
      <input class="in" name="nombre" value="${esc(t?.nombre || '')}" placeholder="Ej.: Uriel, Yaris AG171GB, Toby">
      <label class="lb">Tipo</label>
      <select class="in" name="tipo">${TIPOS_TITULAR.map(x => `<option ${x === tipo ? 'selected' : ''}>${x}</option>`).join('')}</select>
      ${t ? `<label class="check"><input type="checkbox" name="activo" ${t.activo ? 'checked' : ''}> Activo (si lo desactivás, no se ofrece al cargar)</label>` : ''}`,
    botones: [{ texto: 'Guardar', valor: true, clase: 'pri', validar: x => !x.nombre.trim() && 'Poné un nombre' }, { texto: 'Cancelar', valor: false }],
  });
  if (!r.valor) return null;
  const datos = { nombre: r.campos.nombre.trim(), tipo: r.campos.tipo };
  if (t) { datos.id = t.id; datos.activo = !!r.campos.activo; }
  cargando('Guardando…');
  try {
    const out = await api('guardar_titular', datos);
    S.estado.titulares = tits().filter(k => k.id !== out.id).concat(out);
    await DB.put('kv', 'estado', S.estado);
    cargando(false);
    return out;
  } catch (e) { cargando(false); toast('No se pudo guardar: ' + e.message); return null; }
}

/* ---------- Pantalla: ajustes ---------- */
async function pAjustes() {
  const bioOk = await bioDisponible();
  let espacio = '';
  try {
    const e = await navigator.storage?.estimate?.();
    if (e) espacio = fmtBytes(e.usage || 0);
  } catch (e) { }
  const descAviso = c => c.avisar_meses_antes == null ? 'sin aviso'
    : `avisa ${c.avisar_meses_antes} ${c.avisar_meses_antes === 1 ? 'mes' : 'meses'} antes, cada ${c.repetir_cada_dias ?? 15} días`;
  $app.innerHTML = `${encabezado('Ajustes', { atras: 'inicio' })}
  <main>
    <section class="grupo"><h2>Categorías</h2><div class="lista">
      ${cats().map(c => `<button class="item" data-a="ed-cat" data-id="${c.id}"><span class="tx"><div class="t1" style="${c.activa ? '' : 'color:var(--sub)'}">${esc(c.nombre)}${c.activa ? '' : ' (inactiva)'}</div><div class="t2">${esc(descAviso(c))} · ${esc(c.titular_tipo || '')}</div></span><span class="fl">›</span></button>`).join('')}
      <button class="item" data-a="nueva-cat-aj"><span class="tx"><div class="t1" style="color:var(--pri)">＋ Nueva categoría</div></span></button>
    </div></section>

    <section class="grupo"><h2>Titulares</h2><div class="lista">
      ${tits().map(t => `<button class="item" data-a="ed-tit" data-id="${t.id}"><span class="tx"><div class="t1" style="${t.activo ? '' : 'color:var(--sub)'}">${esc(t.nombre)}${t.activo ? '' : ' (inactivo)'}</div><div class="t2">${esc(t.tipo)}</div></span><span class="fl">›</span></button>`).join('')}
      <button class="item" data-a="nuevo-tit-aj"><span class="tx"><div class="t1" style="color:var(--pri)">＋ Nuevo titular</div></span></button>
    </div></section>

    <section class="grupo"><h2>Papelera</h2><div class="lista">
      <button class="item" data-a="ir-papelera"><span class="tx"><div class="t1">Documentos borrados</div><div class="t2">Se pueden recuperar durante 30 días</div></span><span class="fl">›</span></button>
    </div></section>

    <section class="grupo"><h2>Este dispositivo</h2><div class="lista">
      ${bioOk ? `<button class="item" data-a="tg-bio"><span class="tx"><div class="t1">Bloqueo con Face ID</div><div class="t2">${bioActivo() ? 'Activado' : 'Desactivado'}</div></span><span class="badge ${bioActivo() ? 'b-ambar' : 'b-gris'}">${bioActivo() ? 'Desactivar' : 'Activar'}</span></button>` : ''}
      <button class="item" data-a="sync"><span class="tx"><div class="t1">Sincronizar ahora</div><div class="t2">${S.ultimaSync ? 'Última: ' + S.ultimaSync.toLocaleString('es-AR') : 'Nunca'}${espacio ? ' · ' + espacio + ' guardados' : ''}</div></span></button>
      <button class="item" data-a="desvincular"><span class="tx"><div class="t1" style="color:var(--rojo)">Desvincular este dispositivo</div><div class="t2">Borra los documentos guardados en este teléfono (no los de Drive)</div></span></button>
    </div></section>

    <div class="version">Documentos Familia ${esc(S.estado?.familia || '')} · ${esc(S.estado?.usuario?.nombre || '')}<br>App ${VERSION} · Motor ${esc(S.estado?.version_motor || '—')}</div>
  </main>`;
}

/* ---------- Pantalla: entrada ---------- */
async function pEntrada() {
  $app.innerHTML = `${encabezado('Entrada', { atras: 'inicio' })}
  <main><div class="ayuda" style="margin:0 4px 10px">PDF que llegaron a la carpeta <b>Entrada</b> de Drive (desde la PC o el Atajo del iPhone). Clasificalos para que aparezcan en la app.</div>
  <div id="lista-entrada"><div class="vacio">Cargando…</div></div></main>`;
  const cont = document.getElementById('lista-entrada');
  if (!navigator.onLine) { cont.innerHTML = `<div class="vacio">Necesitás conexión para ver la Entrada.</div>`; return; }
  try {
    const l = await api('entrada');
    S.entradaCant = l.length;
    if (S.pantalla !== 'entrada') return;
    cont.innerHTML = l.length ? `<div class="lista">${l.map(f => `<div class="item" style="flex-wrap:wrap">
        <span class="ic">📥</span>
        <span class="tx"><div class="t1">${esc(f.nombre)}</div><div class="t2">${fmtBytes(f.bytes)} · ${new Date(f.fecha).toLocaleString('es-AR')}</div></span>
        <div style="display:flex;gap:8px;width:100%;padding-left:48px">
          <button class="btn pri" style="flex:1;padding:9px" data-a="clasificar" data-id="${esc(f.id)}" data-nombre="${esc(f.nombre)}">Clasificar</button>
          <button class="btn" style="padding:9px 14px" data-a="descartar" data-id="${esc(f.id)}" data-nombre="${esc(f.nombre)}">Descartar</button>
        </div></div>`).join('')}</div>`
      : `<div class="vacio">No hay nada en Entrada.</div>`;
  } catch (e) { cont.innerHTML = `<div class="vacio">No se pudo leer la Entrada: ${esc(e.message)}</div>`; }
}

/* ---------- Pantalla: papelera ---------- */
async function pPapelera() {
  $app.innerHTML = `${encabezado('Papelera', { atras: 'ir-ajustes' })}
  <main><div id="lista-pap"><div class="vacio">Cargando…</div></div></main>`;
  const cont = document.getElementById('lista-pap');
  if (!navigator.onLine) { cont.innerHTML = `<div class="vacio">Necesitás conexión para ver la papelera.</div>`; return; }
  try {
    const l = await api('papelera');
    if (S.pantalla !== 'papelera') return;
    cont.innerHTML = l.length ? `<div class="lista">${l.sort((a, b) => b.borrado.localeCompare(a.borrado)).map(d => {
      const quedan = 30 - Math.floor((Date.now() - new Date(d.borrado)) / 86400000);
      return `<div class="item"><span class="ic">🗑️</span>
        <span class="tx"><div class="t1">${esc(d.nombre)}</div><div class="t2">Borrado el ${new Date(d.borrado).toLocaleDateString('es-AR')} · quedan ${quedan} días</div></span>
        <button class="btn" style="padding:8px 12px" data-a="restaurar" data-id="${d.id}">Restaurar</button></div>`;
    }).join('')}</div>` : `<div class="vacio">La papelera está vacía.</div>`;
  } catch (e) { cont.innerHTML = `<div class="vacio">No se pudo leer la papelera: ${esc(e.message)}</div>`; }
}


/* ---------------- Lector del código de barras del DNI (PDF417) ---------------- */
let zxingCarga = null;
function cargarZXing() {
  if (window.ZXing) return Promise.resolve();
  if (!zxingCarga) zxingCarga = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = './zxing.min.js';
    sc.onload = res;
    sc.onerror = () => { zxingCarga = null; rej(new Error('No se pudo cargar el lector')); };
    document.head.appendChild(sc);
  });
  return zxingCarga;
}

async function imagenesParaLeer(buf, mime, intento) {
  const out = [];
  const lado = intento === 0 ? 2200 : 3400;   // segundo intento: más resolución
  if ((mime || '').startsWith('image/')) {
    const bmp = await createImageBitmap(new Blob([buf], { type: mime }));
    const k = Math.min(1, lado / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    out.push(c);
    return out;
  }
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(buf.slice(0)), isEvalSupported: false }).promise;
  for (let n = 1; n <= Math.min(pdf.numPages, 3); n++) {
    const pag = await pdf.getPage(n);
    const v1 = pag.getViewport({ scale: 1 });
    const vp = pag.getViewport({ scale: lado / Math.max(v1.width, v1.height) });
    const c = document.createElement('canvas');
    c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    await pag.render({ canvasContext: ctx, viewport: vp }).promise;
    out.push(c);
  }
  return out;
}

function rotarCanvas(c, grados) {
  const r = document.createElement('canvas');
  const g = grados % 180 !== 0;
  r.width = g ? c.height : c.width; r.height = g ? c.width : c.height;
  const x = r.getContext('2d');
  x.translate(r.width / 2, r.height / 2); x.rotate(grados * Math.PI / 180);
  x.drawImage(c, -c.width / 2, -c.height / 2);
  return r;
}

function leerPDF417(canvas) {
  const ZX = window.ZXing;
  const hints = new Map();
  hints.set(ZX.DecodeHintType.POSSIBLE_FORMATS, [ZX.BarcodeFormat.PDF_417]);
  hints.set(ZX.DecodeHintType.TRY_HARDER, true);
  const lector = new ZX.PDF417Reader();
  for (const g of [0, 90, 270]) {
    const c = g ? rotarCanvas(canvas, g) : canvas;
    try {
      const bmp = new ZX.BinaryBitmap(new ZX.HybridBinarizer(new ZX.HTMLCanvasElementLuminanceSource(c)));
      const r = lector.decode(bmp, hints);
      if (r && r.getText()) return r.getText();
    } catch (e) { /* no encontrado en esta orientación */ }
  }
  return null;
}

function cuilCalculado(dni, prefijo) {
  const num = String(prefijo) + String(dni).padStart(8, '0');
  const mult = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  const suma = mult.reduce((a, m, i) => a + m * Number(num[i]), 0);
  let dv = 11 - (suma % 11);
  if (dv === 11) dv = 0;
  return dv;
}
function armarCUIL(dni, sexo, campo) {
  if (!/^\d{7,8}$/.test(dni)) return '';
  // Si el código trae prefijo + dígito (ej. "204"), y es coherente, se usa
  if (/^\d{3}$/.test(campo || '') && ['20', '23', '24', '27'].includes(campo.slice(0, 2)) && cuilCalculado(dni, campo.slice(0, 2)) === Number(campo[2])) {
    return `${campo.slice(0, 2)}-${dni}-${campo[2]}`;
  }
  let pre = sexo === 'F' ? '27' : '20';
  let dv = cuilCalculado(dni, pre);
  if (dv === 10) { pre = '23'; dv = sexo === 'F' ? 4 : 9; }
  return `${pre}-${dni}-${dv}`;
}

// Interpreta el texto del código del DNI argentino (formato nuevo y viejo)
function parsearDNI(txt) {
  const p = String(txt).split('@').map(x => x.trim());
  const fecha = x => { const m = (x || '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
  const sexo = x => ({ M: 'Masculino', F: 'Femenino', X: 'X' }[x] || x || '');
  // Nuevo (desde 2012): trámite@apellido@nombres@sexo@dni@ejemplar@nacimiento@emisión@...
  if (p.length >= 8 && /^\d{8,}$/.test(p[0]) && /^\d{7,8}$/.test(p[4])) {
    return {
      'N° de trámite': p[0], 'Apellido': p[1], 'Nombres': p[2], 'Sexo': sexo(p[3]),
      'N° de DNI': p[4], 'Ejemplar': p[5], 'Nacimiento': fecha(p[6]), 'Emisión': fecha(p[7]),
      'CUIL': armarCUIL(p[4], p[3], p[8]),
    };
  }
  // Viejo: @dni@ejemplar@?@apellido@nombres@nacionalidad@nacimiento@sexo@emisión@trámite@...
  if (p[0] === '' && /^\d{7,8}$/.test(p[1])) {
    return {
      'N° de DNI': p[1], 'Ejemplar': p[2], 'Apellido': p[4], 'Nombres': p[5], 'Nacionalidad': p[6],
      'Nacimiento': fecha(p[7]), 'Sexo': sexo(p[8]), 'Emisión': fecha(p[9]), 'N° de trámite': p[10] || '',
      'CUIL': armarCUIL(p[1], p[8], ''),
    };
  }
  return null;
}

async function archivoDelForm() {
  if (F.archivo) return { buf: F.archivo.buf, mime: F.archivo.mime };
  if (F.modo === 'editar') {
    const d = docPorId(F.docId);
    const reg = d && await DB.get('pdfs', d.archivo_id);
    if (reg) return { buf: reg.data, mime: reg.mime };
  }
  if (F.entrada) {
    if (!F.entradaBuf) {
      const a = await api('entrada_archivo', { id: F.entrada.id });
      F.entradaBuf = { buf: b64ToBuf(a.b64), mime: a.mime };
    }
    return F.entradaBuf;
  }
  return null;
}

async function leerDNI() {
  leerCamposForm();
  cargando('Buscando el código de barras…');
  let datos = null;
  try {
    const arch = await archivoDelForm();
    if (!arch) { cargando(false); toast('Primero elegí el archivo'); return; }
    await cargarZXing();
    const imgs = await imagenesParaLeer(arch.buf, arch.mime, F.intentosDNI);
    for (const c of imgs) {
      const txt = leerPDF417(c);
      if (txt) { datos = parsearDNI(txt); if (datos) break; }
    }
  } catch (e) { /* se trata como no leído */ }
  cargando(false);
  if (!F) return;
  if (datos) {
    Object.entries(datos).forEach(([k, v]) => { if (v) F.datos[k] = v; });
    F.intentosDNI = 0;
    repintarForm();
    toast('Datos leídos del código. Revisalos antes de guardar.');
  } else {
    F.intentosDNI++;
    repintarForm();
    toast(F.intentosDNI >= 2 ? 'No pude leerlo. Completá los datos a mano.' : 'No pude leer el código. Probá una vez más.');
  }
}

/* ---------------- Acciones (clicks) ---------------- */
const ACC = {
  'vincular': vincular,
  'desbloquear': desbloquear,
  async 'olvide-bio'() {
    const r = await modal({
      titulo: '¿No funciona Face ID?',
      texto: 'Podés desvincular este dispositivo: se borran los documentos guardados en el teléfono (en Drive quedan todos) y después lo volvés a vincular con tu código.',
      botones: [{ texto: 'Desvincular este dispositivo', valor: true, clase: 'peligro' }, { texto: 'Cancelar', valor: false }],
    });
    if (!r.valor) return;
    if (!await confirmar('¿Seguro?', 'Vas a necesitar el código de vinculación para volver a entrar.', 'Sí, desvincular', 'peligro')) return;
    await borrarTodoLocal(); S.config = null; S.estado = null; S.bloqueado = false; go('vincular');
  },
  'inicio'() { go('inicio'); },
  'sync'() { sincronizar(true); },
  'vista'(el) { S.vista = el.dataset.v; localStorage.setItem('vista', S.vista); render(); },
  'ver'(el) { go('visor', { id: el.dataset.id }); },
  'zoom'(el) {
    const pasos = [0.75, 1, 1.5, 2, 3];
    let i = pasos.indexOf(S.params.zoom || 1);
    i = Math.max(0, Math.min(pasos.length - 1, i + Number(el.dataset.z)));
    S.params.zoom = pasos[i];
    const y = window.scrollY; render(); window.scrollTo(0, y);
  },
  'compartir'(el) { compartir(el.dataset.id); },
  'pantalla-completa'() { pantallaCompleta(); },
  'copiar-valor'(el) { copiarTexto(el.dataset.v, 'Copiado: ' + el.dataset.v); },
  'copiar-datos'(el) { copiarTexto(textoDatos(docPorId(el.dataset.id)), 'Datos copiados'); },
  'whatsapp-datos'(el) { window.open('https://wa.me/?text=' + encodeURIComponent(textoDatos(docPorId(el.dataset.id))), '_blank'); },
  'leer-dni': leerDNI,
  'agregar'() {
    if (!requiereConexion()) return;
    nuevoForm(); go('form');
  },
  'editar'(el) {
    if (!requiereConexion()) return;
    formDesdeDoc(docPorId(el.dataset.id)); go('form');
  },
  async 'borrar'(el) {
    const d = docPorId(el.dataset.id);
    if (!requiereConexion()) return;
    if (!await confirmar(`¿Borrar “${d.nombre}”?`, 'Se va a sacar de la app en todos los teléfonos.', 'Borrar', 'peligro')) return;
    if (!await confirmar('Segunda confirmación', `“${d.nombre}” va a la papelera de Drive. Se puede recuperar durante 30 días desde Ajustes → Papelera.`, 'Sí, borrar', 'peligro')) return;
    cargando('Borrando…');
    try {
      await api('borrar', { id: d.id });
      S.estado.documentos = docs().filter(x => x.id !== d.id);
      await DB.put('kv', 'estado', S.estado);
      cargando(false); toast('Enviado a la papelera');
      go('inicio'); sincronizar();
    } catch (e) { cargando(false); toast('No se pudo borrar: ' + e.message); }
  },
  'elegir-archivo'() { document.getElementById('archivo').click(); },
  'tg-cat'(el) {
    leerCamposForm();
    const id = el.dataset.id;
    F.categorias = F.categorias.includes(id) ? F.categorias.filter(x => x !== id) : F.categorias.concat(id);
    reRenderForm();
  },
  'tg-tit'(el) {
    leerCamposForm();
    const id = el.dataset.id;
    F.titulares = F.titulares.includes(id) ? F.titulares.filter(x => x !== id) : F.titulares.concat(id);
    reRenderForm();
  },
  async 'nueva-cat'() {
    leerCamposForm();
    const c = await editarCategoria(null);
    if (c) F.categorias.push(c.id);
    reRenderForm();
  },
  async 'nuevo-tit'() {
    leerCamposForm();
    const t = await editarTitular(null);
    if (t) F.titulares.push(t.id);
    reRenderForm();
  },
  'usar-sugerido'() { leerCamposForm(); F.nombre = sugerirNombre(); F.nombreManual = false; reRenderForm(); },
  'sin-venc'() { leerCamposForm(); F.vencimiento = ''; reRenderForm(); },
  'guardar-doc': guardarDoc,
  'cancelar-form'() {
    const volver = F?.modo === 'editar' ? ['visor', { id: F.docId }] : (F?.entrada ? ['entrada', {}] : ['inicio', {}]);
    F = null; go(...volver);
  },
  'ir-ajustes'() { go('ajustes'); },
  'ir-entrada'() { go('entrada'); },
  'ir-papelera'() { go('papelera'); },
  async 'ed-cat'(el) { if (await editarCategoria(catPorId(el.dataset.id))) render(); },
  async 'nueva-cat-aj'() { if (await editarCategoria(null)) render(); },
  async 'ed-tit'(el) { if (await editarTitular(titPorId(el.dataset.id))) render(); },
  async 'nuevo-tit-aj'() { if (await editarTitular(null)) render(); },
  async 'tg-bio'() {
    if (bioActivo()) {
      if (!await confirmar('Desactivar Face ID', 'La app se va a abrir sin pedir Face ID en este teléfono.', 'Desactivar', 'peligro')) return;
      localStorage.removeItem('bio'); toast('Face ID desactivado');
    } else {
      try { await bioActivar(); toast('Face ID activado'); } catch (e) { toast('No se pudo activar Face ID'); }
    }
    render();
  },
  async 'desvincular'() {
    if (!await confirmar('Desvincular este dispositivo', 'Se borran los documentos guardados en este teléfono. En Drive quedan todos.', 'Desvincular', 'peligro')) return;
    if (!await confirmar('Segunda confirmación', 'Para volver a usar la app vas a necesitar el código de vinculación.', 'Sí, desvincular', 'peligro')) return;
    await borrarTodoLocal(); S.config = null; S.estado = null; go('vincular');
  },
  'clasificar'(el) {
    if (!requiereConexion()) return;
    nuevoForm({ entrada: { id: el.dataset.id, nombre: el.dataset.nombre } });
    go('form');
  },
  async 'descartar'(el) {
    if (!await confirmar(`¿Descartar “${el.dataset.nombre}”?`, 'Va a la papelera de Drive (30 días).', 'Descartar', 'peligro')) return;
    cargando('Descartando…');
    try { await api('entrada_descartar', { id: el.dataset.id }); cargando(false); render(); }
    catch (e) { cargando(false); toast('No se pudo descartar: ' + e.message); }
  },
  async 'restaurar'(el) {
    cargando('Restaurando…');
    try {
      const d = await api('restaurar', { id: el.dataset.id });
      S.estado.documentos = docs().filter(x => x.id !== d.id).concat(d);
      await DB.put('kv', 'estado', S.estado);
      cargando(false); toast('Documento restaurado');
      render(); sincronizar();
    } catch (e) { cargando(false); toast('No se pudo restaurar: ' + e.message); }
  },
  'actualizar-app'() {
    S.pidioActualizar = true;
    navigator.serviceWorker?.getRegistration().then(r => r?.waiting?.postMessage('actualizar'));
  },
};

document.addEventListener('click', e => {
  const el = e.target.closest('[data-a]');
  if (!el || el.closest('.velo')) return;
  const fn = ACC[el.dataset.a];
  if (fn) { e.preventDefault(); fn(el); }
});
document.addEventListener('input', e => {
  if (e.target.id === 'buscar') {
    S.buscar = e.target.value;
    const pos = e.target.selectionStart;
    pInicio();
    const b = document.getElementById('buscar'); b.focus(); try { b.setSelectionRange(pos, pos); } catch (x) { }
  }
  if (e.target.id === 'f-nombre' && F) { F.nombreManual = true; F.nombre = e.target.value; }
});
document.addEventListener('change', e => {
  if (e.target.id === 'archivo') archivoElegido(e.target.files[0]);
  if (e.target.id === 'f-venc' && F) { leerCamposForm(); reRenderForm(); }
});

window.addEventListener('online', () => { S.online = true; if (S.config && !S.bloqueado) { render(); sincronizar(); } });
window.addEventListener('offline', () => { S.online = false; if (S.config && !S.bloqueado && S.pantalla === 'inicio') render(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { S.ocultoDesde = Date.now(); return; }
  if (!S.config) return;
  if (bioActivo() && S.ocultoDesde && Date.now() - S.ocultoDesde > BLOQUEO_TRAS_MS) { bloquear(); return; }
  if (!S.bloqueado && (!S.ultimaSync || Date.now() - S.ultimaSync > RESYNC_TRAS_MS)) sincronizar();
});

/* ---------------- Actualizaciones de la app ---------------- */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(reg => {
    const avisar = () => { S.hayActualizacion = true; if (S.config && !S.bloqueado && S.pantalla === 'inicio') render(); };
    if (reg.waiting && navigator.serviceWorker.controller) avisar();
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      nw?.addEventListener('statechange', () => { if (nw.state === 'installed' && navigator.serviceWorker.controller) avisar(); });
    });
    setInterval(() => reg.update().catch(() => { }), 60 * 60 * 1000);
  }).catch(() => { });
  // Recargar solo cuando el usuario pidió actualizar (no en la primera instalación)
  let recargando = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (S.pidioActualizar && !recargando) { recargando = true; location.reload(); }
  });
}

/* ---------------- Arranque ---------------- */
(async function iniciar() {
  try {
    S.config = await DB.get('kv', 'config') || null;
    S.estado = await DB.get('kv', 'estado') || null;
    const u = await DB.get('kv', 'ultimaSync');
    S.ultimaSync = u ? new Date(u) : null;
  } catch (e) { /* base vacía */ }

  if (!S.config) return go('vincular');
  if (bioActivo()) { S.bloqueado = true; S.pantallaPrevia = 'inicio'; go('bloqueo'); return; }
  go('inicio');
  sincronizar();
})();
