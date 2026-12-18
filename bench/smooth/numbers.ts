/* ---------------- Numbers. ---------------- */

export const median = (list: number[]) => {
  if (!list.length) return NaN
  const s = [...list].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}
export const p95 = (list: number[]) => {
  if (!list.length) return NaN
  const s = [...list].sort((a, b) => a - b)
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))]!
}
export const near = (a: number[] | null, b: readonly number[], within = 48) => Boolean(a) && a!.every((v, i) => Math.abs(v - b[i]!) <= within)
export const differs = (a: number[] | null, b: number[] | null) => Boolean(a && b) && a!.some((v, i) => Math.abs(v - b![i]!) > 48)
export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export interface Draw {
  t: number
  rgb: number[] | null
  w: number
  h: number
}

