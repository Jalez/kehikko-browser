import { comparePages } from '../behaviour/steps/native.ts'
import { realEngine } from '../test/real-server.ts'
const site = await realEngine('native-bench-')
try {
  const native = await comparePages('http://127.0.0.1:' + site.port + '/hello')
  console.log(native)
  const report = process.argv[2]
  if (report) {
    const results = await Bun.file(report).json()
    await Bun.write(report, JSON.stringify({ ...results, native }, null, 2))
  }
} finally { await site.stop() }
