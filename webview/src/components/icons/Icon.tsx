// Inline SVG icons (WP21): drawn with currentColor, so they follow the theme's text colors, and
// sized by theme.css. Icons are decoration: the text next to them, a title or a visually hidden
// text names what they stand for, so they are hidden from screen readers.
import type { ReactNode } from 'react';

export interface IconProps {
  /** An extra class, e.g. icon--badge for the smaller badge size. */
  readonly className?: string;
}

/** A 16 × 16 outline icon from one or more paths. */
export function Icon({ className, children }: IconProps & { readonly children: ReactNode }) {
  return (
    <svg
      className={className === undefined ? 'icon' : `icon ${className}`}
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  );
}
