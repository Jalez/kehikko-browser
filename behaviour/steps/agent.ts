import { strict as assert } from 'node:assert'
import type { StepDef } from '../gherkin.ts'
import type { World } from '../harness/module.ts'

async function call(w: World, name: string, args: Record<string, unknown> = {}) {
  const response = await w.page.request.post(new URL('/mcp', w.page.url()).href, {
    data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
  })
  assert(response.ok(), await response.text())
  const { result } = await response.json()
  assert(!result.isError, JSON.stringify(result.content))
  return result.content[0] as { text?: string, mimeType?: string, data?: string }
}

export const AGENT: StepDef[] = [
  { says: /^the agent opens the message form$/, async run(w) {
    await call(w, 'navigate', { url: w.site('/form') })
    assert.match((await call(w, 'read_page')).text ?? '', /Message/)
  } },
  { says: /^the agent finds and fills the message field and presses Enter$/, async run(w) {
    const field = await call(w, 'find', { query: 'Message' })
    const ref = field.text?.match(/\be\d+\b/)?.[0]
    assert(ref, field.text ?? 'Missing element')
    await call(w, 'highlight', { ref, label: 'Message' })
    await call(w, 'click', { ref })
    await call(w, 'type', { text: 'hello' })
    await call(w, 'key', { key: 'Enter' })
  } },
  { says: /^the site receives the message and the agent can capture the result$/, async run(w) {
    await call(w, 'wait_for', { url: 'submitted' })
    assert(w.asked.includes('/submitted?message=hello'))
    assert.match((await call(w, 'current_url')).text ?? '', /submitted\?message=hello/)
    const image = await call(w, 'screenshot')
    assert.equal(image.mimeType, 'image/png')
    assert(image.data?.startsWith('iVBOR'))
  } },
]
