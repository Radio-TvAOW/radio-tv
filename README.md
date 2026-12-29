# Radio&Tv

Directorio de emisoras de radio y canales de TV en abierto (TDT), con reproductor,
favoritos, historial, ecualizador donde la fuente lo permite, envío a Chromecast
y búsqueda en lenguaje natural (con Apps Script + Gemini).

Se publica con GitHub Pages en https://radio-tvaow.github.io/radio-tv/
(repo `Radio-TvAOW/radio-tv`, organización de la cuenta `serafinesteseratufin`).

## Qué hay aquí

| Archivo | Qué es |
|---|---|
| `index.html` | **La web entera.** Lleva el CSS y el JavaScript incrustados, y la lista de canales propios en `window.TV_RADIO`. Es lo que se sirve. |
| `manifest.json` | Manifiesto de la app instalable: nombre, colores e iconos de 192 y 512 px. |
| `favicon.ico` | Icono clásico 16/32/48, en la raíz del sitio, para Safari y navegadores antiguos. |
| `apple-touch-icon.png` | El mismo icono de iOS, en la raíz del sitio. |
| `assets/favicon-32.png` · `assets/favicon-64.png` | Iconos de la pestaña y de los marcadores. |
| `assets/apple-touch-icon-180.png` | Icono al "Añadir a pantalla de inicio" en iPhone/iPad. |
| `assets/icono-192.png` · `assets/icono-512.png` | Iconos del manifiesto. |
| `assets/og.png` | Vista previa al compartir el enlace (1200×630). |
| `tools/cors-check.mjs` | Comprueba cada lunes qué fuentes permiten CORS y si su servidor responde. |
| `.github/workflows/cors.yml` | Ejecuta lo anterior los lunes a las 04:00 y publica `cors.json`. |
| `cors.json` | Lo genera la tarea. La app lo lee al arrancar. |
| `tools/a11y-audit.py` | Auditoría de contraste y de texto mínimo en los dos temas (para quien edite). |
| `tools/audio-proxy.worker.js` | Worker de Cloudflare que da CORS a emisoras de radio sin CORS (para el ecualizador y la grabación). |

## Importante para quien edite

`index.html` **se genera**; no se edita a mano. La fuente es la pareja
`Index.html` + `AppJs.html` del proyecto, y una vez empaquetada se copia aquí.

**No subir** `AppJs.html`, `Index.html` ni `Code.gs`: su contenido ya está dentro
de `index.html` y duplicarlos sirve código viejo con otro nombre.

## Si la comprobación semanal no publica nada

Settings → Actions → General → Workflow permissions → **Read and write
permissions**.

## Búsqueda en lenguaje natural

El botón ✨ del buscador interpreta frases como «jazz tranquilo para estudiar»
y las traduce a filtros de país, idioma y género. La llamada va al despliegue
de Apps Script (`?action=nl` por JSONP); la clave de Gemini vive en las
Propiedades del script, nunca en este repositorio. Pasos en `INSTALAR.md`
(sección «Búsqueda en lenguaje natural»).

## Proxy de audio (Cloudflare Worker)

Las emisoras que no mandan CORS no pueden pasar por el ecualizador, el
visualizador ni la grabación. Para ellas la app usa, solo cuando hace falta,
`https://rtv-audio-proxy.jrgmartn.workers.dev/?url=<emisora>` (constante
`AUDIO_PROXY` en `AppJs.html`; su código es `tools/audio-proxy.worker.js`).
Solo radio en directo, solo audio, solo el Origin del sitio. Detalles en
`INSTALAR.md` → «Proxy de audio».

## Aviso si falla el proxy de audio

Un Worker vigilante (`rtv-audio-watch`, código `tools/audio-watch.worker.js`)
corre cada 10 minutos y prueba emisoras reales sin CORS a través del proxy. Si
el proxy no responde o no devuelve audio, avisa por Telegram con el bot
[@RadioyTv_bot](https://t.me/RadioyTv_bot); cuando se recupera, avisa también.
El estado se consulta en `https://rtv-audio-watch.jrgmartn.workers.dev/`.

El ecualizador está activado por defecto también en iPhone/iPad (Safari): en
iOS el `AudioContext` se crea y reanuda dentro del toque de reproducir o grabar.
Si la emisora no da CORS, la app usa el proxy de audio. En iPhone el audio que
pasa por Web Audio puede cortarse al bloquear la pantalla; se puede apagar el
ecualizador desde su panel.
