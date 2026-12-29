/**
 * Radio&Tv · proxy de audio (Cloudflare Worker)
 *
 * Las emisoras de radio que no mandan `Access-Control-Allow-Origin` no pueden
 * pasar por Web Audio: el ecualizador, el visualizador y la grabación se quedan
 * fuera (y con el ecualizador activado, que es lo normal en escritorio, el
 * <audio crossorigin> ni siquiera carga). Este Worker descarga el stream y lo
 * devuelve con CORS para que el navegador pueda leerlo.
 *
 * Solo audio en directo:
 *   GET /?url=<URL codificada>
 * - http/https únicamente, sin hosts privados (nada de localhost, 10.x, 169.254…).
 * - La respuesta debe traer un Content-Type de audio (audio/* salvo los tipos
 *   de lista tipo mpegurl/scpls, o application/ogg). Cualquier otra cosa: 415.
 *   Así el Worker no sirve para vídeo ni para descargar otros archivos.
 * - Si la petición trae Origin y no es el de la web (https://radio-tvaow.github.io),
 *   se rechaza con 403. Sin Origin (curl, pruebas) se atiende.
 * - No guarda nada: cada petición es un stream que se reenvía tal cual, con
 *   Cache-Control: no-store. Reenvía Range y User-Agent del navegador.
 *
 * Se despliega con la API de Cloudflare (ver INSTALAR.md). El nombre del
 * Worker es `rtv-audio-proxy` y su URL queda en AUDIO_PROXY (AppJs.html).
 */

const SITE_ORIGINS = ['https://radio-tvaow.github.io'];
const DEFAULT_TIMEOUT_MS = 15000;   // espera a las cabeceras de la emisora

const EXPOSE_HEADERS = [
  'Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges',
  'icy-name', 'icy-description', 'icy-genre', 'icy-url', 'icy-br', 'icy-pub',
  'ice-audio-info'
].join(', ');

/** Tipos que sí son audio en directo (misma regla que isAudioContentType en AppJs.html). */
export function isAudioType(value) {
  const c = String(value || '').split(';')[0].trim().toLowerCase();
  if (c === 'application/ogg') { return true; }
  if (!c.startsWith('audio/')) { return false; }
  return !/mpegurl|scpls|x-pls|playlist|x-m4u/.test(c);
}

/** Hosts a los que el Worker no debe poder llegar (red local, metadatos del cloud…). */
export function isBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) { return true; }
  if (h === 'localhost' || h === 'metadata.google.internal') { return true; }
  if (/\.(localhost|local|internal|lan|home|home\.arpa|intranet|corp)$/.test(h)) { return true; }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const a = Number(m[1]), b = Number(m[2]);
    if (a === 0 || a === 10 || a === 127 || a >= 224) { return true; }
    if (a === 169 && b === 254) { return true; }          // link-local / metadatos
    if (a === 172 && b >= 16 && b <= 31) { return true; }
    if (a === 192 && b === 168) { return true; }
    if (a === 100 && b >= 64 && b <= 127) { return true; } // CGNAT
    return false;
  }
  if (h.includes(':')) {
    if (h === '::' || h === '::1') { return true; }
    if (/^f[cd]/.test(h)) { return true; }                 // fc00::/7
    if (/^fe[89ab]/.test(h)) { return true; }              // fe80::/10
    if (/^::ffff:/.test(h)) { return isBlockedHost(h.split(':').pop()); }
    return false;
  }
  if (/^\d+$/.test(h)) { return true; }                    // 2130706433 y similares
  return false;
}

function ownCors(origin) {
  return origin && SITE_ORIGINS.includes(origin) ? origin : '*';
}

function textResponse(status, message, origin, extra) {
  const headers = Object.assign({
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  }, extra || {});
  if (origin !== null) {
    headers['Access-Control-Allow-Origin'] = ownCors(origin);
    headers['Vary'] = 'Origin';
  }
  return new Response(message, { status, headers });
}

export default {
  async fetch(request, env) {
    const reqUrl = new URL(request.url);
    const origin = request.headers.get('Origin') || '';

    // Origen ajeno: se niega sin dar CORS (así otras webs no usan el proxy).
    if (origin && !SITE_ORIGINS.includes(origin)) {
      return textResponse(403, 'Origen no permitido. Este proxy es solo para Radio&Tv.', null);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': ownCors(origin),
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range, If-Range',
          'Access-Control-Max-Age': '86400',
          'Vary': 'Origin'
        }
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return textResponse(405, 'Método no permitido.', origin, { Allow: 'GET, HEAD, OPTIONS' });
    }

    const raw = reqUrl.searchParams.get('url');
    if (!raw) {
      return textResponse(400, 'Radio&Tv · proxy de audio. Uso: ?url=https://… (solo audio en directo).', origin);
    }

    let target;
    try { target = new URL(raw); } catch (e) { target = null; }
    if (!target || (target.protocol !== 'http:' && target.protocol !== 'https:')) {
      return textResponse(400, 'La URL debe empezar por http:// o https://.', origin);
    }
    if (isBlockedHost(target.hostname)) {
      return textResponse(403, 'Esa dirección no es pública.', origin);
    }

    const timeoutMs = Number(env && env.UPSTREAM_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
    const ac = new AbortController();
    const timer = setTimeout(function () { ac.abort(); }, timeoutMs);

    const fwd = new Headers();
    const ua = request.headers.get('User-Agent');
    if (ua) { fwd.set('User-Agent', ua); }
    const range = request.headers.get('Range');
    if (range) { fwd.set('Range', range); }
    fwd.set('Accept', 'audio/*, application/ogg, */*;q=0.1');

    let upstream;
    try {
      upstream = await fetch(target.toString(), {
        method: request.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: fwd,
        redirect: 'follow',
        signal: ac.signal,
        cf: { cacheEverything: false, cacheTtl: 0 }
      });
    } catch (e) {
      clearTimeout(timer);
      const aborted = ac.signal.aborted;
      return textResponse(aborted ? 504 : 502,
        aborted ? 'La emisora tardó demasiado en responder.' : 'No se pudo conectar con la emisora.',
        origin);
    }
    clearTimeout(timer);   // el cuerpo sigue en streaming sin límite de tiempo

    const cors = {
      'Access-Control-Allow-Origin': ownCors(origin),
      'Access-Control-Expose-Headers': EXPOSE_HEADERS,
      'Cache-Control': 'no-store',
      'Vary': 'Origin'
    };

    if (!upstream.ok) {
      try { if (upstream.body) { await upstream.body.cancel(); } } catch (e) { /* noop */ }
      return textResponse(upstream.status, 'La emisora respondió HTTP ' + upstream.status + '.', origin, {
        'Access-Control-Allow-Origin': ownCors(origin),
        'Access-Control-Expose-Headers': EXPOSE_HEADERS
      });
    }

    const ctype = upstream.headers.get('Content-Type') || '';
    if (!isAudioType(ctype)) {
      try { if (upstream.body) { await upstream.body.cancel(); } } catch (e) { /* noop */ }
      return textResponse(415, 'Esa dirección no devuelve audio (' + (ctype || 'sin Content-Type') + ').',
        origin, { 'Access-Control-Allow-Origin': ownCors(origin) });
    }

    const out = new Headers(cors);
    out.set('Content-Type', ctype);
    ['Content-Length', 'Content-Range', 'Accept-Ranges'].forEach(function (k) {
      const v = upstream.headers.get(k);
      if (v) { out.set(k, v); }
    });
    upstream.headers.forEach(function (v, k) {
      if (/^(icy-|ice-audio-info)/i.test(k)) { out.set(k, v); }
    });

    return new Response(request.method === 'HEAD' ? null : upstream.body, {
      status: upstream.status,
      headers: out
    });
  }
};
