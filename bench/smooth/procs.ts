import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/* ---------------- Processes. ---------------- */

interface Proc {
  pid: number
  ppid: number
  cpu: number
  rss: number
}

function procs(): Proc[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss='], { encoding: 'utf8' })
  const list = out
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .map(([pid, ppid, rss]) => ({ pid: pid!, ppid: ppid!, rss: (rss ?? 0) * 1024, cpu: 0 }))
  for (const one of list) one.cpu = cpuOf(one.pid)
  return list
}

/** Processor seconds a process has used: /proc on Linux (clock ticks), ps elsewhere (centiseconds). */
function cpuOf(pid: number): number {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      return (Number(fields[11]) + Number(fields[12])) / 100
    } catch {
      return 0
    }
  }
  return 0
}

function cpuMac(): Map<number, number> {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,time='], { encoding: 'utf8' })
  const map = new Map<number, number>()
  for (const line of out.trim().split('\n')) {
    const [pid, time] = line.trim().split(/\s+/)
    const parts = time!.split(/[-:]/).map(Number)
    let seconds = 0
    for (const part of parts) seconds = seconds * 60 + part
    map.set(Number(pid), seconds)
  }
  return map
}

export function tree(root: number): { cpu: number; rss: number; pids: number[] } {
  const all = procs()
  if (process.platform !== 'linux') {
    const times = cpuMac()
    for (const one of all) one.cpu = times.get(one.pid) ?? 0
  }
  const kids = new Map<number, Proc[]>()
  for (const one of all) kids.set(one.ppid, [...(kids.get(one.ppid) ?? []), one])
  const seen: Proc[] = []
  const walk = (pid: number) => {
    for (const kid of kids.get(pid) ?? []) {
      seen.push(kid)
      walk(kid.pid)
    }
  }
  const self = all.find((one) => one.pid === root)
  if (self) seen.push(self)
  walk(root)
  return { cpu: seen.reduce((sum, one) => sum + one.cpu, 0), rss: seen.reduce((sum, one) => sum + one.rss, 0), pids: seen.map((one) => one.pid) }
}

/** The bench's own children that are not the module's: the browser showing the module's page, or Chrome alone. */
export function others(exclude: number[]): { cpu: number; rss: number } {
  const mine = tree(process.pid)
  const all = procs()
  if (process.platform !== 'linux') {
    const times = cpuMac()
    for (const one of all) one.cpu = times.get(one.pid) ?? 0
  }
  const keep = new Set(mine.pids.filter((pid) => pid !== process.pid && !exclude.includes(pid)))
  const list = all.filter((one) => keep.has(one.pid))
  return { cpu: list.reduce((sum, one) => sum + one.cpu, 0), rss: list.reduce((sum, one) => sum + one.rss, 0) }
}

