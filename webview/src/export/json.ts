// JSON export (WP25, P1-114, D13, ADR 019): the full GraphDocument the page shows, as the engine
// returned it and the host passed it on, whatever the filters, the focus mode or the collapsing
// hide. Two spaces of indentation and a final line feed, so that exports diff well.
import type { GraphDocument } from '../../../src/shared/generated/graph';

export function toJson(document: GraphDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
