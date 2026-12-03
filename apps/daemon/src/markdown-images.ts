import { normalizeMarkdownUri } from '@cotta/shared'
import { fromMarkdown } from 'mdast-util-from-markdown'

type JsonRecord = Record<string, unknown>
function record(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null
}

/** Every markdown image destination (inline, and reference via its definition) in one markdown string. */
function imageDestinations(markdown: string): string[] {
  const tree = fromMarkdown(markdown)
  const definitions = new Map<string, JsonRecord>()
  const images: JsonRecord[] = []
  const visit = (node: unknown, collectDefinitions: boolean): void => {
    if (!record(node)) return
    if (collectDefinitions && node.type === 'definition' && typeof node.identifier === 'string' && typeof node.url === 'string') {
      const identifier = node.identifier.toUpperCase()
      if (!definitions.has(identifier)) definitions.set(identifier, node)
    }
    if (!collectDefinitions && node.type === 'image' && typeof node.url === 'string') images.push(node)
    if (!collectDefinitions && node.type === 'imageReference' && typeof node.identifier === 'string') {
      const definition = definitions.get(node.identifier.toUpperCase())
      if (definition?.url) images.push(definition)
    }
    if (Array.isArray(node.children)) for (const child of node.children) visit(child, collectDefinitions)
  }
  visit(tree, true)
  visit(tree, false)
  return images.map((node) => node.url as string)
}

/** Normalized destinations of every markdown image (inline + reference) in one markdown string. */
export function markdownImageDestinations(markdown: string): Set<string> {
  return new Set(imageDestinations(markdown).map((url) => normalizeMarkdownUri(url)))
}
