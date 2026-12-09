import type { AdapterConfig } from './base.js'

export function setAgentAuth(headers: Record<string, string>, config: AdapterConfig, defaultHeader: string): void {
  if (!config.apiKey) return
  const name = config.agent?.authHeader ?? defaultHeader
  headers[name] = name.toLowerCase() === 'authorization' ? `Bearer ${config.apiKey}` : config.apiKey
}

export function limitAgentResponse(response: Response, config: AdapterConfig): Response {
  const byteLimit = config.agent?.maxOutputBytes
  if (byteLimit == null || !response.body) return response
  let bytes = 0
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytes += chunk.byteLength
      if (bytes > byteLimit) throw new Error('agent response limit reached')
      controller.enqueue(chunk)
    },
  }))
  return new Response(body, {
    status: response.status, statusText: response.statusText, headers: response.headers,
  })
}
