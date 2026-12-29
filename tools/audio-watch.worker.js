/**
 * Radio&Tv · vigilante del proxy de audio (Cloudflare Worker)
 *
 * Cada 10 minutos (Cron Trigger) comprueba que el proxy de audio
 * (`rtv-audio-proxy`) siga sirviendo radio: primero mira que la emisora de
 * sondeo responda de verdad (para no culpar al proxy si la que cae es ella) y
 * luego pide esa emisora a través del proxy con el Origin de la web. En
 * Cloudflare usa la service binding AUDIO_PROXY (un Worker no puede llamar por
 * HTTP a otro de la misma zona: contesta 404); sin binding hace fetch normal.
 *
 * - Si el proxy falla, avisa por Telegram con el bot @RadioyTv_bot.
 * - Si el envío a Telegram falla, no se marca como avisado: se reintenta en la
 *   siguiente pasada.
 * - Mientras siga caído no repite el aviso hasta pasadas 6 h.
 * - Cuando vuelve a funcionar, avisa de la recuperación.
 * - El estado se guarda en el KV ALERT_STATE (binding) para recordar entre
 *   ejecuciones. Los secretos TELEGRAM_BOT_TOKEN y TELEGRAM_CHAT_ID van en el
 *   Worker (nunca en este código).
 * - Cuota de KV: solo se escribe si cambia algo que importe (estado, aviso,
 *   recuperación, detalle) o si el último guardado tiene más de 60 min
 *   (SAVE_EVERY_MS). Antes se escribía en cada pasada: 144 escrituras/día.
 *
 * URL: https://rtv-audio-watch.jrgmartn.workers.dev/
 */

export const PROXY_URL = 'https://rtv-audio-proxy.jrgmartn.workers.dev/';
export const SITE_ORIGIN = 'https://radio-tvaow.github.io';
const PROBE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const DEFAULT_TIMEOUT_MS = 12000;
export const RENOTIFY_MS = 6 * 60 * 60 * 1000;
// Si nada cambia, se guarda el estado (lastCheck) como mucho una vez por hora:
// 24 escrituras/día en vez de 144 (6 por hora del cron */10).
export const SAVE_EVERY_MS = 60 * 60 * 1000;

// Emisoras reales de radio sin CORS que el proxy sí sirve (comprobadas 2026-12-26).
// Se prueban en orden; la primera con la fuente en pie decide. Si una fuente
// deja de estar disponible, se pasa a la siguiente sin avisar de más.
export const PROBE_STATIONS = [
  { name: 'Chillhouse Live', url: 'https://stream.chillhouse-live.com/live' },
  { name: 'Funky Radio', url: 'https://funkyradio.streamingmedia.it/audio.aac' },
  { name: 'Kiss FM Ukrainian', url: 'https://online.kissfm.ua/KissFM_Ukr' }
];

/** Mismos tipos de audio que acepta el proxy (y la app). */
export function isAudioType(value) {
  const c = String(value || '').split(';')[0].trim().toLowerCase();
  if (c === 'application/ogg') { return true; }
  if (!c.startsWith('audio/')) { return false; }
  return !/mpegurl|scpls|x-pls|playlist|x-m4u/.test(c);
}

function headersFor(extra) {
  return Object.assign({ 'User-Agent': PROBE_UA, 'Range': 'bytes=0-2047' }, extra || {});
}

// Pide una URL y solo mira las cabeceras; cierra el cuerpo en cuanto llegan
// (así un stream infinito no se descarga).
async function headOf(url, headers, timeoutMs, fetcher) {
  const ac = new AbortController();
  const timer = setTimeout(function () { ac.abort(); }, timeoutMs);
  try {
    const doFetch = fetcher || fetch;
    const res = await doFetch(url, {
      method: 'GET', headers: headers, redirect: 'follow', signal: ac.signal
    });
    const info = {
      ok: res.status === 200 || res.status === 206,
      status: res.status,
      type: res.headers.get('Content-Type') || '',
      cors: res.headers.get('Access-Control-Allow-Origin') || ''
    };
    try { if (res.body) { await res.body.cancel(); } } catch (e) { /* noop */ }
    return info;
  } catch (e) {
    return { ok: false, status: 0, type: '', cors: '', error: ac.signal.aborted ? 'timeout' : String((e && e.message) || e) };
  } finally {
    clearTimeout(timer);
  }
}

function describe(res) {
  if (!res.status) { return 'sin respuesta' + (res.error ? ' (' + res.error + ')' : ''); }
  return 'HTTP ' + res.status + (res.type ? ' · ' + res.type : '');
}

/**
 * Prueba una emisora: directa (para saber si la emisora está en pie) y a
 * través del proxy. Devuelve { status: 'ok' | 'fail' | 'upstream-down', ... }.
 */
export async function checkStation(env, station, timeoutMs) {
  const ms = timeoutMs || Number(env && env.PROBE_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const direct = await headOf(station.url, headersFor(), ms);
  if (!(direct.ok && isAudioType(direct.type))) {
    return { status: 'upstream-down', detail: station.name + ': la emisora no responde (' + describe(direct) + ')' };
  }
  const proxyBase = (env && env.PROXY_URL) || PROXY_URL;
  const proxyTarget = proxyBase + (proxyBase.indexOf('?') === -1 ? '?' : '&') + 'url=' + encodeURIComponent(station.url);
  // Cloudflare no deja que un Worker pida por HTTP a otro del mismo workers.dev
  // (responde 404). La service binding AUDIO_PROXY invoca el otro Worker
  // directamente; fuera de Cloudflare (pruebas) no existe y se usa fetch.
  const binding = env && env.AUDIO_PROXY && typeof env.AUDIO_PROXY.fetch === 'function' ? env.AUDIO_PROXY : null;
  const viaBinding = binding ? function (u, init) { return binding.fetch(u, init); } : null;
  const proxied = await headOf(proxyTarget, headersFor({ 'Origin': SITE_ORIGIN }), ms, viaBinding);
  const corsOk = proxied.cors === SITE_ORIGIN || proxied.cors === '*';
  if (proxied.ok && isAudioType(proxied.type) && corsOk) {
    return { status: 'ok', detail: station.name + ': ' + describe(proxied) };
  }
  const why = !proxied.ok ? describe(proxied)
    : (!isAudioType(proxied.type) ? 'tipo ' + (proxied.type || 'vacío') : 'sin cabecera CORS para la web');
  return { status: 'fail', detail: station.name + ': el proxy respondió ' + why };
}

/** Recorre las emisoras de sondeo. */
export async function checkProxy(env) {
  const stations = (env && Array.isArray(env.PROBE_STATIONS) && env.PROBE_STATIONS.length)
    ? env.PROBE_STATIONS : PROBE_STATIONS;
  const failures = [];
  let upstreamDown = 0;
  for (let i = 0; i < stations.length; i++) {
    const r = await checkStation(env, stations[i]);
    if (r.status === 'ok') { return { ok: true, unknown: false, station: stations[i].name, detail: r.detail }; }
    if (r.status === 'fail') { failures.push(r.detail); }
    else { upstreamDown++; }
  }
  if (failures.length) {
    return { ok: false, unknown: false, station: '', detail: failures.join(' · ') };
  }
  return { ok: false, unknown: true, station: '', detail: 'Ninguna emisora de sondeo respondió directamente (' + upstreamDown + ').' };
}

/** Envía un mensaje con el bot @RadioyTv_bot. Devuelve true solo si Telegram lo aceptó. */
export async function sendTelegram(env, text) {
  const token = env && env.TELEGRAM_BOT_TOKEN;
  const chat = env && env.TELEGRAM_CHAT_ID;
  if (!token || !chat) { return false; }
  try {
    const res = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: text, disable_web_page_preview: true })
    });
    if (!res.ok) { return false; }
    const data = await res.json().catch(function () { return null; });
    return !!(data && data.ok);
  } catch (e) {
    return false;
  }
}

function fmtDate(ms) {
  try {
    return new Intl.DateTimeFormat('es-ES', {
      timeZone: 'Europe/Madrid', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
    }).format(new Date(ms));
  } catch (e) {
    return new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  }
}

function failureText(result, now) {
  return '⚠️ Radio&Tv · el proxy de audio falla\n' +
    'Comprobado a las ' + fmtDate(now) + ' (hora de Madrid).\n' +
    (result.detail ? 'Motivo: ' + String(result.detail).slice(0, 300) + '\n' : '') +
    'Mientras siga así, las emisoras sin CORS pueden no sonar en el ordenador. Se reintenta cada 10 minutos y solo se repite el aviso cada 6 horas.';
}

function recoveryText(now) {
  return '✅ Radio&Tv · el proxy de audio vuelve a funcionar (' + fmtDate(now) + ', hora de Madrid).';
}

async function loadState(env) {
  try {
    if (env && env.ALERT_STATE) {
      const raw = await env.ALERT_STATE.get('state');
      if (raw) {
        const s = JSON.parse(raw);
        if (s && typeof s === 'object') { return s; }
      }
    }
  } catch (e) { /* noop */ }
  return {};
}

async function saveState(env, state) {
  try {
    if (env && env.ALERT_STATE) { await env.ALERT_STATE.put('state', JSON.stringify(state)); }
  } catch (e) { /* noop */ }
}

/** Campos que cambian el comportamiento o lo que se ve en GET /. */
function firmaEstado(s) {
  return JSON.stringify([
    s.lastStatus || '', s.failing === true, s.since || 0, s.lastAlert || 0,
    s.lastRecovery || 0, s.detail || ''
  ]);
}

/**
 * Guarda el estado solo si cambia algo de firmaEstado() o si el ultimo
 * guardado tiene mas de SAVE_EVERY_MS (latido para que GET / no quede
 * anticuado). Devuelve true si ha escrito.
 */
async function saveIfNeeded(env, prev, next) {
  const cambio = firmaEstado(prev) !== firmaEstado(next);
  const tocaLatido = !prev.lastCheck || (next.lastCheck - prev.lastCheck) >= SAVE_EVERY_MS;
  if (cambio || tocaLatido) { await saveState(env, next); return true; }
  return false;
}

/**
 * Una pasada completa: comprobar, avisar si toca y guardar el estado.
 * Regla: el estado de «avisado» solo se guarda cuando Telegram acepta el
 * mensaje; si el envío falla, se reintenta en la siguiente pasada.
 */
export async function runCheck(env, nowMs) {
  const now = nowMs || Date.now();
  const state = await loadState(env);
  const wasFailing = state.failing === true;
  const result = await checkProxy(env);
  const next = Object.assign({}, state, {
    lastCheck: now,
    lastStatus: result.unknown ? 'unknown' : (result.ok ? 'ok' : 'fail'),
    detail: result.detail || ''
  });

  if (result.unknown) {
    await saveIfNeeded(env, state, next);
    return { action: 'unknown', result: result };
  }

  if (result.ok) {
    if (wasFailing) {
      const sent = await sendTelegram(env, recoveryText(now));
      if (sent) {
        next.failing = false;
        next.since = 0;
        next.lastAlert = 0;
        next.lastRecovery = now;
        await saveIfNeeded(env, state, next);
        return { action: 'recovered', sent: true, result: result };
      }
      await saveIfNeeded(env, state, next);   // sigue constando como caído: se reintenta el aviso de recuperación
      return { action: 'recovery-not-sent', sent: false, result: result };
    }
    next.failing = false;
    await saveIfNeeded(env, state, next);
    return { action: 'ok', result: result };
  }

  // El proxy falla (y al menos una emisora de sondeo está en pie).
  const due = !wasFailing || !state.lastAlert || (now - state.lastAlert >= RENOTIFY_MS);
  if (due) {
    const sent = await sendTelegram(env, failureText(result, now));
    if (sent) {
      next.failing = true;
      next.since = (wasFailing && state.since) ? state.since : now;
      next.lastAlert = now;
      await saveIfNeeded(env, state, next);
      return { action: wasFailing ? 'reminded' : 'alerted', sent: true, result: result };
    }
    await saveIfNeeded(env, state, next);     // sin marcar como avisado: se reintenta en la próxima pasada
    return { action: 'alert-not-sent', sent: false, result: result };
  }
  await saveIfNeeded(env, state, next);
  return { action: 'suppressed', result: result };
}

export default {
  async fetch(request, env) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Método no permitido.', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }
    const state = await loadState(env);
    const body = request.method === 'HEAD' ? null : JSON.stringify({
      service: 'rtv-audio-watch',
      vigilando: (env && env.PROXY_URL) || PROXY_URL,
      // lastCheck es el último guardado en KV: el estado solo se escribe cuando
      // cambia o cada 60 min (SAVE_EVERY_MS), no en cada pasada del cron.
      stateEdadMin: state.lastCheck ? Math.max(0, Math.round((Date.now() - state.lastCheck) / 60000)) : null,
      state: state
    }, null, 2);
    return new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
    });
  },

  async scheduled(event, env, ctx) {
    const run = runCheck(env);
    if (ctx && typeof ctx.waitUntil === 'function') { ctx.waitUntil(run); return; }
    await run;
  }
};
