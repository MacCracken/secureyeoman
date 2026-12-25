import type { Variables } from '@modelcontextprotocol/sdk/shared/uriTemplate.js';
import { pathSegment } from '../tools/tool-utils.js';

/** The `{id}` of a resource URI, as one segment of a core API path. */
export function idSegment({ id }: Variables): string {
  return pathSegment(decodeURIComponent(String(id)));
}
