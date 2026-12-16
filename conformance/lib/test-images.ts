import fs from 'node:fs'

const PINNED: Record<string, string> = JSON.parse(
  fs.readFileSync(new URL('./test-images.json', import.meta.url), 'utf8'),
)

/**
 * A Docker Hub image the tests run, pinned to the digest of its multi-platform index in test-images.json.
 * `registry` names a mirror of the same names and digests (.github/workflows/test-images.yml copies them): CI sets
 * HARAKA_TEST_REGISTRY, as Docker Hub limits the pulls of a shared runner address.
 */
export function testImage(name: string, registry = process.env.HARAKA_TEST_REGISTRY): string {
  const digest = PINNED[name]
  if (!digest) throw new Error(`${name} is not in conformance/lib/test-images.json`)
  return `${registry ? `${registry}/` : ''}${name}@${digest}`
}
