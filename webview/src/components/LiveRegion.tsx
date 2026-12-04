// The page's polite live region (WP23): it announces the results of layouts, filters, the focus
// mode and the search to screen readers. It is always in the page, so that a change of its text is
// announced; React Flow's own live region is off with its keyboard handling and was assertive.

/** A message to announce; the sequence makes the same text announce again. */
export interface Announcement {
  readonly text: string;
  readonly sequence: number;
}

export function LiveRegion({ message }: { readonly message: Announcement | undefined }) {
  return (
    <div className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">
      {message === undefined ? null : <span key={message.sequence}>{message.text}</span>}
    </div>
  );
}
