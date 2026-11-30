import { describe, expect, it } from 'vitest'
import config from '../../vercel.json'

// Where Vercel sends a path: the first rewrite that matches it. The last one serves the panel itself, so a backend
// path without its own rule gets HTML back instead of an answer.
const destination = (path) =>
  config.rewrites.find(({ source }) => new RegExp(`^${source.replace('/:path*', '(/.*)?')}$`).test(path)).destination

describe('Vercel rewrites', () => {
  it.each(['/v1/patients', '/v1/events/stream', '/health/ready'])('forwards %s to the backend', (path) => {
    expect(destination(path)).toMatch(/^https:\/\/clinic-api-k6c8\.onrender\.com\//)
  })

  it('serves the panel for its own pages', () => {
    expect(destination('/patients')).toBe('/index.html')
  })
})
