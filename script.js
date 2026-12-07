(() => {
  'use strict';

  /* ==================== 1. API CLIENT (Google Apps Script) ==================== */
  const CFG_KEY = 'crm_web_cloud_cfg';
  const QUEUE_KEY = 'crm_web_offline_queue';
  const DASH_KEY = 'crm_web_dash';
  const CAMPANA_KEY = 'crm_web_campana_cfg';
  const URL_RE = /^https:\/\/script\.google(usercontent)?\.com\//i;
  const TIMEOUT_MS = 60000;
  const CHUNK = 150;
  const RETRYABLE = new Set(['NETWORK', 'TIMEOUT', 'BUSY']);

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const cleanUrl = (u) => String(u || '').trim();
  const cleanUser = (u) => String(u || '').trim().replace(/\s+/g, ' ');

  function apiErr(code, message) { const e = new Error(message || code); e.code = code; return e; }

  let busy = 0;
  const busyListeners = new Set();
  const setBusy = (d) => { busy = Math.max(0, busy + d); busyListeners.forEach((fn) => { try { fn(busy); } catch (_) {} }); };

  const API = {
    get busy() { return busy; },
    onBusy(fn) { busyListeners.add(fn); return () => busyListeners.delete(fn); },
    getConfig() {
      try {
        const c = JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
        return { url: cleanUrl(c.url), token: String(c.token || '').trim(), user: cleanUser(c.user), scope: c.scope === 'all' ? 'all' : 'mine' };
      } catch (_) { return { url: '', token: '', user: '', scope: 'mine' }; }
    },
    setConfig(patch) {
      const prev = this.getConfig();
      const next = {
        url: patch.url !== undefined ? cleanUrl(patch.url) : prev.url,
        token: patch.token !== undefined ? String(patch.token).trim() : prev.token,
        user: patch.user !== undefined ? cleanUser(patch.user) : prev.user,
        scope: patch.scope !== undefined ? (patch.scope === 'all' ? 'all' : 'mine') : prev.scope
      };
      localStorage.setItem(CFG_KEY, JSON.stringify(next));
      return next;
    },
    isConfigured(c) { return !!c && URL_RE.test(c.url) && c.token.length >= 16 && c.user.length >= 2; },
    async call(action, payload = {}, { cfgOverride, retries = 2 } = {}) {
      const cfg = cfgOverride || this.getConfig();
      if (!this.isConfigured(cfg)) throw apiErr('NO_CONFIG', 'Configura tu URL, Token y Nombre de asesor.');
      const body = JSON.stringify({ scope: cfg.scope, ...payload, action, token: cfg.token, user: cfg.user });
      setBusy(1);
      try {
        for (let attempt = 0; ; attempt++) {
          const ac = new AbortController();
          const to = setTimeout(() => ac.abort(), TIMEOUT_MS);
          let res, text;
          try {
            res = await fetch(cfg.url, {
              method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
              body, redirect: 'follow', cache: 'no-store', signal: ac.signal
            });
            text = await res.text();
          } catch (err) {
            clearTimeout(to);
            const e = err && err.name === 'AbortError'
              ? apiErr('TIMEOUT', 'Google Sheets tardó demasiado en responder.')
              : apiErr('NETWORK', 'Sin conexión con Google Sheets. Revisa tu internet.');
            if (attempt < retries) { await sleep(700 * (attempt + 1)); continue; }
            throw e;
          }
          clearTimeout(to);
          let data;
          try { data = JSON.parse(text); }
          catch (_) {
            const hint = /accounts\.google\.com|ServiceLogin/i.test(text)
              ? ' El script no está publicado con acceso «Cualquier persona».'
              : /<!DOCTYPE|<html/i.test(text) ? ' URL incorrecta (404 o error HTML). Revisa que termine en /exec.' : '';
            throw apiErr('BAD_RESPONSE', `Respuesta inesperada del servidor (HTTP ${res.status}).${hint}`);
          }
          if (!data || data.ok !== true) {
            const e = apiErr((data && data.code) || 'SERVER', (data && data.error) || 'Error en Google Sheets.');
            if (RETRYABLE.has(e.code) && attempt < retries) { await sleep(800 * (attempt + 1)); continue; }
            throw e;
          }
          return data;
        }
      } finally { setBusy(-1); }
    },
    check(cfg) { return this.call('check', {}, { cfgOverride: cfg, retries: 1 }); },
    list({ since = '', scope } = {}) { return this.call('list', since ? { since, ...(scope ? { scope } : {}) } : (scope ? { scope } : {})); },
    patch(id, fields, manual, baseVersion) { return this.call('patch', { id, fields, ...(manual ? { manual } : {}), ...(baseVersion ? { baseVersion } : {}) }); },
    removeMine() { return this.call('remove', { mine: true, confirm: 'BORRAR' }, { retries: 0 }); },
    deleteOne(id) { return this.call('deleteOne', { id }, { retries: 0 }); },
    async importRecords(records, onProgress) {
      const list = Array.isArray(records) ? records : [];
      let added = 0, filled = 0, kept = 0;
      for (let i = 0; i < list.length; i += CHUNK) {
        const part = list.slice(i, i + CHUNK);
        const r = await this.call('import', { records: part });
        added += r.added || 0; filled += r.filled || 0; kept += r.kept || 0;
        if (onProgress) onProgress(Math.min(list.length, i + part.length), list.length);
      }
      return { ok: true, added, filled, kept };
    }
  };

  /* ==================== 2. UTILIDADES & CONSTANTES ==================== */
  const $ = (id) => document.getElementById(id);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  };
  const fold = (s) => (s || '').toString().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const norm = (s) => fold(s).toLowerCase().trim();
  const EMPTY = '—';
  const SIN_DATOS = 'Sin datos';
  const MESES_ES = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const DIAL_FORMAT = (num) => num.replace(/\D/g, '').replace(/^51(?=\d{9}$)/, '');
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const cleanDni = (v) => String(v || '').replace(/\D/g, '').slice(0, 12);

  /* ===== PARÁMETROS EDITABLES DE CAMPAÑA (SINCRONIZADOS CON WHATSAPP) ===== */
  const EXAMEN_URL = 'https://virtual.autonoma.edu.pe/Admision/PostulanteInscripcion/Login.aspx';
  const CAMPUS_URL = 'https://virtual.autonoma.edu.pe/Campus/Login.aspx';

  const CAMPANA_DEFAULTS = {
    inscripcion: 'S/ 50',
    matricula: 'S/ 100.00',
    pension: 'el 31 de diciembre'
  };

  function getCampanaCfg() {
    try {
      const saved = JSON.parse(localStorage.getItem(CAMPANA_KEY) || '{}');
      return {
        inscripcion: String(saved.inscripcion || '').trim() || CAMPANA_DEFAULTS.inscripcion,
        matricula: String(saved.matricula || '').trim() || CAMPANA_DEFAULTS.matricula,
        pension: String(saved.pension || '').trim() || CAMPANA_DEFAULTS.pension
      };
    } catch (_) {
      return { ...CAMPANA_DEFAULTS };
    }
  }

  let campanaCfg = getCampanaCfg();

  function renderCampanaFooter() {
    const span = $('campana');
    if (span) {
      span.textContent = `Tarifas WA: Inscripción ${campanaCfg.inscripcion} · Matrícula ${campanaCfg.matricula} · 1ra pensión hasta ${campanaCfg.pension}`;
    }
  }

  const MODALIDADES_DUALES = [
    'EGRESADO INSTITUTO',
    'CONVENIO INSTITUTOS',
    'SEGUNDA CARRERA',
    'TRASLADO EXTERNO',
    'UNIVERSIDADES NO LICENCIADAS'
  ];

  const REQUISITOS_MODALIDAD = {
    'EXAMEN PREFERENTE': {
      etiqueta: 'Examen Preferente',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Certificado de estudios secundarios o constancia de logros de aprendizaje.\n\n' +
        '📌 El certificado debe estar firmado por el director/a del colegio y mostrar los 5 años de estudios.\n\n' +
        '🔗 Constancia de logros gratuita: https://constancia.minedu.gob.pe/'
    },
    'TU PRIMERA OPCIÓN': {
      etiqueta: 'TPO – Tu Primera Opción',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Certificado de estudios secundarios o constancia de logros de aprendizaje.\n\n' +
        '📌 El certificado debe estar firmado por el director/a del colegio y mostrar los 5 años de estudios.\n\n' +
        '🔗 Constancia de logros gratuita: https://constancia.minedu.gob.pe/'
    },
    'EGRESADO INSTITUTO__CON': {
      etiqueta: 'Egresado de Instituto – Con convalidación',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Copia autenticada del título o constancia de egresado firmada por la autoridad.\n' +
        '✅ Certificado de estudios con creditaje.\n' +
        '✅ Constancia de primera matrícula.\n' +
        '✅ Sílabos simples.\n\n' +
        '📌 Si aún no tienes el certificado con creditaje, puedes presentar inicialmente el récord de notas oficial y con creditaje.'
    },
    'EGRESADO INSTITUTO__SIN': {
      etiqueta: 'Egresado de Instituto – Sin convalidación',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Copia autenticada del título o constancia de egresado firmada por la autoridad.\n' +
        '✅ Realizar la Declaración Jurada de renuncia a la convalidación desde el Campus Virtual.\n\n' +
        '📌 Para acceder a la escala con beneficio económico, debes presentar como mínimo la copia autenticada del título o constancia de egresado.'
    },
    'CONVENIO INSTITUTOS__SIN': {
      etiqueta: 'Egresado de Instituto con Convenio – Sin convalidación',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Copia autenticada del título o constancia de egresado firmada por la autoridad.\n' +
        '✅ Realizar la Declaración Jurada de renuncia a la convalidación desde el Campus Virtual.\n\n' +
        '📌 Recuerda que el convenio del instituto debe estar vigente.'
    },
    'CONVENIO INSTITUTOS__CON': {
      etiqueta: 'Egresado de Instituto con Convenio – Con convalidación',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Copia autenticada del título o constancia de egresado firmada por la autoridad.\n' +
        '✅ Certificado de estudios con creditaje.\n' +
        '✅ Constancia de primera matrícula.\n\n' +
        '📌 Si aún no tienes el certificado con creditaje, puedes presentar inicialmente el récord de notas oficial y con creditaje.'
    },
    'SEGUNDA CARRERA__SIN': {
      etiqueta: 'Segunda Carrera Universitaria – Sin convalidación',
      bloque:
        '✅ Constancia de inscripción en el Registro Nacional de Grados y Títulos de SUNEDU.\n\n' +
        '📌 Cuando corresponda, deberás realizar la renuncia a la convalidación desde el Campus Virtual.'
    },
    'SEGUNDA CARRERA__CON': {
      etiqueta: 'Segunda Carrera Universitaria – Con convalidación',
      bloque:
        '✅ Constancia de inscripción en el Registro Nacional de Grados y Títulos de SUNEDU.\n' +
        '✅ Certificado de estudios con creditaje.\n' +
        '✅ Sílabos simples.\n\n' +
        '📌 Si aún no tienes el certificado con creditaje, puede evaluarse inicialmente el récord de notas oficial y con creditaje.'
    },
    'TRASLADO EXTERNO__SIN': {
      etiqueta: 'Traslado Externo – SIN convalidación',
      bloque:
        '✅ Certificado de estudios que acredite 72 créditos aprobados.\n' +
        '✅ Constancia de no baja o sanción disciplinaria.'
    },
    'TRASLADO EXTERNO__CON': {
      etiqueta: 'Traslado Externo – CON convalidación',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Acreditar 72 créditos aprobados.\n' +
        '✅ Certificado de estudios con creditaje.\n' +
        '✅ Constancia de primera matrícula.\n' +
        '✅ Sílabos simples.\n' +
        '✅ Constancia de no baja disciplinaria.\n\n' +
        '📌 Si aún no tienes el certificado con creditaje, puede evaluarse inicialmente el récord de notas oficial y con creditaje.'
    },
    'UNIVERSIDADES NO LICENCIADAS__SIN': {
      etiqueta: 'Universidad No Licenciada – SIN convalidación',
      bloque:
        '✅ Certificado de estudios.'
    },
    'UNIVERSIDADES NO LICENCIADAS__CON': {
      etiqueta: 'Universidad No Licenciada – CON convalidación',
      bloque:
        '✅ DNI por ambas caras.\n' +
        '✅ Certificado de estudios con creditaje.\n' +
        '✅ Constancia de primera matrícula.\n' +
        '✅ Sílabos simples.\n\n' +
        '📌 Si aún no tienes el certificado con creditaje, puede evaluarse inicialmente el récord de notas oficial y con creditaje.'
    }
  };

  function armarMensajeDocumentos(p, tipoConvForzado) {
    const mod = String(p.modalidadIngreso || '').toUpperCase().trim();
    const conv = tipoConvForzado || String(p.convalidacion || '').toUpperCase().trim();
    let info = null;

    if (MODALIDADES_DUALES.includes(mod)) {
      const sufijo = conv === 'CON' ? '__CON' : '__SIN';
      info = REQUISITOS_MODALIDAD[mod + sufijo];
    } else if (REQUISITOS_MODALIDAD[mod]) {
      info = REQUISITOS_MODALIDAD[mod];
    } else {
      info = {
        etiqueta: p.modalidadIngreso || 'tu modalidad de ingreso',
        bloque:
          '✅ DNI por ambas caras.\n' +
          '✅ Certificado de estudios secundarios o constancia de logros de aprendizaje.\n\n' +
          '📌 El certificado debe estar firmado por el director/a del colegio y mostrar los 5 años de estudios.\n\n' +
          '🔗 Constancia de logros gratuita: https://constancia.minedu.gob.pe/'
      };
    }

    return `¡Excelente, ${primerNombre(p) || 'felicidades'}! 🎉 Felicidades por dar este paso. Ahora que ya realizaste tu pago, el siguiente paso es la *Carga de Documentos* (${info.etiqueta}) para formalizar tu matrícula.\n\nPara que tu horario se genere correctamente, debes subir los siguientes documentos a tu Portal del Estudiante:\n\n${info.bloque}\n\n🔗 Link del Portal: ${CAMPUS_URL}\nIngresa con tus credenciales\n\n*Recuerda que el descuento en la primera pensión tienes plazo para pagarlo hasta ${campanaCfg.pension}.*`;
  }

  const PHONE_PATH = 'M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z';
  const ICONS = {
    phone: `<path d="${PHONE_PATH}"/>`,
    wa: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>' +
      `<g transform="translate(7.6 7.6) scale(.38)" stroke-width="3.8"><path d="${PHONE_PATH}"/></g>`,
    copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>',
    sync: '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    clipboard: '<path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/>',
    card: '<rect x="1" y="4" width="22" height="16" rx="2"/><line x1="1" y1="10" x2="23" y2="10"/>',
    award: '<circle cx="12" cy="8" r="7"/><polyline points="8.21 13.89 7 23 12 20 17 23 15.79 13.88"/>',
    checkCircle: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
    bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
    filter: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
    trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>',
    database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
    search: '<circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>',
    tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/>'
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  function icon(name, size = 16) {
    const s = document.createElementNS(SVG_NS, 'svg');
    s.setAttribute('width', size); s.setAttribute('height', size); s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[name];
    return s;
  }
  function iconBtn(tag, name, cls, title) {
    const b = el(tag, 'ibtn ' + (cls || ''));
    if (tag === 'button') b.type = 'button';
    b.title = title; b.setAttribute('aria-label', title);
    b.append(icon(name));
    return b;
  }

  const PARTICULAS = new Set(['DE', 'DEL', 'LA', 'LAS', 'LOS', 'SAN', 'SANTA', 'VAN', 'VON', 'DA', 'DI', 'DO', 'DOS']);
  function primerNombre(p) {
    const t = String(p.nombres || '').trim().split(/\s+/).filter(Boolean);
    if (!t.length) return '';
    let i = 0;
    const apellido = () => { while (i < t.length - 1 && PARTICULAS.has(fold(t[i]).toUpperCase())) i++; i++; };
    apellido(); apellido();
    const n = t[i] || t[t.length - 1];
    return n.charAt(0).toUpperCase() + n.slice(1).toLowerCase();
  }
  const hola = (p) => { const n = primerNombre(p); return n ? `Hola ${n}` : 'Hola'; };

  function docsPendientes(p) {
    const out = [];
    if (docBadge(p.dniEstado) === 'b-bad') out.push('tu DNI');
    if (docBadge(p.certificadoEstado) === 'b-bad') out.push('tu certificado de estudios');
    return out;
  }

  const WA_PLANTILLAS = [
    {
      id: 'inscripcion',
      titulo: () => `Cobro de inscripción ${campanaCfg.inscripcion} (Día 1, 2, 3 y 4+)`,
      detalle: 'Directo al pago con DNI automático según los días transcurridos',
      texto: (p) => {
        const vig = vigenciaRegistro(p);
        const dias = vig ? vig.diasTranscurridos : 0;
        const asesor = ((cloud.cfg && cloud.cfg.user) || 'Miguel').split(' ')[0];
        const dniTxt = cleanDni(p.numeroDni);

        // DÍA 1 (Directo al pago con DNI automático)
        if (dias === 0) {
          return `Ya quedó habilitado tu código con tu número de DNI (${dniTxt}) para que puedas realizar el pago de tu inscripción (${campanaCfg.inscripcion}) desde tu app bancaria. Me envías la captura por aquí apenas lo realices para validar tu cupo.`;
        }

        // DÍA 2 (Seguimiento de pago)
        if (dias === 1) {
          return `${hola(p)}, ¿cómo estás? Te escribo para confirmar si ya pudiste realizar el pago de tu inscripción (${campanaCfg.inscripcion}) con tu DNI${dniTxt ? ` (${dniTxt})` : ''} o si tuviste algún inconveniente con el aplicativo. Avísame para registrarlo en el sistema y asegurar tu vacante.`;
        }

        // DÍA 3 (Cierre de pago hoy)
        if (dias === 2) {
          return `${hola(p)}, ¿qué tal? Te escribo un mensaje rápido porque hoy cerramos los registros con tarifa promocional de ${campanaCfg.inscripcion} y tu código DNI${dniTxt ? ` (${dniTxt})` : ''} sigue activo para pagar en línea. ¿Lo realizas hoy para dejarte inscrito de una vez?`;
        }

        // DÍA 4+ (Recuperables - cerrar pago)
        return `${hola(p)}, te saluda ${asesor} de la Autónoma 👋 Vi que quedó pendiente el pago de tu inscripción (${campanaCfg.inscripcion}) con tu DNI${dniTxt ? ` (${dniTxt})` : ''}. Cuéntame, ¿lo vas a realizar esta semana para reactivar tu vacante con la tarifa promocional?`;
      }
    },
    {
      id: 'examen',
      titulo: () => 'Examen Preferente 100% Virtual (Día 1, 2, 3 y 4+)',
      detalle: 'Para Postulantes · incluye enlace y aviso de credenciales enviadas',
      texto: (p) => {
        const segEx = seguimientoExamen(p);
        const dias = segEx ? segEx.diasTranscurridos : 0;
        const asesor = ((cloud.cfg && cloud.cfg.user) || 'Miguel').split(' ')[0];

        if (dias === 0) {
          return `${hola(p)}, ¡felicitaciones por tu inscripción en la Autónoma! 🎉 Ya tienes habilitado tu Examen Preferente 100% virtual. Es súper sencillo y no te toma mucho tiempo.\n\nIngresa aquí con las credenciales que te enviamos a tu correo o WhatsApp:\n${EXAMEN_URL}\n\nMe avisas apenas lo rindas para confirmar tu ingreso.`;
        }

        if (dias === 1) {
          return `${hola(p)}, ¿cómo estás? Te escribo para saber si ya pudiste rendir tu Examen Preferente 100% virtual. Recuerda que es súper sencillo, desde tu celular o PC, y no te toma mucho tiempo.\n\nIngresa aquí con las credenciales que te enviamos a tu correo o WhatsApp:\n${EXAMEN_URL}\n\n¿Lo rindes hoy?`;
        }

        if (dias === 2) {
          return `${hola(p)}, ¿qué tal? Te escribo un mensaje rápido porque hoy cerramos el bloque de evaluaciones de esta semana y aún figura pendiente tu Examen Preferente 100% virtual (es súper sencillo y rápido).\n\nIngresa aquí con las credenciales que te enviamos a tu correo o WhatsApp para completarlo hoy:\n${EXAMEN_URL}`;
        }

        return `${hola(p)}, te saluda ${asesor} de la Autónoma 👋 Vi que ya completaste tu inscripción, pero aún quedó pendiente tu Examen Preferente 100% virtual para obtener tu constancia de ingreso. Es súper sencillo y rápido.\n\nIngresa aquí con las credenciales que te enviamos a tu correo o WhatsApp:\n${EXAMEN_URL}\n\n¿Lo realizas hoy?`;
      }
    },
    {
      id: 'matricula',
      titulo: () => `Pago de matrícula ${campanaCfg.matricula} (Día 1, 2, 3 y 4+)`,
      detalle: 'Para Ingresantes · directo al pago con DNI automático',
      texto: (p) => {
        const segMat = seguimientoMatricula(p);
        const dias = segMat ? segMat.diasTranscurridos : 0;
        const asesor = ((cloud.cfg && cloud.cfg.user) || 'Miguel').split(' ')[0];
        const dniTxt = cleanDni(p.numeroDni);

        if (dias === 0) {
          return `¡Listo, ${primerNombre(p) || 'hola'}! 🎉 Acabo de activar tu matrícula promocional a solo *${campanaCfg.matricula}*. Realiza el pago desde tu app bancaria de la misma manera que hiciste con tu inscripción${dniTxt ? ` con tu número de DNI (${dniTxt})` : ''}.\n\nMe envías la captura por aquí apenas lo realices para validar tu cupo.`;
        }

        if (dias === 1) {
          return `${hola(p)}, ¿cómo estás? Te escribo para confirmar si ya pudiste realizar el pago de tu matrícula promocional de *${campanaCfg.matricula}*${dniTxt ? ` con tu DNI (${dniTxt})` : ''} o si tuviste algún inconveniente con el aplicativo bancario. Avísame para validarlo y asegurar tu vacante.`;
        }

        if (dias === 2) {
          return `${hola(p)}, ¿qué tal? Te escribo un mensaje rápido porque hoy cerramos los registros con tarifa promocional de matrícula a *${campanaCfg.matricula}* y tu código${dniTxt ? ` DNI (${dniTxt})` : ''} sigue activo para pagar desde tu app bancaria. ¿Lo realizas hoy para dejar lista tu matrícula?`;
        }

        return `${hola(p)}, te saluda ${asesor} de la Autónoma 👋 Vi que ya aprobaste tu evaluación y solo quedó pendiente el pago de tu matrícula promocional de *${campanaCfg.matricula}*${dniTxt ? ` con tu DNI (${dniTxt})` : ''}. Cuéntame, ¿lo realizas hoy para asegurar tu vacante e inicio de clases?`;
      }
    },
    {
      id: 'documentos',
      titulo: () => 'Carga de Documentos (según Modalidad de Ingreso)',
      detalle: 'Para Matriculados · requisitos exactos + link Portal + plazo 1ra pensión',
      texto: (p) => {
        const mod = String(p.modalidadIngreso || '').toUpperCase().trim();
        const conv = String(p.convalidacion || '').toUpperCase().trim();
        if (MODALIDADES_DUALES.includes(mod) && !conv) {
          return armarMensajeDocumentos(p, 'CON');
        }
        return armarMensajeDocumentos(p);
      }
    },
    {
      id: 'documentos_sin',
      soloSiDualSinDefinir: true,
      titulo: () => 'Carga de Documentos – SIN Convalidación',
      detalle: 'Variante alternativa sin convalidación para esta modalidad',
      texto: (p) => armarMensajeDocumentos(p, 'SIN')
    },
    {
      id: 'pension',
      titulo: () => `Pago de 1ra pensión (hasta ${campanaCfg.pension})`,
      detalle: 'Recordatorio con descuento',
      texto: (p) => `${hola(p)}, te escribo del área de Admisión de la Universidad Autónoma 😊\n\n¡Felicitaciones por tu matrícula! Te recuerdo que tu 1ra pensión se puede pagar con descuento si la realizas dentro del plazo establecido (${campanaCfg.pension}), así empiezas tus clases con todo al día.\n\n¿Te comparto los medios de pago o te ayudo con alguna duda? Cuenta conmigo para lo que necesites.`
    }
  ];

  function waNumber(p) {
    const raw = String(telefonoDe(p) || '');
    if (!raw || raw === SIN_DATOS) return '';
    const nums = raw.split(/[,;/]|\sy\s/i).map((x) => {
      let d = x.replace(/\D/g, '');
      if (d.length === 11 && d.startsWith('51')) d = d.slice(2);
      return d;
    }).filter((d) => d.length === 9);
    const n = nums.find((d) => d[0] === '9');
    return n ? '51' + n : '';
  }

  function normalizePhones(raw) {
    const parts = String(raw || '').split(/[,;/]|\sy\s/i).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) return '';
    const out = [];
    for (const part of parts) {
      let d = part.replace(/\D/g, '');
      if (d.length === 11 && d.startsWith('51')) d = d.slice(2);
      if (d.length < 6 || d.length > 15) return '';
      out.push(d);
    }
    return out.join(', ');
  }

  /* ==================== 3. ESTADO DEL CRM ==================== */
  let prospects = [];
  let compromisosHora = {};
  let dashCfg = { meta: 0 };
  let compromisos = {};
  let activeKpi = '';
  let globalQuery = '';
  let sort = { key: 'fecha', dir: -1 };
  let activeDrawerId = null;
  const filters = {};

  const telefonoDe = (p) => p.telefono || p.celular || '';
  const RANK = { Registrado: 0, Inscrito: 1, Postulante: 2, Ingresante: 3, Matriculado: 4 };

  function esRecuperable(p) { return !!p.recuperable; }

  function nivel(p) {
    if (p.estado && RANK[p.estado] !== undefined) return p.estado;
    if (p.matricula) return 'Matriculado';
    if (p.ingresante) return 'Ingresante';
    if (p.postulante) return 'Postulante';
    if (p.pagoInscripcion) return 'Inscrito';
    return 'Registrado';
  }
  function docBadge(s) {
    const t = norm(s);
    if (!t) return 'b-na';
    if (t.includes('no aprob') || t.includes('pend') || t.includes('falta')) return 'b-bad';
    if (t.includes('por admision')) return 'b-warn';
    if (t.includes('aprob')) return 'b-ok';
    return 'b-na';
  }
  const fechaISO = (s) => {
    s = String(s || '');
    const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    const m2 = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m2) return `${m2[1]}-${m2[2].padStart(2, '0')}-${m2[3].padStart(2, '0')}`;
    return '';
  };

  const CARRERAS_POR_SEDE_MODALIDAD = {
    'LIMA NORTE': {
      PRESENCIAL: ['ADMINISTRACIÓN DE EMPRESAS','CONTABILIDAD','ADMINISTRACIÓN Y MARKETING','DERECHO','ADMINISTRACIÓN Y NEGOCIOS INTERNACIONALES','ADMINISTRACIÓN Y NEGOCIOS DIGITALES','INGENIERÍA DE SISTEMAS','INGENIERÍA DE SOFTWARE','CONTABILIDAD TRIBUTARIA EMPRESARIAL','ADMINISTRACIÓN DE SERVICIOS DE LA SALUD','INGENIERÍA EN INTELIGENCIA ARTIFICIAL','INGENIERÍA EN CIBERSEGURIDAD','CIENCIAS DE LA COMUNICACIÓN','DISEÑO GRÁFICO DIGITAL Y PUBLICITARIO','INGENIERÍA INDUSTRIAL','INGENIERÍA MECATRÓNICA','ARQUITECTURA','PSICOLOGÍA','ENFERMERÍA','FARMACIA Y BIOQUÍMICA','NUTRICIÓN Y DIETÉTICA','TECNOLOGÍA MÉDICA EN OPTOMETRÍA','OBSTETRICIA','INGENIERÍA CIVIL','TERAPIA FÍSICA Y REHABILITACIÓN','EDUCACIÓN INICIAL','EDUCACIÓN PRIMARIA','EDUCACIÓN FÍSICA Y GESTIÓN DEL DEPORTE'],
      SEMIPRESENCIAL: ['ADMINISTRACIÓN DE EMPRESAS','ADMINISTRACIÓN Y MARKETING','ADMINISTRACIÓN Y NEGOCIOS INTERNACIONALES','CONTABILIDAD','DISEÑO GRÁFICO DIGITAL Y PUBLICITARIO','DERECHO','INGENIERÍA DE SISTEMAS','INGENIERÍA DE SOFTWARE','CIENCIAS DE LA COMUNICACIÓN','ARQUITECTURA','INGENIERÍA INDUSTRIAL','INGENIERÍA CIVIL','PSICOLOGÍA','NUTRICIÓN Y DIETÉTICA','TECNOLOGÍA MÉDICA EN OPTOMETRÍA','EDUCACIÓN INICIAL','EDUCACIÓN PRIMARIA'],
      'A DISTANCIA': []
    },
    'LIMA SUR': {
      PRESENCIAL: ['ADMINISTRACIÓN DE EMPRESAS','ADMINISTRACIÓN DE SERVICIOS DE LA SALUD','ADMINISTRACIÓN Y MARKETING','ADMINISTRACIÓN Y NEGOCIOS INTERNACIONALES','ADMINISTRACIÓN Y FINANZAS','DERECHO','CONTABILIDAD','ADMINISTRACIÓN Y NEGOCIOS DIGITALES','CONTABILIDAD TRIBUTARIA EMPRESARIAL','INGENIERÍA DE SISTEMAS','INGENIERÍA DE SOFTWARE','INGENIERÍA EN INTELIGENCIA ARTIFICIAL','INGENIERÍA EN CIBERSEGURIDAD','CIENCIAS DE LA COMUNICACIÓN','DISEÑO GRÁFICO DIGITAL Y PUBLICITARIO','PSICOLOGÍA','ENFERMERÍA','FARMACIA Y BIOQUÍMICA','OBSTETRICIA','NUTRICIÓN Y DIETÉTICA','TECNOLOGÍA MÉDICA EN OPTOMETRÍA','ARQUITECTURA','TERAPIA FÍSICA Y REHABILITACIÓN','TECNOLOGÍA MÉDICA EN LABORATORIO CLÍNICO Y ANATOMÍA PATOLÓGICA','INGENIERÍA CIVIL','INGENIERÍA INDUSTRIAL','INGENIERÍA MECATRÓNICA','INGENIERÍA AMBIENTAL','INGENIERÍA BIOMÉDICA','EDUCACIÓN INICIAL','EDUCACIÓN PRIMARIA','EDUCACIÓN FÍSICA Y GESTIÓN DEL DEPORTE'],
      SEMIPRESENCIAL: ['ADMINISTRACIÓN DE EMPRESAS','DERECHO','ADMINISTRACIÓN Y MARKETING','ADMINISTRACIÓN Y NEGOCIOS INTERNACIONALES','ADMINISTRACIÓN Y FINANZAS','CONTABILIDAD','INGENIERÍA DE SISTEMAS','INGENIERÍA DE SOFTWARE','DISEÑO GRÁFICO DIGITAL Y PUBLICITARIO','INGENIERÍA BIOMÉDICA','CIENCIAS DE LA COMUNICACIÓN','ARQUITECTURA','INGENIERÍA CIVIL','INGENIERÍA INDUSTRIAL','INGENIERÍA MECATRÓNICA','NUTRICIÓN Y DIETÉTICA','PSICOLOGÍA','TECNOLOGÍA MÉDICA EN OPTOMETRÍA','INGENIERÍA AMBIENTAL','EDUCACIÓN INICIAL','EDUCACIÓN PRIMARIA'],
      'A DISTANCIA': ['ADMINISTRACIÓN DE EMPRESAS','ADMINISTRACIÓN DE SERVICIOS DE LA SALUD','ADMINISTRACIÓN Y MARKETING','DERECHO','ADMINISTRACIÓN Y FINANZAS','INGENIERÍA DE SISTEMAS','ADMINISTRACIÓN Y NEGOCIOS INTERNACIONALES','CONTABILIDAD','INGENIERÍA DE SOFTWARE','INGENIERÍA INDUSTRIAL','ADMINISTRACIÓN Y NEGOCIOS DIGITALES','INGENIERÍA EN INTELIGENCIA ARTIFICIAL','INGENIERÍA EN CIBERSEGURIDAD','CONTABILIDAD TRIBUTARIA EMPRESARIAL','EDUCACIÓN INICIAL','PSICOLOGÍA','EDUCACIÓN PRIMARIA','EDUCACIÓN FÍSICA Y GESTIÓN DEL DEPORTE']
    },
    'DISTANCIA': {
      'A DISTANCIA': ['ADMINISTRACIÓN DE EMPRESAS','ADMINISTRACIÓN DE SERVICIOS DE LA SALUD','ADMINISTRACIÓN Y MARKETING','DERECHO','ADMINISTRACIÓN Y FINANZAS','INGENIERÍA DE SISTEMAS','ADMINISTRACIÓN Y NEGOCIOS INTERNACIONALES','CONTABILIDAD','INGENIERÍA DE SOFTWARE','INGENIERÍA INDUSTRIAL','ADMINISTRACIÓN Y NEGOCIOS DIGITALES','INGENIERÍA EN INTELIGENCIA ARTIFICIAL','INGENIERÍA EN CIBERSEGURIDAD','CONTABILIDAD TRIBUTARIA EMPRESARIAL','EDUCACIÓN INICIAL','PSICOLOGÍA','EDUCACIÓN PRIMARIA','EDUCACIÓN FÍSICA Y GESTIÓN DEL DEPORTE']
    }
  };
  const MODALIDADES_INGRESO = [
    'CARRERAS NO AUTORIZADAS', 'CONVENIO INSTITUTOS', 'DEPORTISTA CALIFICADO (SIN CONVALIDACIÓN)',
    'DISCAPACITADO (SIN CONVALIDACIÓN)', 'EGRESADO INSTITUTO', 'EXAMEN DE ADMISIÓN',
    'EXAMEN PREFERENTE', 'PREMIO DE EXCELENCIA (1ER. PUESTO)', 'PREMIO DE EXCELENCIA (2DO. PUESTO)',
    'SEGUNDA CARRERA', 'TERCIO SUPERIOR', 'TRASLADO EXTERNO', 'TU PRIMERA OPCIÓN', 'UNIVERSIDADES NO LICENCIADAS'
  ];

  function carrerasPara(sede, modEst) {
    const s = String(sede || '').toUpperCase();
    const m = String(modEst || '').toUpperCase();
    const porSede = CARRERAS_POR_SEDE_MODALIDAD[s];
    if (!porSede) return todasLasCarreras();
    return porSede[m] || todasLasCarreras();
  }
  function todasLasCarreras() {
    const todas = new Set();
    Object.values(CARRERAS_POR_SEDE_MODALIDAD).forEach(porModalidad => {
      Object.values(porModalidad).forEach(carreras => carreras.forEach(c => todas.add(c)));
    });
    return Array.from(todas).sort();
  }
  const pad = (n) => String(n).padStart(2, '0');
  const hoyISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const parseISO = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
  const fmtFecha = (iso) => (iso ? iso.split('-').reverse().join('/') : '');
  const FECHA_OK = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && v >= '2020-01-01' && v <= '2100-12-31';
  const fc = (p) => compromisos[p.id] || '';

  /* ===== REGLA 1: VIGENCIA DE 3 DÍAS PARA PAGO DE INSCRIPCIÓN ===== */
  const DIAS_VIGENCIA = 3;
  const autoMovedRecIds = new Set();
  const notifiedVigKeys = new Set();

  function vigenciaRegistro(p) {
    const est = nivel(p);
    if (!['Registrado', 'Inscrito'].includes(est) || p.postulante || p.ingresante || p.matricula) {
      return null;
    }
    const iso = fechaISO(p.fechaRegistro);
    if (!iso) return null;
    const dias = Math.round((parseISO(hoyISO()) - parseISO(iso)) / 86400000);
    if (dias < 0) return null;

    if (dias >= DIAS_VIGENCIA) {
      return { estado: 'vencido', diasTranscurridos: dias, texto: `Plazo 3d vencido (${dias}d)` };
    }
    if (dias === DIAS_VIGENCIA - 1) {
      return { estado: 'hoy', diasTranscurridos: dias, restantes: 0, texto: '¡Vence HOY! (Día 3/3)' };
    }
    const restantes = (DIAS_VIGENCIA - 1) - dias;
    return {
      estado: 'vigente',
      diasTranscurridos: dias,
      restantes,
      texto: `Día ${dias + 1}/3 · ${restantes === 1 ? 'Vence mañana' : `Quedan ${restantes}d`}`
    };
  }

  /* ===== REGLA 2: SEGUIMIENTO 3 DÍAS PARA EXAMEN PREFERENTE (POSTULANTES) ===== */
  function seguimientoExamen(p) {
    const est = nivel(p);
    if (est !== 'Postulante' || p.ingresante || p.matricula) {
      return null;
    }
    const iso = fechaISO(p.fechaRegistro);
    if (!iso) return null;
    const dias = Math.round((parseISO(hoyISO()) - parseISO(iso)) / 86400000);
    if (dias < 0) return null;

    if (dias >= DIAS_VIGENCIA) {
      return { estado: 'pendiente', diasTranscurridos: dias, texto: `Examen pendiente (${dias}d)` };
    }
    if (dias === DIAS_VIGENCIA - 1) {
      return { estado: 'hoy', diasTranscurridos: dias, restantes: 0, texto: 'Examen · Día 3/3 (Revivir chat)' };
    }
    const restantes = (DIAS_VIGENCIA - 1) - dias;
    return {
      estado: 'vigente',
      diasTranscurridos: dias,
      restantes,
      texto: `Examen · Día ${dias + 1}/3`
    };
  }

  /* ===== REGLA 3: SEGUIMIENTO 3 DÍAS PARA PAGO DE MATRÍCULA (INGRESANTES) ===== */
  function seguimientoMatricula(p) {
    const est = nivel(p);
    if (est !== 'Ingresante' || p.matricula) {
      return null;
    }
    const iso = fechaISO(p.fechaRegistro);
    if (!iso) return null;
    const dias = Math.round((parseISO(hoyISO()) - parseISO(iso)) / 86400000);
    if (dias < 0) return null;

    if (dias >= DIAS_VIGENCIA) {
      return { estado: 'pendiente', diasTranscurridos: dias, texto: `Matrícula pendiente (${dias}d)` };
    }
    if (dias === DIAS_VIGENCIA - 1) {
      return { estado: 'hoy', diasTranscurridos: dias, restantes: 0, texto: 'Matrícula · Día 3/3 (Cierre)' };
    }
    return {
      estado: 'vigente',
      diasTranscurridos: dias,
      texto: `Matrícula · Día ${dias + 1}/3`
    };
  }

  async function procesarVencimientos3Dias() {
    if (cloud.loading) return;
    const recienVencidos = [];
    const vencenHoy = [];

    for (const p of prospects) {
      const vig = vigenciaRegistro(p);
      if (!vig) continue;

      if (vig.estado === 'hoy') {
        vencenHoy.push(p);
      } else if (vig.estado === 'vencido') {
        if (!p.recuperable && !autoMovedRecIds.has(p.id)) {
          autoMovedRecIds.add(p.id);
          p.recuperable = true;
          const now = new Date();
          const stamp = `${pad(now.getDate())}/${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
          const autoNota = `[${stamp} - Sistema]: Plazo de 3 días vencido sin inscripción → movido a Recuperables`;
          p.notas = p.notas ? `${autoNota} | ${p.notas}` : autoNota;
          recienVencidos.push(p);

          if (!cloud.demo && API.isConfigured(cloud.cfg)) {
            cloudPatch(p.id, { recuperable: true, notas: p.notas }, { recuperable: true }).catch(() => {});
          }
        }
      }
    }

    if (recienVencidos.length > 0) render(true);
    renderAlertCenter(vencenHoy);

    const alertKey = `${hoyISO()}_${recienVencidos.map((x) => x.id).join(',')}_${vencenHoy.map((x) => x.id).join(',')}`;
    if ((recienVencidos.length > 0 || vencenHoy.length > 0) && !notifiedVigKeys.has(alertKey)) {
      notifiedVigKeys.add(alertKey);
      playDing();
      const partes = [];
      if (recienVencidos.length) partes.push(`${recienVencidos.length} vencido(s) pasaron a Recuperables`);
      if (vencenHoy.length) partes.push(`${vencenHoy.length} vence(n) HOY (día 3/3)`);
      snack(`🔔 Alerta de Vigencia: ${partes.join(' · ')}`, 7500);

      if ('Notification' in window) {
        if (Notification.permission === 'default') Notification.requestPermission();
        if (Notification.permission === 'granted') {
          new Notification('CRM Admisión · Alerta de Vigencia (3 días)', { body: partes.join('\n') });
        }
      }
    }
  }

  function renderAlertCenter(vencenHoy = []) {
    const box = $('alertCenter');
    if (!box) return;

    const todosVencidosSinInscripcion = prospects.filter((p) => {
      const v = vigenciaRegistro(p);
      return v && v.estado === 'vencido';
    });

    const postulantesExamen = prospects.filter((p) => !esRecuperable(p) && !!seguimientoExamen(p));

    if (!todosVencidosSinInscripcion.length && !vencenHoy.length && !postulantesExamen.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }

    box.hidden = false;
    box.innerHTML = '';

    const head = el('div', 'alert-center-head');
    const title = el('div', 'alert-center-title');
    title.append(
      el('span', 'alert-pulse-dot'),
      document.createTextNode(
        `Seguimiento activo: ${vencenHoy.length} pago(s) vencen hoy · ${todosVencidosSinInscripcion.length} en Recuperables · ${postulantesExamen.length} postulante(s) por rendir examen`
      )
    );

    const actions = el('div', 'acts');
    actions.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';

    if (postulantesExamen.length > 0) {
      const btnGoEx = el('button', 'btn small', activeKpi === 'Postulante' ? 'Viendo Postulantes' : `Ver Postulantes (${postulantesExamen.length})`);
      btnGoEx.type = 'button';
      btnGoEx.addEventListener('click', () => {
        if (activeKpi !== 'Postulante') toggleKpiFilter('Postulante');
      });
      actions.append(btnGoEx);
    }

    if (todosVencidosSinInscripcion.length > 0) {
      const btnGoRec = el('button', 'btn small primary', activeKpi === 'Recuperables' ? 'Viendo Recuperables' : `Ir a Recuperables (${todosVencidosSinInscripcion.length})`);
      btnGoRec.type = 'button';
      btnGoRec.addEventListener('click', () => {
        if (activeKpi !== 'Recuperables') toggleKpiFilter('Recuperables');
      });
      actions.append(btnGoRec);
    }

    const btnDismiss = el('button', 'btn small ghost', 'Ocultar aviso');
    btnDismiss.type = 'button';
    btnDismiss.addEventListener('click', () => { box.hidden = true; });
    actions.append(btnDismiss);

    head.append(title, actions);
    box.append(head);

    const list = el('div', 'alert-center-list');

    vencenHoy.slice(0, 4).forEach((p) => {
      const chip = el('div', 'alert-chip warn');
      chip.style.cursor = 'pointer';
      chip.append(
        el('span', 'tag-exp', 'PAGO VENCE HOY (Día 3/3)'),
        el('b', '', p.nombres),
        document.createTextNode(telefonoDe(p) ? ` · ${telefonoDe(p)}` : '')
      );
      chip.addEventListener('click', () => openDrawer(p.id));
      list.append(chip);
    });

    postulantesExamen.slice(0, 4).forEach((p) => {
      const sEx = seguimientoExamen(p);
      const chip = el('div', 'alert-chip warn');
      chip.style.cursor = 'pointer';
      chip.append(
        el('span', 'tag-exp', sEx.texto),
        el('b', '', p.nombres),
        document.createTextNode(telefonoDe(p) ? ` · ${telefonoDe(p)}` : '')
      );
      chip.addEventListener('click', () => openDrawer(p.id));
      list.append(chip);
    });

    todosVencidosSinInscripcion.slice(0, 4).forEach((p) => {
      const v = vigenciaRegistro(p);
      const chip = el('div', 'alert-chip');
      chip.style.cursor = 'pointer';
      chip.append(
        el('span', 'tag-exp', `Vencido (${v.diasTranscurridos}d) → Recuperable`),
        el('b', '', p.nombres),
        document.createTextNode(telefonoDe(p) ? ` · ${telefonoDe(p)}` : '')
      );
      chip.addEventListener('click', () => openDrawer(p.id));
      list.append(chip);
    });

    box.append(list);
  }

  function cobro(p) {
    const f = fc(p);
    if (!f || f > hoyISO()) return null;
    const tipo = ['Registrado', 'Inscrito'].includes(nivel(p)) ? 'INSCRIPCIÓN' : !p.matricula ? 'MATRÍCULA' : null;
    return tipo ? { tipo, dias: Math.round((parseISO(hoyISO()) - parseISO(f)) / 86400000) } : null;
  }
  const cobroTxt = (c) => `${c.dias > 0 ? 'Vencido' : 'Hoy'} · cobrar ${c.tipo === 'INSCRIPCIÓN' ? 'inscripción' : 'matrícula'}`;

  /* ===== DEFINICIÓN DE COLUMNAS COMPACTAS ===== */
  const COLS = [
    {
      key: 'nombre',
      label: 'Alumno',
      kind: 'text',
      val: (p) => `${p.nombres || ''} ${p.numeroDni || ''}`,
      sortVal: (p) => p.nombres || '',
      cls: 'name'
    },
    {
      key: 'telefono',
      label: 'Contacto',
      kind: 'text',
      val: (p) => telefonoDe(p),
      cls: 'phone'
    },
    {
      key: 'carrera',
      label: 'Carrera y Sede',
      kind: 'select',
      val: (p) => p.carrera || EMPTY,
      options: () => [...new Set(prospects.map((p) => p.carrera).filter(Boolean))].sort()
    },
    {
      key: 'estado',
      label: 'Estado Actual',
      kind: 'select',
      val: (p) => nivel(p),
      sortVal: (p) => RANK[nivel(p)] ?? 0,
      options: ['Registrado', 'Inscrito', 'Postulante', 'Ingresante', 'Matriculado']
    },
    {
      key: 'alerta',
      label: 'Alerta / Seguimiento 3d',
      kind: 'select',
      alert: true,
      val: (p) => {
        const c = cobro(p);
        if (c) return cobroTxt(c);
        const v = vigenciaRegistro(p);
        if (v) return v.texto;
        const sEx = seguimientoExamen(p);
        if (sEx) return sEx.texto;
        return EMPTY;
      },
      sortVal: (p) => {
        const c = cobro(p);
        if (c) return c.tipo === 'INSCRIPCIÓN' ? 10 : 9;
        const v = vigenciaRegistro(p);
        if (v) return v.estado === 'vencido' ? 8 : v.estado === 'hoy' ? 7 : 5;
        const sEx = seguimientoExamen(p);
        if (sEx) return sEx.estado === 'hoy' ? 6 : 4;
        return 0;
      }
    },
    {
      key: 'fcomp',
      label: 'Compromiso / Ficha',
      kind: 'select',
      val: (p) => (fc(p) ? (fc(p) <= hoyISO() ? 'Hoy o vencida' : 'Pendiente') : 'Sin fecha'),
      sortVal: (p) => fc(p) || '9999-99-99'
    }
  ];

  const cloud = { state: 'init', cfg: null, since: '', fullAt: 0, loading: false, demo: false, lastOkAt: 0 };
  const saving = new Set();
  const POLL_MS = 60000, FULL_REFRESH_MS = 10 * 60000, SINCE_OVERLAP_MS = 8000;

  let offlineQueue = [];
  let flushingQueue = false;
  function loadOfflineQueue() {
    try { offlineQueue = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch (_) { offlineQueue = []; }
    paintQueuePill();
  }
  function saveOfflineQueue() {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(offlineQueue));
    paintQueuePill();
  }
  function paintQueuePill() {
    const pill = $('queuePill');
    pill.hidden = offlineQueue.length === 0;
    $('queuePillText').textContent = `${offlineQueue.length} pendiente${offlineQueue.length === 1 ? '' : 's'}`;
  }
  function enqueueOffline(id, fields, manual) {
    const existing = offlineQueue.find((x) => x.id === id);
    if (existing) {
      Object.assign(existing.fields, fields);
      if (manual) existing.manual = { ...(existing.manual || {}), ...manual };
      existing.t = Date.now();
    } else offlineQueue.push({ id, fields, manual, t: Date.now() });
    saveOfflineQueue();
  }
  async function flushOfflineQueue() {
    if (flushingQueue || !offlineQueue.length || cloud.demo || !API.isConfigured(cloud.cfg)) return;
    flushingQueue = true;
    try {
      while (offlineQueue.length) {
        const item = offlineQueue[0];
        saving.add(item.id); paintSaving();
        try {
          const res = await API.patch(item.id, item.fields, item.manual);
          saving.delete(item.id);
          offlineQueue.shift();
          saveOfflineQueue();
          if (res.record) mergeRecords([res.record]);
          setState('ok');
        } catch (e) {
          saving.delete(item.id); paintSaving();
          if (e.code === 'NETWORK' || e.code === 'TIMEOUT' || e.code === 'BUSY') break;
          offlineQueue.shift(); saveOfflineQueue();
        }
      }
      paintSaving();
    } finally { flushingQueue = false; }
  }
  $('queuePill').addEventListener('click', () => { snack(`Subiendo ${offlineQueue.length} cambio(s)…`, 2500); flushOfflineQueue(); });

  const PILL = {
    init: ['', 'Nube…'], noconfig: ['warn', 'Configurar nube'], loading: ['busy', 'Cargando…'], ok: ['ok', 'Nube conectada'],
    busy: ['busy', 'Sincronizando…'], offline: ['warn', 'Sin conexión'], error: ['err', 'Error de nube'], demo: ['warn', 'Modo demo']
  };
  function paintCloud() {
    const busyNow = API.busy > 0;
    const key = cloud.state === 'ok' && busyNow ? 'busy' : cloud.state;
    const [cls, txt] = PILL[key] || PILL.init;
    $('cloudPill').className = 'pill ' + cls;
    $('cloudPillText').textContent = key === 'ok' && cloud.lastOkAt ? `${cloud.cfg?.user || 'Nube'} · ${new Date(cloud.lastOkAt).toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' })}` : txt;
    $('busyBar').classList.toggle('on', busyNow);
  }
  API.onBusy(paintCloud);
  const setState = (s) => { cloud.state = s; paintCloud(); };

  function showBar(kind, title, text, acts = []) {
    const bar = $('cloudBar');
    bar.hidden = false; bar.className = 'cloudbar' + (kind === 'err' ? ' err' : kind === 'info' ? ' info' : '');
    $('cloudSpin').hidden = kind !== 'busy';
    $('cloudTitle').textContent = title; $('cloudText').textContent = text || '';
    $('cloudActs').replaceChildren(...acts.map(([label, fn, primary]) => {
      const b = el('button', 'btn small' + (primary ? ' primary' : ''), label); b.type = 'button'; b.addEventListener('click', fn); return b;
    }));
  }
  const hideBar = () => { $('cloudBar').hidden = true; };
  function paintSaving() { document.querySelectorAll('#body tr[data-id]').forEach((tr) => tr.classList.toggle('saving', saving.has(tr.dataset.id))); }

  function rebuildCompromisos() {
    compromisos = {}; compromisosHora = {};
    for (const p of prospects) if (p.compromiso) { compromisos[p.id] = p.compromiso; if (p.compromisoHora) compromisosHora[p.id] = p.compromisoHora; }
  }

  function mergeRecords(recs) {
    const idx = new Map(prospects.map((p, i) => [p.id, i]));
    const queuedIds = new Set(offlineQueue.map((q) => q.id));
    let changed = false;
    for (const r of recs || []) {
      if (!r || !r.id || saving.has(r.id) || queuedIds.has(r.id)) continue;
      const i = idx.get(r.id);
      if (i === undefined) { prospects.push(r); idx.set(r.id, prospects.length - 1); changed = true; continue; }
      const cur = prospects[i];
      if (JSON.stringify(cur) === JSON.stringify(r)) continue;
      for (const k of Object.keys(cur)) if (!(k in r)) delete cur[k];
      Object.assign(cur, r); changed = true;
    }
    if (changed) {
      rebuildCompromisos();
      if (activeDrawerId) renderDrawerContent(activeDrawerId);
    }
    return changed;
  }

  function cloudError(e, silent) {
    const code = e && e.code, msg = (e && e.message) || String(e);
    if (code === 'NO_CONFIG') { setState('noconfig'); if (!silent) openCloudDialog(); return; }
    if (code === 'NETWORK' || code === 'TIMEOUT') {
      setState('offline');
      if (!silent) showBar('err', 'Sin conexión con la nube', msg, [['Reintentar', () => loadAll(), true]]);
      return;
    }
    setState('error');
    if (!silent) showBar('err', code === 'AUTH' ? 'Token rechazado' : 'Error de conexión', msg, [['Reintentar', () => loadAll(), true], ['Configurar nube', openCloudDialog]]);
  }

  async function loadAll({ silent = false } = {}) {
    if (cloud.loading) return;
    cloud.loading = true;
    if (!silent) { setState('loading'); showBar('busy', 'Cargando alumnos desde Google Sheets…', 'Espera un momento.'); render(false); }
    try {
      await flushOfflineQueue();
      const res = await API.list({});
      const mine = new Map(prospects.filter((p) => saving.has(p.id) || offlineQueue.some((q) => q.id === p.id)).map((p) => [p.id, p]));
      prospects = res.records.map((r) => mine.get(r.id) || r);
      cloud.since = res.serverTime; cloud.fullAt = Date.now(); cloud.lastOkAt = Date.now(); cloud.demo = false;
      rebuildCompromisos();
      setState('ok'); hideBar();
      cloud.loading = false;
      render(true);
      if (activeDrawerId) renderDrawerContent(activeDrawerId);
      procesarVencimientos3Dias();
    } catch (e) {
      cloud.loading = false;
      render(false);
      cloudError(e, silent);
    } finally { cloud.loading = false; }
  }

  async function poll() {
    if (cloud.demo || cloud.loading || document.hidden || !API.isConfigured(cloud.cfg) || cloud.state === 'noconfig') return;
    await flushOfflineQueue();
    if (Date.now() - cloud.fullAt > FULL_REFRESH_MS) return loadAll({ silent: true });
    try {
      const since = new Date(Date.parse(cloud.since) - SINCE_OVERLAP_MS).toISOString();
      const res = await API.list({ since });
      cloud.since = res.serverTime; cloud.lastOkAt = Date.now();
      if (mergeRecords(res.records)) render(true);
      procesarVencimientos3Dias();
      if (cloud.state !== 'ok') { setState('ok'); if ($('cloudBar').classList.contains('err')) hideBar(); } else paintCloud();
    } catch (e) { cloudError(e, true); }
  }
  setInterval(poll, POLL_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });

  /* ==================== 4. ALARMAS EN PESTAÑA ABIERTA ==================== */
  const DING_SRC = 'data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjYwLjE2LjEwMAAAAAAAAAAAAAAA//NwwAAAAAAAAAAAAEluZm8AAAAPAAAAJQAADAoAFRUcHBwiIiIpKS8vLzY2Njw8Q0NDSUlJUFBQVlZdXV1jY2NqanBwcHd3d319hISEioqKkZGRl5eenp6kpKSrq7Gxsbi4uL6+xcXFy8vL0tLS2Njf39/l5eXs7PLy8vn5+f//AAAAAExhdmM2MC4zMQAAAAAAAAAAAAAAACQDewAAAAAAAAwKfN2/0gAAAAAAAAAAAAAAAAD/8zDEAA5IosQfSDAAVttoAd3d3d3REIMREQXeA4AEAAAAAAgebHc8mAwGFhBAggCDsH38MSnh/gR2gP8CHNAP8CO4f5T3qgHBCSHt4lz/8zLEBw+Y2sgpjcgASPjChFfbsAuhJF6QR65b7GRUt7tkzBP0Am/2YwS+39jNZWz/9Yf/+NRqrS0v+oGhKEv4NCUJA1X/////////lUPT//MwxAoQQLJ0Ad3gAc7q5VFjAkNDIEwjMv7jf4zTJAP0kASBCOMghTiqrGCxoZzVx4/5mbjmY9ERkMGGDQMn1PUtngz/3QR2GnGWaTFD//MyxAoQSLJIAAZ8aeqYffNRurAICwV4sBAj+tNZCZYoAcYAIB5gAAeGBSK6YgkAxgig0mBGA6YrAEY0DIlm2aT0Vsgq/90EEw0y5Xo0cP/zMMQKD4CyRAAGfGk9Uw/eHBMOgiCzGgJEK2typxFrCAAowFQMzBeEeNOJ/UwrAaDAuA+MU8DEBAlpqP3LLdgP/7s1ALtLqSRDlj0LMf/zMMQNEPi2PAAGfGkl+kOtoAcaDWJgMEK1M1KEewQAoYCoAZgTAQGEmGCcsbyxiIgymByDCYmwTBgHAIJzvpK6lfAT/7s1ALhLGRxBy//zMsQKEAC2OAAGfGkei5iR+OHgEBSHBrEQGCA9hbKlqgUAYvwHArmE4AqdxiVJiVAaGBYDEYVYaogAXUWeGPTNzNb/3WmY07zLUNjkkwr/8zDEDA6QskQABjxoGJA3vgHQ4GomAFZu/8Yi6aCIxgEAAmCOEEbioO5EJkAQJTAPB+MAcABhsNUtbFX/3Wqyp/nFU2NBTBzY8NmwB0T/8zDEEg3YqkgABjxpgQlCX7g2An1Q5MJCoBRgNBOmmcT0YJwBpYAEMGAFMMAVadFaYWr/3WlMNOUulAEcqmE29AcegHoKBmHgBWhy/5j/8zLEGw4wrjwABjxpY0KgADgEYFD8NF1PkwJwNiIAEw0QUhID5ZsDTtpW/95VZU/zkqmMAIAkwXUvjZmApDAMlmxeSwU+JIACaYiA4wDK//MwxCQNsK5EAAe6bRMuPwMDwlAQDmTgDkwKNnor/Fr/3WlMacpdqEo1ZMHtaA4ygSQMCcjS992efhTJEAwAQFzAwC0MuhSkwYAOjASA//MyxC4OeK44AAY8aXDDRAPDAH2mRexmB//eVLKn+clQIwAAETBVPWNxIDsFAVLVkU3JImhwTrAQAGF4ln+usGMoOmBIMmPgYIqQ3SZkVf/zMMQ2DVCqPAAHum3/3lSxp2mGo9GLZgvniHDQCiAgNlYZPKYee1CcyQaAPGggTWqJtMIYA4wCAIjBPBbSVeqZuVL/3WlMaa0uUucY0//zMMRBDWiqNAAGPGmYM5wxz4A1mA+AMj6/Wdy2MAAJ9AYA0wRQcjbNARJhKwCBGAQeAEAMzmGqWtjV/95UsadplKAowITBRJKOPoGMwP/zMsRMDgiyLAAGfGhUARTW1GXeckZAGWiCQDDAiCpNVgpAwXADSQAgwZAXwgBll0O0wMr/xpn9cpTIvaCRxkKZhGkvH8kGOYGYDxZlrVT/8zDEVQ5YqiwABnxph9wB0AYZAMEQHZgHi3G0C3iYJoKgkAqYloQwQDchC20Vnrzd/8aZ/XKUyQEg0gYyuYPYD...';
  const triggeredAlarms = new Set();
  function playDing() { try { const a = new Audio(DING_SRC); a.volume = 0.8; a.play().catch(() => {}); } catch (_) {} }
  setInterval(() => {
    const now = new Date();
    const today = hoyISO();
    const hhmm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    for (const p of prospects) {
      if (compromisos[p.id] === today && compromisosHora[p.id] === hhmm) {
        const key = `${p.id}_${today}_${hhmm}`;
        if (!triggeredAlarms.has(key)) {
          triggeredAlarms.add(key);
          playDing();
          snack(`⏰ Recordatorio de pago: ${p.nombres} (${hhmm})`, 8000);
          if ('Notification' in window && Notification.permission === 'granted') {
            new Notification('Recordatorio de Compromiso de Pago', { body: `Alumno: ${p.nombres} (${hhmm})` });
          }
        }
      }
    }
    procesarVencimientos3Dias();
  }, 15000);

  /* ==================== 5. IMPORTADOR DE EXCEL / CSV ==================== */
  let importData = null;

  function findHeaderRow(rows) {
    const keywords = ['NOMBRE', 'ALUMNO', 'ESTUDIANTE', 'POSTULANTE', 'APELLIDO', 'PROSPECTO', 'INTERESADO', 'DNI', 'DOCUMENTO', 'TELEFONO', 'CELULAR', 'CORREO', 'EMAIL', 'CARRERA'];
    for (let i = 0; i < Math.min(15, rows.length); i++) {
      const row = rows[i] || [];
      const vals = row.map((v) => String(v || '').toUpperCase().trim());
      const matches = keywords.filter((kw) => vals.some((v) => v.includes(kw)));
      if (matches.length >= 2) return i;
    }
    return 0;
  }

  const SYNONYMS = {
    nombre: ['nombres', 'nombre', 'alumno', 'alumnos', 'estudiante', 'estudiantes', 'postulante', 'postulantes', 'prospecto', 'interesado', 'nombre completo', 'apellidos y nombres', 'nombres y apellidos', 'nombre y apellido'],
    apellidos: ['apellidos', 'apellido', 'apellido paterno', 'apellido materno', 'ape. paterno', 'ape paterno', 'ape. materno', 'ape materno'],
    numeroDni: ['dni', 'nro dni', 'numero dni', 'n° dni', 'documento', 'nro documento', 'numero de documento', 'doc identidad'],
    telefono: ['telefono', 'celular', 'cel', 'movil', 'whatsapp', 'nro celular', 'numero', 'contacto', 'tel'],
    correo: ['correo', 'email', 'e-mail', 'correo electronico', 'mail'],
    sede: ['sede', 'campus', 'filial', 'local', 'sucursal'],
    carrera: ['carrera', 'programa', 'especialidad', 'escuela', 'profesion'],
    fechaRegistro: ['fecha', 'fecha registro', 'f registro', 'fecha de registro', 'fecha ingreso', 'creado', 'fecha de ingreso'],
    modalidadEstudio: ['modalidad', 'modalidad estudio', 'mod estudio', 'tipo estudio', 'modalidad de estudio'],
    modalidadIngreso: ['modalidad ingreso', 'mod ingreso', 'tipo ingreso', 'modalidad de ingreso'],
    estado: ['estado', 'estado actual', 'etapa', 'situacion', 'estatus', 'matriculado', 'ingresante', 'postulante', 'inscrito'],
    notas: ['notas', 'observaciones', 'comentario', 'comentarios', 'seguimiento', 'detalle', 'bitacora', 'bitácora']
  };

  function matchColumn(headerVal, field) {
    const n = norm(headerVal);
    return SYNONYMS[field].some((syn) => n === syn || n.includes(syn));
  }

  function poblarImportModal() {
    const wb = importData.wb;
    const sheetSel = $('importSheet');
    sheetSel.innerHTML = '';
    wb.SheetNames.forEach((nm) => {
      const opt = document.createElement('option');
      opt.value = nm; opt.textContent = nm;
      sheetSel.append(opt);
    });
    sheetSel.value = importData.sheetName;

    const headerSel = $('importHeaderRow');
    headerSel.innerHTML = '';
    const rawRows = importData.rawRows;
    for (let i = 0; i < Math.min(15, rawRows.length); i++) {
      const opt = document.createElement('option');
      opt.value = i;
      const preview = (rawRows[i] || []).slice(0, 4).map((v) => String(v ?? '').trim()).filter(Boolean).join(' | ');
      opt.textContent = `Fila ${i + 1}: ${preview || '(vacía)'}`;
      headerSel.append(opt);
    }
    headerSel.value = importData.headerIdx;
    renderImportMapping();
  }

  function renderImportMapping() {
    const wb = importData.wb;
    const sheetName = importData.sheetName;
    const ws = wb.Sheets[sheetName];
    const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    importData.rawRows = rawRows;

    const headerIdx = parseInt(importData.headerIdx, 10);
    const headers = rawRows[headerIdx] || [];
    importData.headers = headers;

    const mapDiv = $('importMapping');
    mapDiv.innerHTML = '';

    const fields = [
      { key: 'nombre', label: 'Nombre completo *', required: true },
      { key: 'apellidos', label: 'Apellidos (opcional, se combina con Nombres)' },
      { key: 'nombres', label: 'Nombres (opcional, se combina con Apellidos)' },
      { key: 'numeroDni', label: 'N° DNI' },
      { key: 'telefono', label: 'Teléfono' },
      { key: 'correo', label: 'Correo' },
      { key: 'sede', label: 'Sede' },
      { key: 'carrera', label: 'Carrera' },
      { key: 'fechaRegistro', label: 'F. Registro' },
      { key: 'modalidadEstudio', label: 'Mod. Estudio' },
      { key: 'modalidadIngreso', label: 'Mod. Ingreso' },
      { key: 'estado', label: 'Estado / Avance' },
      { key: 'notas', label: 'Notas' }
    ];

    const autoMap = {};
    fields.forEach((f) => {
      if (f.key === 'apellidos' || f.key === 'nombres') return;
      for (let ci = 0; ci < headers.length; ci++) {
        if (matchColumn(headers[ci], f.key)) { autoMap[f.key] = ci; break; }
      }
    });
    let apIdx = -1, nomIdx = -1;
    headers.forEach((h, ci) => {
      const n = norm(h);
      if (apIdx === -1 && (n === 'apellidos' || n === 'apellido' || n.includes('apellido'))) apIdx = ci;
      if (nomIdx === -1 && (n === 'nombres' || n === 'nombre') && !n.includes('apellido')) nomIdx = ci;
    });
    if (apIdx !== -1 && nomIdx !== -1) {
      autoMap.apellidos = apIdx;
      autoMap.nombres = nomIdx;
    }
    if (autoMap.nombre === undefined && autoMap.apellidos !== undefined && autoMap.nombres !== undefined) {
      autoMap.nombre = -1;
    }

    importData.columns = fields.map((f) => ({
      key: f.key,
      label: f.label,
      required: f.required,
      selected: autoMap[f.key] !== undefined ? autoMap[f.key] : ''
    }));

    importData.columns.forEach((col) => {
      const row = document.createElement('div');
      row.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;';
      const lbl = document.createElement('span');
      lbl.style.cssText = 'flex:1;min-width:160px;font-size:12px;font-weight:600;color:var(--ink);';
      lbl.textContent = col.label;
      const sel = document.createElement('select');
      sel.style.cssText = 'flex:1;min-width:160px;height:30px;border:1px solid var(--line);border-radius:var(--r-sm);font-size:12px;padding:0 6px;';
      sel.dataset.key = col.key;
      const emptyOpt = document.createElement('option');
      emptyOpt.value = ''; emptyOpt.textContent = '— No asignar —';
      sel.append(emptyOpt);
      headers.forEach((h, ci) => {
        const opt = document.createElement('option');
        opt.value = ci;
        opt.textContent = `Col ${ci + 1}: ${String(h || '').trim() || '(vacía)'}`;
        sel.append(opt);
      });
      sel.value = col.selected;
      sel.addEventListener('change', () => { col.selected = sel.value; renderImportPreview(); });
      row.append(lbl, sel);
      mapDiv.append(row);
    });

    renderImportPreview();
  }

  function renderImportPreview() {
    const wb = importData.wb;
    const ws = wb.Sheets[importData.sheetName];
    const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    const headerIdx = parseInt(importData.headerIdx, 10);
    const dataRows = rawRows.slice(headerIdx + 1).filter((r) => r.some((v) => String(v ?? '').trim() !== ''));
    const previewRows = dataRows.slice(0, 3);

    const previewDiv = $('importPreview');
    previewDiv.innerHTML = '';

    const title = document.createElement('div');
    title.style.cssText = 'font-size:12px;font-weight:700;margin-bottom:6px;color:var(--ink-2);';
    title.textContent = `Vista previa (${previewRows.length} de ${dataRows.length} filas):`;
    previewDiv.append(title);

    if (!previewRows.length) {
      previewDiv.append(document.createElement('div')).textContent = 'Sin filas de datos.';
      $('importSave').textContent = 'Importar 0 registros';
      return;
    }

    const table = document.createElement('table');
    table.style.cssText = 'width:100%;font-size:11px;border-collapse:collapse;min-width:0;';
    const thead = document.createElement('thead');
    const hr = document.createElement('tr');
    importData.columns.filter((c) => c.selected !== '').forEach((col) => {
      const th = document.createElement('th');
      th.style.cssText = 'padding:4px 6px;background:var(--surface-2);border:1px solid var(--line);font-weight:600;';
      th.textContent = col.label;
      hr.append(th);
    });
    thead.append(hr);
    table.append(thead);
    const tbody = document.createElement('tbody');
    previewRows.forEach((row) => {
      const tr = document.createElement('tr');
      importData.columns.filter((c) => c.selected !== '').forEach((col) => {
        const td = document.createElement('td');
        td.style.cssText = 'padding:4px 6px;border:1px solid var(--line);';
        const ci = parseInt(col.selected, 10);
        td.textContent = String(row[ci] ?? '').trim();
        tr.append(td);
      });
      tbody.append(tr);
    });
    table.append(tbody);
    previewDiv.append(table);

    $('importSave').textContent = `Importar ${dataRows.length} registro${dataRows.length !== 1 ? 's' : ''}`;
  }

  async function doImportFromModal() {
    const wb = importData.wb;
    const ws = wb.Sheets[importData.sheetName];
    const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    const headerIdx = parseInt(importData.headerIdx, 10);
    const dataRows = rawRows.slice(headerIdx + 1).filter((r) => r.some((v) => String(v ?? '').trim() !== ''));

    const mapping = {};
    importData.columns.forEach((col) => { mapping[col.key] = col.selected; });

    const isSi = (v) => /^(si|sí|1|true|x|✔|✓|pagado|aprobado|matriculado)$/i.test(String(v || '').trim());

    const records = [];
    for (const r of dataRows) {
      let nombres = '';
      if (mapping.nombre !== '' && mapping.nombre !== '-1') {
        nombres = String(r[parseInt(mapping.nombre, 10)] ?? '').trim();
      }
      if (mapping.apellidos !== '' && mapping.nombres !== '') {
        const ap = String(r[parseInt(mapping.apellidos, 10)] ?? '').trim();
        const nom = String(r[parseInt(mapping.nombres, 10)] ?? '').trim();
        nombres = (ap + ' ' + nom).trim().toUpperCase();
      } else if (mapping.nombre === '-1') {
        const apIdx = importData.headers.findIndex((h) => norm(h).includes('apellido'));
        const nomIdx = importData.headers.findIndex((h) => norm(h) === 'nombres' || norm(h) === 'nombre');
        if (apIdx !== -1 && nomIdx !== -1) {
          const ap = String(r[apIdx] ?? '').trim();
          const nom = String(r[nomIdx] ?? '').trim();
          nombres = (ap + ' ' + nom).trim().toUpperCase();
        }
      } else if (nombres) {
        nombres = nombres.toUpperCase();
      }

      if (!nombres || norm(nombres) === 'nombre') continue;

      const getVal = (key) => {
        const ci = mapping[key];
        if (ci === '' || ci === undefined) return '';
        return String(r[parseInt(ci, 10)] ?? '').trim();
      };

      const p = {
        id: norm(nombres),
        nombres,
        numeroDni: cleanDni(getVal('numeroDni') || ''),
        correo: (getVal('correo') || '').toLowerCase(),
        telefono: normalizePhones(getVal('telefono') || ''),
        fechaRegistro: getVal('fechaRegistro') || '',
        sede: (getVal('sede') || '').toUpperCase(),
        carrera: (getVal('carrera') || '').toUpperCase(),
        modalidadEstudio: (getVal('modalidadEstudio') || '').toUpperCase(),
        modalidadIngreso: getVal('modalidadIngreso') || '',
        convalidacion: '',
        pagoInscripcion: isSi(getVal('estado')),
        postulante: isSi(getVal('estado')) && /postulante/i.test(getVal('estado')),
        ingresante: isSi(getVal('estado')) && /ingresante/i.test(getVal('estado')),
        matricula: isSi(getVal('estado')) && /matriculado/i.test(getVal('estado')),
        registroCursos: false,
        dniEstado: getVal('estado') || '',
        certificadoEstado: '',
        recuperable: false,
        notas: getVal('notas') || ''
      };
      p.estado = nivel(p);
      records.push(p);
    }

    if (!records.length) { hideBar(); return alert('No se encontraron registros válidos.'); }

    showBar('busy', `Subiendo ${records.length} alumnos a Google Sheets…`, '0 de ' + records.length);
    const out = await API.importRecords(records, (done, total) => showBar('busy', 'Subiendo alumnos a Google Sheets…', `${done} de ${total}`));
    hideBar();
    snack(`Importación lista: ${out.added} nuevos, ${out.filled} actualizados, ${out.kept} sin cambios.`, 6000, true);
    await loadAll();
  }

  $('btnImportFile').addEventListener('click', () => {
    if (!API.isConfigured(cloud.cfg)) return openCloudDialog();
    $('fileInput').click();
  });

  $('fileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    if (typeof XLSX === 'undefined') return alert('No se cargó la librería de Excel. Revisa tu conexión a internet.');

    showBar('busy', 'Leyendo archivo…', file.name);
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      importData = { wb, sheetName: wb.SheetNames[0], rawRows: null, headerIdx: 0, columns: [] };

      const firstSheet = wb.Sheets[wb.SheetNames[0]];
      const rawRows = XLSX.utils.sheet_to_json(firstSheet, { header: 1, defval: '' });
      importData.rawRows = rawRows;
      importData.headerIdx = findHeaderRow(rawRows);

      hideBar();
      poblarImportModal();
      $('importMsg').className = 'msg';
      $('importMsg').textContent = '';
      if (!$('importDlg').open) $('importDlg').showModal();
    } catch (err) {
      hideBar();
      alert('Error al leer archivo: ' + (err.message || String(err)));
    }
  });

  $('importSheet').addEventListener('change', () => {
    importData.sheetName = $('importSheet').value;
    const ws = importData.wb.Sheets[importData.sheetName];
    const rawRows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    importData.rawRows = rawRows;
    importData.headerIdx = findHeaderRow(rawRows);
    const headerSel = $('importHeaderRow');
    headerSel.innerHTML = '';
    for (let i = 0; i < Math.min(15, rawRows.length); i++) {
      const opt = document.createElement('option');
      opt.value = i;
      const preview = (rawRows[i] || []).slice(0, 4).map((v) => String(v ?? '').trim()).filter(Boolean).join(' | ');
      opt.textContent = `Fila ${i + 1}: ${preview || '(vacía)'}`;
      headerSel.append(opt);
    }
    headerSel.value = importData.headerIdx;
    renderImportMapping();
  });

  $('importHeaderRow').addEventListener('change', () => {
    importData.headerIdx = $('importHeaderRow').value;
    renderImportMapping();
  });

  $('importCancel').addEventListener('click', () => $('importDlg').close());
  $('importSave').addEventListener('click', async () => {
    $('importDlg').close();
    await doImportFromModal();
  });

  /* ==================== 6. DASHBOARD, EDICIÓN Y RENDER ==================== */
  const TRAMOS = [
    { min: 110, pago: 75, txt: '110% a más' }, { min: 100, pago: 65, txt: '100% a 109.99%' },
    { min: 90,  pago: 45, txt: '90% a 99.99%' }, { min: 80,  pago: 35, txt: '80% a 89.99%' },
    { min: 70,  pago: 25, txt: '70% a 79.99%' }, { min: 60,  pago: 5,  txt: '60% a 69.99%' },
    { min: 0,   pago: 0,  txt: 'menos de 60%' }
  ];
  const MES_RE = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'se(p)?tiembre', 'octubre', 'noviembre', 'diciembre'];
  const money = (n) => 'S/ ' + n.toFixed(2);

  function delMes(p, ym) {
    if (!ym) return true;
    const f = fechaISO(p.fechaRegistro);
    if (f) return f.slice(0, 7) === ym;
    return new RegExp(MES_RE[Number(ym.slice(5)) - 1]).test(norm(p.mes));
  }

  function renderDash() {
    const ym = $('dashMes').value, meta = parseInt(dashCfg.meta, 10) || 0;
    const set = prospects.filter((p) => delMes(p, ym));
    const mat = set.filter((p) => p.matricula || nivel(p) === 'Matriculado').length;
    const ing = set.filter((p) => p.ingresante || nivel(p) === 'Ingresante').length;
    const pos = set.filter((p) => p.postulante || nivel(p) === 'Postulante').length;
    const txt = (id, v) => { $(id).textContent = v; };
    txt('dMatV', mat); txt('dIngV', ing); txt('dPosV', pos);
    txt('dIngS', `de ${set.length} registrados`); txt('dPosS', `de ${set.length} registrados`);
    if (meta <= 0) {
      txt('dMatS', 'Define tu meta mensual'); $('dMatBar').style.width = '0%';
      txt('dComV', money(0)); txt('dComT', 'Escribe tu meta de matriculados para calcular el tramo.'); txt('dComN', '');
      return;
    }
    const pct = (mat * 100) / meta;
    txt('dMatS', `${pct.toFixed(1)}% de la meta (${meta})`);
    $('dMatBar').style.width = Math.min(100, pct) + '%';
    const i = TRAMOS.findIndex((t) => mat * 100 >= t.min * meta);
    const t = TRAMOS[i], next = TRAMOS[i - 1];
    txt('dComV', money(mat * t.pago));
    txt('dComT', `Tramo ${t.txt} · ${money(t.pago)} por matriculado`);
    if (!next) txt('dComN', '¡Tramo máximo alcanzado!');
    else {
      const falta = Math.ceil((next.min * meta) / 100) - mat;
      txt('dComN', `Te ${falta === 1 ? 'falta 1 matriculado' : `faltan ${falta} matriculados`} para el tramo de ${money(next.pago)} (${next.min}%): ganarías ${money((mat + falta) * next.pago)}.`);
    }
  }
  $('dashMes').value = hoyISO().slice(0, 7);
  $('dashMes').addEventListener('change', renderDash);
  $('dashMeta').addEventListener('change', () => {
    dashCfg.meta = Math.max(0, parseInt($('dashMeta').value, 10) || 0);
    $('dashMeta').value = dashCfg.meta || '';
    renderDash();
    localStorage.setItem(DASH_KEY, JSON.stringify(dashCfg));
  });

  if ($('btnToggleDash')) {
    $('btnToggleDash').addEventListener('click', () => {
      const dash = $('dash');
      const collapsed = dash.classList.toggle('is-collapsed');
      $('btnToggleDash').textContent = collapsed ? 'Mostrar resumen' : 'Ocultar resumen';
    });
  }

  async function cloudPatch(id, fields, manual) {
    if (cloud.demo) return { ok: true };
    const p = prospects.find((x) => x.id === id);
    const baseVersion = p && typeof p.v === 'number' ? p.v : undefined;
    saving.add(id); paintSaving();
    let res;
    try {
      res = await API.patch(id, fields, manual, baseVersion);
    } catch (e) {
      saving.delete(id); paintSaving();
      if (e.code === 'NETWORK' || e.code === 'TIMEOUT' || e.code === 'BUSY') {
        setState('offline');
        enqueueOffline(id, fields, manual);
        snack('Sin conexión: cambio guardado localmente y se subirá al reconectar.', 4500);
        return { ok: true, queued: true };
      }
      return { ok: false, error: e.message || String(e) };
    }
    saving.delete(id);
    if (cloud.state !== 'ok') setState('ok');
    cloud.lastOkAt = Date.now();
    if (res.record && mergeRecords([res.record])) render(true); else paintSaving();
    return { ok: true };
  }

  async function cambiarEstadoProspecto(p, nuevoEstado) {
    const oldEstado = p.estado;
    const oldRec = p.recuperable;
    p.estado = nuevoEstado;
    p.pagoInscripcion = (nuevoEstado === 'Inscrito');
    p.postulante = (nuevoEstado === 'Postulante');
    p.ingresante = (nuevoEstado === 'Ingresante');
    p.matricula = (nuevoEstado === 'Matriculado');

    const patchFields = {
      estado: nuevoEstado,
      pagoInscripcion: p.pagoInscripcion,
      postulante: p.postulante,
      ingresante: p.ingresante,
      matricula: p.matricula
    };
    const manualFlags = { estado: true, pagoInscripcion: true, postulante: true, ingresante: true, matricula: true };

    if (['Postulante', 'Ingresante', 'Matriculado'].includes(nuevoEstado) && p.recuperable) {
      p.recuperable = false;
      patchFields.recuperable = false;
      manualFlags.recuperable = true;
      const now = new Date();
      const stamp = `${pad(now.getDate())}/${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const notaSal = `[${stamp} - Sistema]: Salió de Recuperables al pasar a ${nuevoEstado}`;
      p.notas = p.notas ? `${notaSal} | ${p.notas}` : notaSal;
      patchFields.notas = p.notas;
    }

    render(true);
    if (activeDrawerId === p.id) renderDrawerContent(p.id);

    const r = await cloudPatch(p.id, patchFields, manualFlags);
    if (!r.ok && !r.queued) {
      p.estado = oldEstado;
      p.recuperable = oldRec;
      render(true);
      if (activeDrawerId === p.id) renderDrawerContent(p.id);
      snack('Error al guardar estado', 3500);
    } else {
      snack(`Estado actualizado a ${nuevoEstado} ✓`, 2000, true);
      procesarVencimientos3Dias();
    }
  }

  async function saveNote(p, text) {
    const old = p.notas || '';
    p.notas = text;
    if (activeDrawerId === p.id) renderDrawerTimeline(p);
    const r = await cloudPatch(p.id, { notas: text });
    if (!r.ok) {
      p.notas = old;
      if (activeDrawerId === p.id) renderDrawerTimeline(p);
      snack('Error: ' + r.error, 6000);
    } else if (!r.queued) {
      snack('Bitácora guardada ✓', 1500, true);
    }
  }

  async function setCompromiso(id, value) {
    if (value && !FECHA_OK(value)) return render(false);
    const p = prospects.find((x) => x.id === id);
    if (!p) return;
    if (value) { compromisos[id] = value; p.compromiso = value; }
    else { delete compromisos[id]; delete compromisosHora[id]; delete p.compromiso; delete p.compromisoHora; }
    render(true);
    if (activeDrawerId === id) renderDrawerContent(id);
    await cloudPatch(id, { compromiso: value || '' });
  }

  async function setHora(id, value) {
    if (!compromisos[id]) { snack('Primero elige la fecha del compromiso.', 3500); return render(false); }
    const p = prospects.find((x) => x.id === id);
    if (!p) return;
    if (value) {
      compromisosHora[id] = value; p.compromisoHora = value;
      if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
      snack('Alarma programada (mantén esta pestaña abierta) ✓', 2600, true);
    } else { delete compromisosHora[id]; delete p.compromisoHora; }
    render(true);
    await cloudPatch(id, { compromisoHora: value || '' });
  }

  const KPI_MATCHERS = {
    Registrados: () => true,
    Postulante:  (p) => !esRecuperable(p) && nivel(p) === 'Postulante',
    Inscrito:    (p) => !esRecuperable(p) && nivel(p) === 'Inscrito',
    Ingresante:  (p) => !esRecuperable(p) && nivel(p) === 'Ingresante',
    Recuperables:(p) => esRecuperable(p),
    Matriculado: (p) => !esRecuperable(p) && nivel(p) === 'Matriculado',
    Cobros:      (p) => !!cobro(p)
  };

  function view() {
    const active = COLS.filter((c) => filters[c.key]);
    const ym = $('filtroMes').value;
    const q = norm(globalQuery);
    const rows = prospects.filter((p) => {
      if (activeKpi && KPI_MATCHERS[activeKpi]) {
        if (!KPI_MATCHERS[activeKpi](p)) return false;
      } else {
        if (esRecuperable(p)) return false;
      }

      if (ym && !delMes(p, ym)) return false;
      if (q && !norm(`${p.nombres} ${p.numeroDni || ''} ${telefonoDe(p)} ${p.correo} ${p.carrera} ${p.sede} ${p.notas || ''}`).includes(q)) return false;
      return active.every((c) => {
        const f = filters[c.key], v = c.val(p);
        return c.kind === 'select' ? v === f : norm(v).includes(norm(f));
      });
    });

    const col = COLS.find((c) => c.key === sort.key);
    if (col) {
      const sv = col.sortVal || col.val;
      rows.sort((a, b) => {
        const x = sv(a), y = sv(b);
        return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), 'es', { numeric: true })) * sort.dir;
      });
    }
    const pin = [], rest = [];
    for (const p of rows) (cobro(p) ? pin : rest).push(p);
    return pin.concat(rest);
  }

  function toggleKpiFilter(key) {
    activeKpi = activeKpi === key ? '' : key;
    delete filters.estado;
    const estSel = document.querySelector('#filters select[data-key="estado"]');
    if (estSel) estSel.value = '';

    if ($('btnRecView')) {
      const isRec = activeKpi === 'Recuperables';
      $('btnRecView').classList.toggle('open', isRec);
      $('btnRecView').textContent = isRec ? 'Ocultar Recuperables' : 'Ver Recuperables';
    }
    render(false);
    snack(activeKpi ? `Filtro activo: ${activeKpi}` : 'Mostrando vista general', 1800, true);
  }

  function renderKpis() {
    const n = (key) => prospects.filter(KPI_MATCHERS[key]).length;
    const kpis = [
      { key: 'Registrados',  label: 'Registrados',  val: n('Registrados'),  ico: 'users',       tone: 'tone-neutral' },
      { key: 'Postulante',   label: 'Postulantes',  val: n('Postulante'),   ico: 'clipboard',   tone: 'tone-warn' },
      { key: 'Inscrito',     label: 'Inscritos',    val: n('Inscrito'),     ico: 'card',        tone: 'tone-brand' },
      { key: 'Ingresante',   label: 'Ingresantes',  val: n('Ingresante'),   ico: 'award',       tone: 'tone-info' },
      { key: 'Recuperables', label: 'Recuperables', val: n('Recuperables'), ico: 'bell',        tone: 'tone-rec' },
      { key: 'Matriculado',  label: 'Matriculados', val: n('Matriculado'),  ico: 'checkCircle', tone: 'tone-ok' }
    ];

    const card = (key, cls, ico, value, label) => {
      const isOn = activeKpi === key;
      const box = el('button', 'kpi ' + cls + (isOn ? ' is-active' : ''));
      box.type = 'button';
      box.style.cursor = 'pointer';
      box.style.textAlign = 'left';
      box.title = isOn ? 'Clic para quitar este filtro' : `Clic para filtrar ${label}`;
      const ic = el('span', 'kpi-ico'); ic.append(icon(ico, 20));
      const body = el('span', 'kpi-body'); body.append(el('b', '', String(value)), el('small', '', label));
      box.append(ic, body);
      box.addEventListener('click', (e) => {
        e.preventDefault();
        toggleKpiFilter(key);
      });
      return box;
    };

    const boxes = kpis.map((k) => card(k.key, k.tone, k.ico, k.val, k.label));
    const nCobros = n('Cobros');
    const alerta = card('Cobros', 'kpi-alert' + (activeKpi === 'Cobros' ? ' on is-active' : ''), 'bell', nCobros, 'Cobros hoy y vencidos');

    $('kpis').replaceChildren(...boxes, alerta);
    renderDash();
  }

  function buildHead() {
    const heads = $('heads'), fl = $('filters');
    heads.replaceChildren(el('th', '', '#'));
    fl.replaceChildren(el('th'));
    COLS.forEach((c) => {
      const th = el('th', '', c.label);
      th.append(el('span', 'arrow')); th.dataset.key = c.key;
      th.addEventListener('click', () => { sort = { key: c.key, dir: sort.key === c.key ? -sort.dir : 1 }; render(false); });
      heads.append(th);

      const fth = el('th');
      if (c.kind === 'text') {
        const i = el('input'); i.type = 'search'; i.placeholder = 'Filtrar…';
        i.addEventListener('input', () => { filters[c.key] = i.value; render(false); });
        fth.append(i);
      } else if (c.kind === 'select') {
        const s = el('select'); s.dataset.key = c.key;
        s.addEventListener('change', () => { filters[c.key] = s.value; render(false); });
        fth.append(s);
      }
      fl.append(fth);
    });
  }

  function refreshSelects() {
    document.querySelectorAll('#filters select').forEach((s) => {
      const c = COLS.find((x) => x.key === s.dataset.key);
      const cur = filters[c.key] || '';
      const opts = [new Option('Todos', '')];
      const rawOpts = typeof c.options === 'function' ? c.options() : c.options;
      if (rawOpts) {
        rawOpts.forEach((v) => opts.push(new Option(v, v)));
      } else {
        const values = [...new Set(prospects.map(c.val))].sort((a, b) =>
          c.sortVal ? (RANK[a] ?? 99) - (RANK[b] ?? 99) : String(a).localeCompare(String(b), 'es')
        );
        values.forEach((v) => opts.push(new Option(v, v)));
      }
      s.replaceChildren(...opts);
      s.value = opts.some((o) => o.value === cur) ? cur : '';
      filters[c.key] = s.value;
    });
    const fm = $('filtroMes');
    const yms = [...new Set(prospects.map((p) => fechaISO(p.fechaRegistro).slice(0, 7)).filter(Boolean))].sort().reverse();
    const cur = fm.value;
    const label = (ym) => `${MESES_ES[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}`;
    fm.replaceChildren(new Option('Todos', ''), ...yms.map((ym) => new Option(label(ym), ym)));
    fm.value = yms.includes(cur) ? cur : '';
  }

  let pop = null, popAnchor = null;
  function closePop() { if (pop) { pop.remove(); pop = null; } if (popAnchor) { popAnchor.classList.remove('open'); popAnchor = null; } }
  function placePop(node, anchor) {
    const r = anchor.getBoundingClientRect();
    node.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 360)) + 'px';
    node.style.top = (r.bottom + 6) + 'px';
    document.body.append(node);
    const pr = node.getBoundingClientRect();
    if (pr.bottom > window.innerHeight - 8) node.style.top = Math.max(8, r.top - pr.height - 6) + 'px';
  }

  let waWin = null;
  function openWaWeb(phone, text) {
    const url = `https://web.whatsapp.com/send?phone=${phone}&text=${encodeURIComponent(text)}`;
    try {
      if (waWin && !waWin.closed) waWin.close();
    } catch (_) {}
    waWin = window.open(url, 'crm_whatsapp_web');
    if (waWin) waWin.focus();
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      snack('Mensaje copiado al portapapeles ✓', 2200, true);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      snack('Mensaje copiado al portapapeles ✓', 2200, true);
    }
  }

  function openWaMenu(p, anchor) {
    const wasSame = popAnchor === anchor; closePop(); if (wasSame) return;
    const num = waNumber(p);
    const popEl = el('div', 'wa-pop');
    popEl.style.minWidth = '350px';
    const head = el('div', 'wa-pop-head');
    head.append('Plantillas para ', el('b', '', primerNombre(p) || p.nombres));
    if (p.numeroDni) head.append(el('span', '', ` · DNI ${p.numeroDni}`));
    popEl.append(head);

    if (!num) popEl.append(el('div', 'wa-pop-note', 'Agrega un celular peruano (9 dígitos) para abrir WhatsApp directo (aún puedes copiar el texto).'));

    const modActual = String(p.modalidadIngreso || '').toUpperCase().trim();
    const esDualSinDefinir = MODALIDADES_DUALES.includes(modActual) && !p.convalidacion;

    for (const tpl of WA_PLANTILLAS) {
      if (tpl.soloSiDualSinDefinir && !esDualSinDefinir) continue;

      const rawTitulo = typeof tpl.titulo === 'function' ? tpl.titulo() : tpl.titulo;
      const tituloMostrar = (tpl.id === 'documentos' && esDualSinDefinir)
        ? 'Carga de Documentos – CON Convalidación'
        : rawTitulo;

      const row = el('div', 'wa-item');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:6px 8px;cursor:default;';

      const mainBtn = el('button', '');
      mainBtn.type = 'button';
      mainBtn.style.cssText = 'flex:1;display:flex;align-items:flex-start;gap:8px;background:none;border:0;text-align:left;cursor:pointer;color:inherit;padding:2px;';
      if (!num) {
        mainBtn.disabled = true;
        mainBtn.style.opacity = '0.55';
        mainBtn.style.cursor = 'not-allowed';
      }
      const box = el('div');
      box.append(el('b', '', tituloMostrar), el('span', '', tpl.detalle));
      mainBtn.append(icon('wa', 16), box);
      mainBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        closePop();
        if (num) openWaWeb(num, tpl.texto(p));
      });

      const copyBtn = el('button', 'btn small ghost', 'Copiar');
      copyBtn.type = 'button';
      copyBtn.title = 'Copiar mensaje al portapapeles';
      copyBtn.style.cssText = 'flex-shrink:0;padding:4px 8px;font-size:11px;display:inline-flex;align-items:center;gap:4px;';
      copyBtn.prepend(icon('copy', 12));
      copyBtn.addEventListener('click', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        await copyText(tpl.texto(p));
        closePop();
      });

      row.append(mainBtn, copyBtn);
      popEl.append(row);
    }
    placePop(popEl, anchor); pop = popEl; popAnchor = anchor; anchor.classList.add('open');
  }

  function openEstadoMenu(p, anchor) {
    const wasSame = popAnchor === anchor; closePop(); if (wasSame) return;
    const popEl = el('div', 'wa-pop');
    const head = el('div', 'wa-pop-head'); head.append('Estado de ', el('b', '', primerNombre(p) || p.nombres)); popEl.append(head);
    const estados = [
      { val: 'Registrado', cls: 'estado-Registrado' },
      { val: 'Inscrito', cls: 'estado-Inscrito' },
      { val: 'Postulante', cls: 'estado-Postulante' },
      { val: 'Ingresante', cls: 'estado-Ingresante' },
      { val: 'Matriculado', cls: 'estado-Matriculado' }
    ];
    for (const est of estados) {
      const btn = el('button', 'wa-item'); btn.type = 'button';
      const box = el('div'); box.append(el('span', 'badge ' + est.cls, est.val));
      btn.append(box);
      btn.addEventListener('click', async () => {
        closePop();
        await cambiarEstadoProspecto(p, est.val);
      });
      popEl.append(btn);
    }
    placePop(popEl, anchor); pop = popEl; popAnchor = anchor; anchor.classList.add('open');
  }

  document.addEventListener('click', (e) => {
    if (pop && !pop.contains(e.target) && !e.target.closest('.wa-trigger, .estado-badge')) closePop();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (pop) closePop();
      else if (activeDrawerId) closeDrawer();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); $('globalSearch')?.focus(); }
  });

  let snackT;
  function snack(text, ms = 3500, ok = false) {
    const s = $('snack'); s.textContent = text; s.className = 'snack' + (ok ? ' ok' : ''); s.hidden = false;
    clearTimeout(snackT); snackT = setTimeout(() => { s.hidden = true; }, ms);
  }

  function dialInFive9(p) {
    const raw = String(telefonoDe(p) || '').trim();
    const first = raw.split(/[,;/]|\sy\s/i)[0] || '';
    const num = DIAL_FORMAT(first);
    if (!num) return;
    p.intentosLlamada = (Number(p.intentosLlamada) || 0) + 1;
    p.ultimaLlamada = new Date().toISOString();
    render(false);
    cloudPatch(p.id, { intentosLlamada: 1, ultimaLlamada: p.ultimaLlamada }).catch(() => {});
    try { navigator.clipboard?.writeText(num); } catch (_) {}
    window.location.href = 'tel:' + num;
    snack('Llamando a ' + num + ' (copiado al portapapeles) ✓', 4500, true);
  }

  /* ==================== 7. PANEL LATERAL DESLIZABLE (DRAWER) ==================== */
  function openDrawer(id) {
    const p = prospects.find((x) => x.id === id);
    if (!p) return;
    activeDrawerId = id;
    $('drawerBackdrop').hidden = false;
    $('prospectDrawer').hidden = false;
    renderDrawerContent(id);
    document.querySelectorAll('#body tr[data-id]').forEach((tr) => {
      tr.classList.toggle('is-selected', tr.dataset.id === id);
    });
  }

  function closeDrawer() {
    activeDrawerId = null;
    $('drawerBackdrop').hidden = true;
    $('prospectDrawer').hidden = true;
    document.querySelectorAll('#body tr.is-selected').forEach((tr) => tr.classList.remove('is-selected'));
  }

  function renderDrawerTimeline(p) {
    const tl = $('drwTimeline');
    if (!tl) return;
    tl.innerHTML = '';
    const notas = String(p.notas || '').split('|').map((s) => s.trim()).filter(Boolean);
    if (!notas.length) {
      tl.append(el('div', 'timeline-empty', 'Aún no hay notas registradas para este prospecto.'));
      return;
    }
    notas.forEach((n) => {
      tl.append(el('div', 'timeline-item', n));
    });
  }

  function renderDrawerContent(id) {
    const p = prospects.find((x) => x.id === id);
    if (!p) return closeDrawer();

    const est = nivel(p);
    const badges = $('drwBadges');
    badges.innerHTML = '';
    badges.append(el('span', 'badge estado-' + est, est));
    if (esRecuperable(p)) badges.append(el('span', 'badge b-rec', 'Recuperable'));
    const vig = vigenciaRegistro(p);
    if (vig) {
      const clsMap = { vencido: 'b-vig-exp', hoy: 'b-vig-hoy', vigente: vig.restantes === 1 ? 'b-vig-warn' : 'b-vig-ok' };
      badges.append(el('span', 'badge ' + clsMap[vig.estado], vig.texto));
    }
    const sEx = seguimientoExamen(p);
    if (sEx) {
      const clsEx = { pendiente: 'b-vig-warn', hoy: 'b-vig-hoy', vigente: 'b-vig-ok' };
      badges.append(el('span', 'badge ' + clsEx[sEx.estado], sEx.texto));
    }

    $('drwNombre').value = p.nombres || '';
    const fReg = fechaISO(p.fechaRegistro) ? fmtFecha(fechaISO(p.fechaRegistro)) : (p.fechaRegistro || 'Sin fecha');
    $('drwSub').textContent = `Registro: ${fReg}${p.numeroDni ? ` · DNI: ${p.numeroDni}` : ''} · Asesor: ${p.owner || cloud.cfg?.user || 'Sin asignar'}`;

    const qbar = $('drwQuickBar');
    qbar.innerHTML = '';
    const num = waNumber(p);

    const btnCall = el('button', 'btn small', '');
    btnCall.type = 'button';
    btnCall.append(icon('phone', 14), document.createTextNode(telefonoDe(p) ? `Llamar (${telefonoDe(p)})` : 'Sin teléfono'));
    if (!num) btnCall.disabled = true;
    btnCall.addEventListener('click', () => dialInFive9(p));

    const btnWa = el('button', 'btn small', '');
    btnWa.type = 'button';
    btnWa.style.color = 'var(--wa)';
    btnWa.append(icon('wa', 14), document.createTextNode('WhatsApp (Plantillas)'));
    btnWa.addEventListener('click', (e) => { e.stopPropagation(); openWaMenu(p, btnWa); });

    qbar.append(btnCall, btnWa);
    if (p.intentosLlamada > 0) {
      qbar.append(el('span', 'call-badge', `${p.intentosLlamada} llamada(s)`));
    }

    if ($('drwDniNum')) $('drwDniNum').value = p.numeroDni || '';
    $('drwTelefono').value = telefonoDe(p);
    $('drwFecha').value = fechaISO(p.fechaRegistro);
    $('drwCorreo').value = p.correo || '';

    $('drwEstado').value = est;
    $('drwRecupero').value = p.recuperable ? 'Sí' : 'No';
    $('drwSede').value = (p.sede || '').toUpperCase();
    $('drwModEst').value = (p.modalidadEstudio || '').toUpperCase();

    const carSel = $('drwCarrera');
    const listaCarreras = [...new Set([...carrerasPara(p.sede, p.modalidadEstudio), p.carrera].filter(Boolean))];
    carSel.replaceChildren(new Option('Sin datos', ''), ...listaCarreras.map((c) => new Option(c, c)));
    carSel.value = p.carrera || '';

    const modIngSel = $('drwModIng');
    const listaModIng = [...new Set([...MODALIDADES_INGRESO, p.modalidadIngreso].filter(Boolean))];
    modIngSel.replaceChildren(new Option('Sin datos', ''), ...listaModIng.map((m) => new Option(m, m)));
    modIngSel.value = p.modalidadIngreso || '';

    if ($('drwConvalidacion')) $('drwConvalidacion').value = p.convalidacion || '';

    $('drwDni').value = p.dniEstado || '';
    $('drwCert').value = p.certificadoEstado || '';
    $('drwCompromiso').value = fc(p);
    $('drwHora').value = compromisosHora[p.id] || '';

    renderDrawerTimeline(p);
  }

  $('drwClose').addEventListener('click', closeDrawer);
  $('drwDoneBtn').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);

  $('drwNombre').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    const val = $('drwNombre').value.trim().toUpperCase();
    if (!val || val === p.nombres) { $('drwNombre').value = p.nombres; return; }
    p.nombres = val;
    render(true);
    await cloudPatch(p.id, { nombres: val }, { nombres: true });
    snack('Nombre actualizado ✓', 1500, true);
  });

  if ($('drwDniNum')) {
    let dniSaveTimer;
    const guardarDniDrawer = async () => {
      clearTimeout(dniSaveTimer);
      const p = prospects.find((x) => x.id === activeDrawerId);
      if (!p) return;
      const val = cleanDni($('drwDniNum').value);
      if ($('drwDniNum').value !== val) $('drwDniNum').value = val;
      if ((p.numeroDni || '') === val) return;
      p.numeroDni = val;
      render(false);
      $('drwSub').textContent = `Registro: ${fechaISO(p.fechaRegistro) ? fmtFecha(fechaISO(p.fechaRegistro)) : (p.fechaRegistro || 'Sin fecha')}${p.numeroDni ? ` · DNI: ${p.numeroDni}` : ''} · Asesor: ${p.owner || cloud.cfg?.user || 'Sin asignar'}`;
      await cloudPatch(p.id, { numeroDni: val }, { numeroDni: !!val });
      snack('N° DNI guardado ✓', 1500, true);
    };
    $('drwDniNum').addEventListener('input', () => {
      clearTimeout(dniSaveTimer);
      dniSaveTimer = setTimeout(guardarDniDrawer, 600);
    });
    $('drwDniNum').addEventListener('change', guardarDniDrawer);
  }

  $('drwTelefono').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    const raw = $('drwTelefono').value.trim();
    const val = raw ? normalizePhones(raw) : '';
    if (raw && !val) { $('drwTelefono').value = telefonoDe(p); return snack('Teléfono inválido (6 a 15 dígitos)', 3500); }
    p.telefono = val; p.celular = val;
    render(true);
    renderDrawerContent(p.id);
    await cloudPatch(p.id, { telefono: val, celular: val }, { telefono: !!val });
    snack('Teléfono guardado ✓', 1500, true);
  });

  $('drwCorreo').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    const raw = $('drwCorreo').value.trim().toLowerCase();
    if (raw && !EMAIL_RE.test(raw)) { $('drwCorreo').value = p.correo || ''; return snack('Correo inválido', 3500); }
    p.correo = raw;
    render(false);
    await cloudPatch(p.id, { correo: raw }, { correo: !!raw });
    snack('Correo guardado ✓', 1500, true);
  });

  $('drwFecha').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    const iso = $('drwFecha').value;
    const fmt = iso ? fmtFecha(iso) : '';
    p.fechaRegistro = fmt;
    render(true);
    renderDrawerContent(p.id);
    await cloudPatch(p.id, { fechaRegistro: fmt }, { fechaRegistro: !!fmt });
    procesarVencimientos3Dias();
  });

  $('drwEstado').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    await cambiarEstadoProspecto(p, $('drwEstado').value);
  });

  $('drwRecupero').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    const val = $('drwRecupero').value === 'Sí';
    p.recuperable = val;
    render(true);
    renderDrawerContent(p.id);
    await cloudPatch(p.id, { recuperable: val }, { recuperable: true });
    snack(val ? 'Movido a Recuperables ✓' : 'Quitado de Recuperables ✓', 1800, true);
  });

  $('drwSede').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    p.sede = $('drwSede').value;
    render(true);
    renderDrawerContent(p.id);
    await cloudPatch(p.id, { sede: p.sede }, { sede: true });
    snack('Sede actualizada ✓', 1500, true);
  });

  $('drwModEst').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    p.modalidadEstudio = $('drwModEst').value;
    render(true);
    renderDrawerContent(p.id);
    await cloudPatch(p.id, { modalidadEstudio: p.modalidadEstudio }, { modalidadEstudio: true });
    snack('Modalidad actualizada ✓', 1500, true);
  });

  $('drwCarrera').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    p.carrera = $('drwCarrera').value;
    render(true);
    await cloudPatch(p.id, { carrera: p.carrera }, { carrera: true });
    snack('Carrera actualizada ✓', 1500, true);
  });

  $('drwModIng').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    p.modalidadIngreso = $('drwModIng').value;
    render(false);
    await cloudPatch(p.id, { modalidadIngreso: p.modalidadIngreso }, { modalidadIngreso: true });
    snack('Modalidad de ingreso actualizada ✓', 1500, true);
  });

  if ($('drwConvalidacion')) {
    $('drwConvalidacion').addEventListener('change', async () => {
      const p = prospects.find((x) => x.id === activeDrawerId);
      if (!p) return;
      p.convalidacion = $('drwConvalidacion').value;
      render(false);
      await cloudPatch(p.id, { convalidacion: p.convalidacion }, { convalidacion: true });
      snack('Convalidación actualizada ✓', 1500, true);
    });
  }

  $('drwDni').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    p.dniEstado = $('drwDni').value;
    render(false);
    await cloudPatch(p.id, { dniEstado: p.dniEstado }, { dniEstado: true });
    snack('Estado DNI actualizado ✓', 1500, true);
  });

  $('drwCert').addEventListener('change', async () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    p.certificadoEstado = $('drwCert').value;
    render(false);
    await cloudPatch(p.id, { certificadoEstado: p.certificadoEstado }, { certificadoEstado: true });
    snack('Estado Certificado actualizado ✓', 1500, true);
  });

  $('drwCompromiso').addEventListener('change', () => {
    if (activeDrawerId) setCompromiso(activeDrawerId, $('drwCompromiso').value);
  });

  $('drwHora').addEventListener('change', () => {
    if (activeDrawerId) setHora(activeDrawerId, $('drwHora').value);
  });

  async function addNoteFromDrawer() {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    const txt = $('drwNuevaNota').value.trim();
    if (!txt) return;
    const now = new Date();
    const stamp = `${pad(now.getDate())}/${pad(now.getMonth() + 1)} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    const quien = ((cloud.cfg && cloud.cfg.user) || 'Agente').split(' ')[0];
    const entry = `[${stamp} - ${quien}]: ${txt}`;
    const updated = p.notas ? `${entry} | ${p.notas}` : entry;
    $('drwNuevaNota').value = '';
    await saveNote(p, updated);
    render(false);
  }

  $('drwAddNotaBtn').addEventListener('click', addNoteFromDrawer);
  $('drwNuevaNota').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); addNoteFromDrawer(); }
  });

  $('drwDeleteBtn').addEventListener('click', () => {
    const p = prospects.find((x) => x.id === activeDrawerId);
    if (!p) return;
    if (!confirm('¿Eliminar definitivamente a ' + p.nombres + '?')) return;
    if (!cloud.demo) {
      API.deleteOne(p.id).then(() => {
        prospects = prospects.filter((x) => x.id !== p.id);
        closeDrawer();
        render(true);
        snack('Prospecto eliminado ✓', 3000, true);
      }).catch(() => snack('Error al eliminar', 3500));
    } else {
      prospects = prospects.filter((x) => x.id !== p.id);
      closeDrawer();
      render(true);
      snack('Prospecto eliminado ✓ (demo)', 3000, true);
    }
  });

  /* ==================== 8. RENDER DE TABLA COMPACTA ==================== */
  function skeletonRow() {
    const tr = el('tr', 'skel');
    for (let i = 0; i <= COLS.length; i++) { const td = el('td'); td.append(el('span')); tr.append(td); }
    return tr;
  }

  function render(refreshOpts) {
    if (refreshOpts) refreshSelects();
    renderKpis();
    document.querySelectorAll('#heads th').forEach((th) => {
      const ar = th.querySelector('.arrow');
      if (ar) ar.textContent = th.dataset.key === sort.key ? (sort.dir === 1 ? '▲' : '▼') : '';
    });

    const rows = view();
    const tbody = $('body');
    if (cloud.loading) {
      tbody.replaceChildren(...Array.from({ length: 8 }, skeletonRow));
      $('count').textContent = 'Cargando alumnos desde Google Sheets…';
      return;
    }
    if (!rows.length) {
      const tr = el('tr');
      const td = el('td', 'empty', prospects.length
        ? 'Ningún alumno coincide con los filtros.'
        : 'Aún no hay alumnos. Pulsa «Importar Excel / CSV» arriba para cargar el reporte de CampusAdmin o pulsa «Ejemplo».');
      td.colSpan = COLS.length + 1; tr.append(td); tbody.replaceChildren(tr);
    } else {
      const frag = document.createDocumentFragment();
      const firstUnpinned = rows.findIndex((p) => !cobro(p));

      rows.forEach((p, idx) => {
        const cob = cobro(p);
        const est = nivel(p);
        const tr = el('tr');
        tr.dataset.id = p.id;
        if (saving.has(p.id)) tr.classList.add('saving');
        if (cob) tr.classList.add('row-alert');
        if (esRecuperable(p)) tr.classList.add('rec-row');
        if (activeDrawerId === p.id) tr.classList.add('is-selected');
        if (idx > 0 && idx === firstUnpinned) tr.classList.add('pin-end');

        tr.addEventListener('click', () => openDrawer(p.id));

        tr.append(el('td', 'n', String(idx + 1)));

        const tdNom = el('td', 'name');
        const stackNom = el('div', 'cell-stack');
        const mainNom = el('span', 'main-txt', p.nombres || '');
        mainNom.title = p.nombres || '';
        const subNom = el('div', 'sub-txt');
        const fReg = fechaISO(p.fechaRegistro) ? fmtFecha(fechaISO(p.fechaRegistro)) : (p.fechaRegistro || '');
        if (fReg) subNom.append(document.createTextNode(fReg));
        if (p.numeroDni) subNom.append(el('span', 'mini-chip', `DNI ${p.numeroDni}`));
        if (esRecuperable(p)) subNom.append(el('span', 'mini-chip rec', 'Recuperable'));
        if (p.notas) subNom.append(el('span', 'mini-chip', 'Con notas'));
        stackNom.append(mainNom, subNom);
        tdNom.append(stackNom);
        tr.append(tdNom);

        const tdTel = el('td', 'phone');
        const cellTel = el('div', 'cell');
        const telTxt = el('span', '', telefonoDe(p) || EMPTY);
        telTxt.style.fontWeight = '600';
        if (!telefonoDe(p)) telTxt.style.color = 'var(--faint)';
        cellTel.append(telTxt);
        if (p.intentosLlamada > 0) cellTel.append(el('span', 'call-badge', `${p.intentosLlamada}×`));
        const num = waNumber(p);
        const call = iconBtn('button', 'phone', 'call', 'Copiar teléfono y abrir Five9');
        if (!num) call.disabled = true;
        call.addEventListener('click', (e) => { e.stopPropagation(); dialInFive9(p); });
        cellTel.append(call);

        const waBtn = iconBtn('button', 'wa', 'wa wa-trigger', 'Plantillas de WhatsApp');
        waBtn.addEventListener('click', (e) => { e.stopPropagation(); openWaMenu(p, waBtn); });
        cellTel.append(waBtn);
        tdTel.append(cellTel);
        tr.append(tdTel);

        const tdCar = el('td');
        const stackCar = el('div', 'cell-stack');
        const mainCar = el('span', 'main-txt', p.carrera || EMPTY);
        mainCar.title = p.carrera || '';
        if (!p.carrera) mainCar.style.color = 'var(--faint)';
        const subCar = el('div', 'sub-txt');
        if (p.sede) subCar.append(el('span', 'mini-chip', p.sede));
        if (p.modalidadEstudio) subCar.append(document.createTextNode(p.modalidadEstudio));
        stackCar.append(mainCar, subCar);
        tdCar.append(stackCar);
        tr.append(tdCar);

        const tdEst = el('td');
        const btnEst = el('button', 'estado-badge estado-' + est, est + ' ');
        btnEst.type = 'button';
        btnEst.title = 'Cambiar estado';
        btnEst.append(el('span', 'chevron', '▾'));
        btnEst.addEventListener('click', (e) => { e.stopPropagation(); openEstadoMenu(p, btnEst); });
        tdEst.append(btnEst);
        tr.append(tdEst);

        const tdAlert = el('td');
        const vig = vigenciaRegistro(p);
        const sEx = seguimientoExamen(p);
        if (cob) {
          tdAlert.append(el('span', 'badge b-vence', cobroTxt(cob)));
          if (cob.dias > 0) tdAlert.append(el('small', 'late', `${cob.dias}d`));
        } else if (vig) {
          const clsMap = {
            vencido: 'b-vig-exp',
            hoy: 'b-vig-hoy',
            vigente: vig.restantes === 1 ? 'b-vig-warn' : 'b-vig-ok'
          };
          tdAlert.append(el('span', 'badge ' + clsMap[vig.estado], vig.texto));
        } else if (sEx) {
          const clsEx = {
            pendiente: 'b-vig-warn',
            hoy: 'b-vig-hoy',
            vigente: 'b-vig-ok'
          };
          tdAlert.append(el('span', 'badge ' + clsEx[sEx.estado], sEx.texto));
        } else {
          tdAlert.classList.add('sd');
          tdAlert.textContent = EMPTY;
        }
        tr.append(tdAlert);

        const tdComp = el('td');
        const cellComp = el('div', 'cell');
        cellComp.style.justifyContent = 'space-between';
        const compSpan = el('span', '', fc(p) ? fmtFecha(fc(p)) : 'Sin compromiso');
        compSpan.style.fontSize = '12px';
        compSpan.style.color = fc(p) ? 'var(--ink)' : 'var(--faint)';
        const btnFicha = el('button', 'btn-ficha', 'Ficha →');
        btnFicha.type = 'button';
        btnFicha.addEventListener('click', (e) => { e.stopPropagation(); openDrawer(p.id); });
        cellComp.append(compSpan, btnFicha);
        tdComp.append(cellComp);
        tr.append(tdComp);

        frag.append(tr);
      });
      tbody.replaceChildren(frag);
    }
    const total = prospects.length;
    $('count').textContent = rows.length === total ? `${total} prospectos` : `Mostrando ${rows.length} de ${total}`;
  }

  /* ==================== 9. EXPORTAR & DEMO ==================== */
  function exportXlsx() {
    const rows = view();
    if (!rows.length) return alert('No hay filas que exportar.');
    const headers = ['#', 'Nombre', 'N° DNI', 'Correo', 'Teléfono', 'F. Registro', 'Sede', 'Carrera', 'Mod. Estudio', 'Mod. Ingreso', 'Convalidación', 'Estado Actual', 'Recupero', 'DNI (Estado)', 'Certificado', 'Fecha Compromiso', 'Hora Aviso', 'Intentos Llamada', 'Dueño', 'Notas'];
    const data = rows.map((p, idx) => [
      idx + 1, p.nombres || '', p.numeroDni || '', p.correo || '', telefonoDe(p), p.fechaRegistro || '', p.sede || '', p.carrera || '', p.modalidadEstudio || '', p.modalidadIngreso || '', p.convalidacion || '', nivel(p), p.recuperable ? 'Sí' : 'No', p.dniEstado || '', p.certificadoEstado || '', fmtFecha(fc(p)), compromisosHora[p.id] || '', p.intentosLlamada || 0, p.owner || '', p.notas || ''
    ]);
    const ws = XLSX.utils.aoa_to_sheet([headers, ...data]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Prospectos');
    XLSX.writeFile(wb, `CRM_Admision_${hoyISO()}.xlsx`);
  }

  function exportCsv() {
    const rows = view();
    if (!rows.length) return alert('No hay filas que exportar.');
    const headers = ['Nombre', 'N° DNI', 'Correo', 'Teléfono', 'Fecha Registro', 'Sede', 'Carrera', 'Mod. Estudio', 'Mod. Ingreso', 'Convalidación', 'Estado Actual', 'DNI', 'Certificado', 'Recupero', 'Fecha Compromiso', 'Hora Aviso', 'Intentos Llamada', 'Dueño', 'Notas'];
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [headers.join(';')];
    rows.forEach((p) => lines.push([
      p.nombres, p.numeroDni || '', p.correo, telefonoDe(p), p.fechaRegistro, p.sede, p.carrera, p.modalidadEstudio, p.modalidadIngreso, p.convalidacion || '', nivel(p), p.dniEstado, p.certificadoEstado, p.recuperable ? 'Sí' : 'No', fmtFecha(fc(p)), compromisosHora[p.id] || '', p.intentosLlamada || 0, p.owner, p.notas
    ].map(esc).join(';')));
    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const a = el('a'); a.href = URL.createObjectURL(blob); a.download = `crm_admision_${hoyISO()}.csv`; a.click();
  }

  function loadDemo() {
    const hoy = hoyISO();
    prospects = [
      { id: 'caceres huaman elias abel', nombres: 'CACERES HUAMAN ELIAS ABEL', numeroDni: '77345071', correo: 'elias.caceres@gmail.com', telefono: '987654321', fechaRegistro: '01/12/2026', sede: 'LIMA SUR', carrera: 'INGENIERÍA DE SISTEMAS', modalidadEstudio: 'PRESENCIAL', modalidadIngreso: 'EXAMEN PREFERENTE', convalidacion: '', estado: 'Inscrito', pagoInscripcion: true, postulante: false, ingresante: false, matricula: false, dniEstado: 'Aprobado por Admisión', certificadoEstado: 'Pendiente', notas: 'Pendiente pago de inscripción antes del jueves', compromiso: hoy, recuperable: false },
      { id: 'quispe mamani rosa elena', nombres: 'QUISPE MAMANI ROSA ELENA', numeroDni: '74589632', correo: 'rosa.quispe@hotmail.com', telefono: '912345678', fechaRegistro: '28/11/2026', sede: 'LIMA NORTE', carrera: 'ADMINISTRACIÓN DE EMPRESAS', modalidadEstudio: 'SEMIPRESENCIAL', modalidadIngreso: 'TRASLADO EXTERNO', convalidacion: 'CON', estado: 'Matriculado', pagoInscripcion: true, postulante: true, ingresante: true, matricula: true, dniEstado: 'Aprobado por Admisión', certificadoEstado: 'Aprobado por Admisión', notas: 'Proceso completo', recuperable: false }
    ];
    cloud.demo = true; setState('demo');
    showBar('info', 'Estás viendo datos de ejemplo (no se guardan en Google Sheets)', '', [['Volver a la nube', () => { cloud.demo = false; loadAll(); }, true]]);
    rebuildCompromisos(); render(true);
    procesarVencimientos3Dias();
  }

  /* ==================== 10. DIÁLOGOS & EVENTOS ==================== */
  // Modal de Tarifas y Plazo de Campaña (Plantillas WhatsApp)
  function openCampanaDialog() {
    if ($('cmpInscripcion')) $('cmpInscripcion').value = campanaCfg.inscripcion;
    if ($('cmpMatricula')) $('cmpMatricula').value = campanaCfg.matricula;
    if ($('cmpPension')) $('cmpPension').value = campanaCfg.pension;
    if ($('campanaDlg') && !$('campanaDlg').open) $('campanaDlg').showModal();
  }

  if ($('btnCampana')) $('btnCampana').addEventListener('click', openCampanaDialog);
  if ($('cmpCancel')) $('cmpCancel').addEventListener('click', () => $('campanaDlg').close());
  if ($('campanaForm')) {
    $('campanaForm').addEventListener('submit', (ev) => {
      ev.preventDefault();
      campanaCfg = {
        inscripcion: $('cmpInscripcion').value.trim() || CAMPANA_DEFAULTS.inscripcion,
        matricula: $('cmpMatricula').value.trim() || CAMPANA_DEFAULTS.matricula,
        pension: $('cmpPension').value.trim() || CAMPANA_DEFAULTS.pension
      };
      localStorage.setItem(CAMPANA_KEY, JSON.stringify(campanaCfg));
      renderCampanaFooter();
      $('campanaDlg').close();
      snack('Tarifas y plazo actualizados en las plantillas de WhatsApp ✓', 3000, true);
    });
  }

  const cfgMsg = (kind, text) => { const m = $('cfgMsg'); m.className = 'msg ' + kind; m.textContent = text; };
  function openCloudDialog() {
    const c = cloud.cfg || {};
    $('cfgUrl').value = c.url || '';
    $('cfgToken').value = c.token || '';
    $('cfgUser').value = c.user || '';
    $('cfgScope').value = c.scope || 'mine';
    cfgMsg('', '');
    if (!$('cloudDlg').open) $('cloudDlg').showModal();
  }
  $('cloudPill').addEventListener('click', openCloudDialog);
  $('cfgCancel').addEventListener('click', () => $('cloudDlg').close());

  function poblarCarrerasModal() {
    const sede = $('nvoSede').value;
    const modEst = $('nvoModEst').value;
    const select = $('nvoCarrera');
    const warn = $('nvoCarreraWarn');
    select.innerHTML = '<option value="">Selecciona carrera</option>';
    warn.style.display = 'none';
    if (!sede || !modEst) return;
    if (sede === 'LIMA NORTE' && modEst === 'A DISTANCIA') {
      warn.style.display = 'block';
      return;
    }
    const carreras = carrerasPara(sede, modEst);
    carreras.forEach((c) => { const op = el('option', '', c); op.value = c; select.append(op); });
  }

  function openNuevoDialog() {
    if (!API.isConfigured(cloud.cfg)) return openCloudDialog();
    $('nvoFecha').value = hoyISO();
    $('nvoNombres').value = '';
    if ($('nvoDniNum')) $('nvoDniNum').value = '';
    $('nvoCorreo').value = '';
    $('nvoTelefono').value = '';
    $('nvoSede').value = '';
    $('nvoCarrera').value = '';
    $('nvoModEst').value = '';
    $('nvoModIng').value = '';
    if ($('nvoConvalidacion')) $('nvoConvalidacion').value = '';
    $('nvoEstado').value = 'Registrado';
    $('nvoDni').value = '';
    $('nvoCert').value = '';
    $('nvoRecupero').value = 'No';
    $('nvoCompromiso').value = '';
    $('nvoHora').value = '';
    $('nvoNotas').value = '';
    $('nuevoMsg').className = 'msg';
    $('nuevoMsg').textContent = '';
    $('nvoCarreraWarn').style.display = 'none';
    if (!$('nuevoDlg').open) $('nuevoDlg').showModal();
  }
  $('btnNuevo').addEventListener('click', openNuevoDialog);
  $('nuevoCancel').addEventListener('click', () => $('nuevoDlg').close());
  $('nvoSede').addEventListener('change', poblarCarrerasModal);
  $('nvoModEst').addEventListener('change', poblarCarrerasModal);

  $('cloudForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const next = {
      url: $('cfgUrl').value.trim(),
      token: $('cfgToken').value.trim(),
      user: $('cfgUser').value.trim().replace(/\s+/g, ' '),
      scope: $('cfgScope').value
    };
    const btn = $('cfgSave'); btn.disabled = true; btn.textContent = 'Conectando…'; cfgMsg('', 'Verificando conexión…');
    try {
      await API.check(next);
      cloud.cfg = API.setConfig(next);
      cfgMsg('ok', 'Conexión correcta ✓');
      $('cloudDlg').close();
      await loadAll();
    } catch (e) {
      cfgMsg('err', e.message || String(e));
    } finally { btn.disabled = false; btn.textContent = 'Conectar y Guardar'; }
  });

  $('nuevoForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const btn = $('nuevoSave'); btn.disabled = true; btn.textContent = 'Guardando…';
    const nombres = $('nvoNombres').value.trim();
    if (!nombres) { btn.disabled = false; btn.textContent = 'Guardar Prospecto'; return snack('Nombres y Apellidos es obligatorio', 3500); }
    const id = norm(nombres);
    const existente = prospects.find((p) => p.id === id);
    if (existente) { btn.disabled = false; btn.textContent = 'Guardar Prospecto'; return snack('Ya existe un prospecto con ese nombre', 3500); }
    const estado = $('nvoEstado').value;
    const recupero = $('nvoRecupero').value === 'Sí';
    const numeroDni = $('nvoDniNum') ? cleanDni($('nvoDniNum').value) : '';
    const convalidacion = $('nvoConvalidacion') ? $('nvoConvalidacion').value : '';
    const nuevo = {
      id,
      nombres: nombres.toUpperCase(),
      numeroDni,
      correo: $('nvoCorreo').value.trim().toLowerCase(),
      telefono: normalizePhones($('nvoTelefono').value) || '',
      fechaRegistro: (() => { const v = $('nvoFecha').value; if (!v) return fmtFecha(hoyISO()); const [y, m, d] = String(v).split('-'); return `${d}/${m}/${y}`; })(),
      sede: ($('nvoSede').value || '').toUpperCase() || '',
      carrera: $('nvoCarrera').value || '',
      modalidadEstudio: $('nvoModEst').value || '',
      modalidadIngreso: $('nvoModIng').value || '',
      convalidacion,
      estado,
      pagoInscripcion: estado === 'Inscrito',
      postulante: estado === 'Postulante',
      ingresante: estado === 'Ingresante',
      matricula: estado === 'Matriculado',
      dniEstado: $('nvoDni').value || '',
      certificadoEstado: $('nvoCert').value || '',
      recuperable: recupero,
      compromiso: $('nvoCompromiso').value || '',
      compromisoHora: $('nvoHora').value || '',
      notas: $('nvoNotas').value || '',
      owner: cloud.cfg.user || 'Agente',
      manual: {
        estado: true,
        numeroDni: !!numeroDni,
        telefono: !!$('nvoTelefono').value.trim(),
        correo: !!$('nvoCorreo').value.trim(),
        convalidacion: !!convalidacion
      }
    };
    try {
      showBar('busy', 'Guardando nuevo prospecto…', nombres);
      await API.importRecords([nuevo]);
      hideBar();
      $('nuevoDlg').close();
      snack(`Prospecto "${nombres}" creado ✓`, 3000, true);
      await loadAll();
    } catch (err) {
      hideBar();
      $('nuevoMsg').className = 'msg err';
      $('nuevoMsg').textContent = err.message || String(err);
    } finally { btn.disabled = false; btn.textContent = 'Guardar Prospecto'; }
  });

  $('btnRefresh').addEventListener('click', () => loadAll());
  $('btnXlsx').addEventListener('click', exportXlsx);
  $('btnCsv').addEventListener('click', exportCsv);
  $('btnDemo').addEventListener('click', loadDemo);
  $('globalSearch').addEventListener('input', (e) => { globalQuery = e.target.value; render(false); });
  $('filtroMes').addEventListener('change', () => render(false));
  $('btnClearFilters').addEventListener('click', () => {
    Object.keys(filters).forEach((k) => delete filters[k]);
    activeKpi = ''; globalQuery = '';
    $('globalSearch').value = ''; $('filtroMes').value = '';
    $('btnRecView').classList.remove('open');
    $('btnRecView').textContent = 'Ver Recuperables';
    document.querySelectorAll('#filters input, #filters select').forEach((n) => (n.value = ''));
    render(false);
  });
  $('btnRecView').addEventListener('click', () => {
    toggleKpiFilter('Recuperables');
  });
  $('btnClear').addEventListener('click', async () => {
    if (cloud.demo) { cloud.demo = false; return loadAll(); }
    if (!API.isConfigured(cloud.cfg)) return openCloudDialog();
    if (!confirm(`Se borrarán de Google Sheets solo los alumnos asignados a «${cloud.cfg.user}». ¿Continuar?`)) return;
    try {
      const r = await API.removeMine();
      snack(`Se borraron ${r.removed} alumnos tuyos.`, 4500, true);
      await loadAll();
    } catch (e) { snack('Error: ' + e.message, 6000); }
  });

  document.querySelectorAll('[data-ico]').forEach((n) => n.replaceChildren(icon(n.dataset.ico, 15)));
  buildHead();
  renderCampanaFooter();

  (async function boot() {
    loadOfflineQueue();
    try { dashCfg = { meta: 0, ...JSON.parse(localStorage.getItem(DASH_KEY) || '{}') }; } catch (_) {}
    $('dashMeta').value = dashCfg.meta || '';
    cloud.cfg = API.getConfig();
    if (!API.isConfigured(cloud.cfg)) { setState('noconfig'); render(true); openCloudDialog(); return; }
    await loadAll();
  })();
})();

function applySavedTheme() {
  const isDark = localStorage.getItem('crm_theme') === 'dark';
  document.body.classList.toggle('dark-mode', isDark);
  const btn = document.getElementById('themeToggleBtn');
  if (btn) btn.textContent = isDark ? 'Modo Claro' : 'Modo Oscuro';
}

function toggleTheme() {
  const isDark = !document.body.classList.contains('dark-mode');
  document.body.classList.toggle('dark-mode', isDark);
  localStorage.setItem('crm_theme', isDark ? 'dark' : 'light');
  const btn = document.getElementById('themeToggleBtn');
  if (btn) btn.textContent = isDark ? 'Modo Claro' : 'Modo Oscuro';
}

document.addEventListener('DOMContentLoaded', applySavedTheme);
applySavedTheme();