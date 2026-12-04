// Icons of the badges on class-card rows (WP21): one per side-effect category, plus complexity,
// an attribute first assigned outside the initializer, and a class from another file.
import type { SideEffectCategory } from '../../../../src/shared/generated/graph';
import { Icon, type IconProps } from './Icon';

const EFFECT_PATHS: Readonly<Record<SideEffectCategory, readonly string[]>> = {
  // A console with a prompt.
  output: ['M2.5 3h11v10h-11z', 'M5 6.5 7 8.3 5 10M8.5 10.5H11'],
  // Lines of a log.
  logging: ['M3 4h10M3 8h10M3 12h6'],
  // A page with a folded corner.
  file: ['M4 1.8h5.3l2.9 2.9v9.5H4z', 'M9.3 1.8v2.9h2.9'],
  // A globe.
  network: [
    'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z',
    'M2.2 8h11.6',
    'M8 2.2c2 1.9 2 9.7 0 11.6M8 2.2c-2 1.9-2 9.7 0 11.6',
  ],
  // A box that starts something.
  subprocess: ['M2.5 2.5h11v11h-11z', 'M6.5 5.5v5l4-2.5z'],
  // A cylinder.
  database: [
    'M3 4c0-1.6 10-1.6 10 0v8c0 1.6-10 1.6-10 0z',
    'M3 4c0 1.6 10 1.6 10 0M3 8c0 1.6 10 1.6 10 0',
  ],
  // A pencil.
  write: ['M10.5 2.5 13.5 5.5 5.5 13.5h-3v-3z', 'M9 4l3 3'],
  // Braces around the process's settings.
  environment: [
    'M5.5 2.5C4 2.5 4 3.5 4 5s-.5 3-1.5 3C3.5 8 4 9.5 4 11s0 2.5 1.5 2.5',
    'M10.5 2.5C12 2.5 12 3.5 12 5s.5 3 1.5 3c-1 0-1.5 1.5-1.5 3s0 2.5-1.5 2.5',
  ],
  // A target: one place that everything shares.
  'global-state': [
    'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z',
    'M8 6a2 2 0 1 0 0 4 2 2 0 1 0 0-4z',
  ],
  // An arrow into the parentheses of a call.
  'argument-mutation': [
    'M5 2.5c-2 1.5-2 9.5 0 11M11 2.5c2 1.5 2 9.5 0 11',
    'M5.8 8h4.4M8.7 6.4 10.3 8 8.7 9.6',
  ],
};

/** The icon of a side-effect category; a generic dot for one this page does not know. */
export function EffectIcon({ category, ...props }: IconProps & { readonly category: string }) {
  const paths = Object.hasOwn(EFFECT_PATHS, category)
    ? EFFECT_PATHS[category as SideEffectCategory]
    : ['M8 5a3 3 0 1 0 0 6 3 3 0 1 0 0-6z'];
  return (
    <Icon {...props}>
      {paths.map((path) => (
        <path key={path} d={path} />
      ))}
    </Icon>
  );
}

/** Cyclomatic complexity: a branching path. */
export function ComplexityIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 14V8.5M8 8.5 3.5 3M8 8.5 12.5 3" />
    </Icon>
  );
}

/** An attribute assigned late: a clock. */
export function OutsideInitIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z" />
      <path d="M8 4.8V8l2.4 1.5" />
    </Icon>
  );
}

/** A class from another file: a page with an arrow. */
export function ContextIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M4 1.8h5.3l2.9 2.9v9.5H4z" />
      <path d="M6 9.5h4M8.6 8l1.5 1.5L8.6 11" />
    </Icon>
  );
}
