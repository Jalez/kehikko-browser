/** The pages `bench/smooth.ts` shows, and what the module's page and Chrome's own page note while it runs. */

export const VIEW = { width: 1000, height: 700 }
export const ROUNDS = 15

/* ---------------- The pages. ---------------- */

const REACT = `<!doctype html><title>react</title>
<style>html,body{margin:0;height:100%}body{background:#00c000;color:#fff;font:20px system-ui}</style><p>Ready.</p>
<script>
let i = 0
const colours = ['#c00000', '#0000c0']
const next = () => { document.body.style.background = colours[i++ % 2] }
addEventListener('pointerdown', next)
addEventListener('keydown', next)
</script>`

const LONG = `<!doctype html><title>long</title><style>body{margin:0;font:16px/1.4 system-ui,sans-serif}div{height:100px;padding:8px;box-sizing:border-box}</style>${Array.from(
  { length: 400 },
  (_, i) => `<div style="background:hsl(${(i * 47) % 360},70%,${i % 2 ? 45 : 60}%)">Band ${i}. The quick brown fox jumps over the lazy dog, again and again, to make text worth scrolling.</div>`,
).join('')}`

const QUALITY = `<!doctype html><title>quality</title>
<style>body{margin:0;padding:16px;font-family:system-ui,sans-serif;color:#222;background:#fff}p{margin:4px 0}.l{height:1px;background:#000;margin:3px 0}</style>
${[10, 11, 12, 13, 14, 16, 18, 22].map((px) => `<p style="font-size:${px}px">${px}px — Sphinx of black quartz, judge my vow. 0123456789 (){}[] ← → ✓</p>`).join('')}
${'<div class="l"></div>'.repeat(6)}
<canvas id="c" width="600" height="220" style="width:600px;height:220px"></canvas>
<script>
const c = document.getElementById('c').getContext('2d')
let seed = 7
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
for (let y = 0; y < 220; y++) for (let x = 0; x < 600; x += 2) {
  const v = 128 + 80 * Math.sin(x / 23) * Math.cos(y / 17) + 40 * (rnd() - 0.5)
  c.fillStyle = 'rgb(' + (v | 0) + ',' + ((255 - v) | 0) + ',' + ((v * 0.6) | 0) + ')'
  c.fillRect(x, y, 2, 1)
}
for (let k = 0; k < 40; k++) { c.strokeStyle = k % 2 ? '#000' : '#fff'; c.beginPath(); c.moveTo(300 + k * 7, 0); c.lineTo(300 + k * 7, 220); c.stroke() }
</script>`

/* Each page says what size it believes it has, to the site, on load and on every resize. */
const SAYS_SIZE = `<script>(() => { const say = () => new Image().src = '/size?w=' + innerWidth + '&h=' + innerHeight + '&dpr=' + devicePixelRatio + '&at=' + encodeURIComponent(location.pathname); addEventListener('load', say); addEventListener('resize', say) })()</script>`

/* A page that scrolls itself 6 px a frame for three seconds after a click: frames the pipeline can carry, whatever the input. */
const AUTO = `${LONG}<script>addEventListener('pointerdown', () => { const end = performance.now() + 3000; (function step() { scrollBy(0, 6); if (performance.now() < end) requestAnimationFrame(step) })() })</script>`

export const PAGES: Record<string, string> = Object.fromEntries(Object.entries({ '/react': REACT, '/long': LONG, '/quality': QUALITY, '/auto': AUTO }).map(([path, html]) => [path, html + SAYS_SIZE]))

/* ---------------- What the module's page notes. ---------------- */

export const INIT = `(() => {
  const m = { draws: [], inputs: [], probe: null, bytes: 0, frames: 0 }
  window.__m = m
  /* The stream socket's frames, counted as they arrive. */
  const Socket = window.WebSocket
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args)
      this.addEventListener('message', (e) => {
        if (typeof e.data === 'string') return
        m.bytes += e.data.byteLength ?? e.data.size ?? 0
        m.frames += 1
      })
    }
  }
  const original = CanvasRenderingContext2D.prototype.drawImage
  CanvasRenderingContext2D.prototype.drawImage = function (...args) {
    const out = original.apply(this, args)
    const canvas = this.canvas
    if (canvas && canvas.width > 200 && canvas.height > 200) {
      let rgb = null
      if (m.probe) {
        /* The probe is in CSS pixels; the canvas may hold device pixels or the frame's own. */
        const sx = canvas.width / (canvas.clientWidth || canvas.width)
        const sy = canvas.height / (canvas.clientHeight || canvas.height)
        const d = this.getImageData(Math.min(canvas.width - 1, Math.round(m.probe.x * sx)), Math.min(canvas.height - 1, Math.round(m.probe.y * sy)), 1, 1).data
        rgb = [d[0], d[1], d[2]]
      }
      m.draws.push({ t: performance.now(), rgb, w: args[0].width, h: args[0].height })
    }
    return out
  }
  for (const kind of ['pointerdown', 'keydown', 'wheel']) addEventListener(kind, (e) => m.inputs.push({ t: e.timeStamp, k: kind }), true)
})()`

/* What Chrome's own page notes: each input's event time, and the frame after it that shows its effect. */
export const REF_INIT = `(() => {
  const r = { lat: [], frames: [], last: null }
  window.__r = r
  const mark = (e) => { const at = e.timeStamp; requestAnimationFrame((t) => r.lat.push(t - at)) }
  addEventListener('pointerdown', mark, true)
  addEventListener('keydown', mark, true)
  addEventListener('wheel', (e) => { r.last = e.timeStamp }, true)
  let y = scrollY
  r.scrollLat = []
  ;(function loop(t) {
    if (scrollY !== y) { r.frames.push(t); if (r.last !== null) { r.scrollLat.push(t - r.last); r.last = null } y = scrollY }
    requestAnimationFrame(loop)
  })(0)
})()`

