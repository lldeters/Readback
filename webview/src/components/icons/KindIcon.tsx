// Icons of the node kinds a class card and its boxes show (WP21), of the call graph's external
// packages, the control flow's loops and handlers, and the module graph's modules, packages,
// import cycles and expand toggles (WP22).
import type { Node } from '../../../../src/shared/generated/graph';
import { hasKind, propsOf } from '../../graph/documentIndex';
import { Icon, type IconProps } from './Icon';

export function ClassIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.5 3.5h11v9h-11z" />
      <path d="M2.5 6.5h11" />
    </Icon>
  );
}

export function MethodIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 1.8 13.5 5v6L8 14.2 2.5 11V5z" />
      <path d="M2.5 5 8 8.2 13.5 5M8 8.2v6" />
    </Icon>
  );
}

export function FunctionIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M11 2.5c-1.6-.6-3 .1-3.3 1.8L6.3 11.8c-.3 1.6-1.6 2.3-3.1 1.7" />
      <path d="M4.5 6.5h6" />
    </Icon>
  );
}

/** Instance attributes: an outline diamond; class attributes: a filled one. */
export function AttributeIcon({
  classLevel,
  ...props
}: IconProps & { readonly classLevel: boolean }) {
  return (
    <Icon {...props}>
      <path d="M8 2.5 13 8l-5 5.5L3 8z" fill={classLevel ? 'currentColor' : 'none'} />
    </Icon>
  );
}

export function PropertyIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2.8a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 1 0 8 2.8z" />
      <path d="M8 6.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 1 0 0-3.4z" fill="currentColor" />
    </Icon>
  );
}

export function UnresolvedIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z" strokeDasharray="2 1.6" />
      <path d="M6.3 6.4c0-1 .8-1.7 1.8-1.7s1.7.7 1.7 1.6c0 1.2-1.7 1.4-1.7 2.6M8.1 11h0" />
    </Icon>
  );
}

/** An external package: an archive box with its lid. */
export function PackageIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2 2.8h12v3H2z" />
      <path d="M3 5.8v7.4h10V5.8M6.5 8.6h3" />
    </Icon>
  );
}

/** A loop: an arrow that comes back to where it started. */
export function LoopIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M12.6 6.2A5 5 0 1 0 13 9.6" />
      <path d="M13 2.8v3.6H9.4" />
    </Icon>
  );
}

/** An exception handler or finally block: a shield. */
export function HandlerIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M8 1.8 13 3.8v4c0 3-2.2 5.2-5 6.4-2.8-1.2-5-3.4-5-6.4v-4z" />
    </Icon>
  );
}

/** A module: a page with a folded corner. */
export function ModuleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 1.8h6l3 3v9.4h-9z" />
      <path d="M9.5 1.8v3h3" />
    </Icon>
  );
}

/** A package of the workspace (its __init__.py module): a folder. */
export function FolderIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M1.8 3.5h4.4l1.5 1.7h6.5v7.8H1.8z" />
    </Icon>
  );
}

/** A namespace package (a directory without __init__.py): a folder with a dashed outline. */
export function NamespaceIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M1.8 3.5h4.4l1.5 1.7h6.5v7.8H1.8z" strokeDasharray="2 1.6" />
    </Icon>
  );
}

/** An import cycle: two arrows that chase each other round. */
export function CycleIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M2.9 7A5.2 5.2 0 0 1 12.3 4.6" />
      <path d="M12.6 1.9v2.9H9.7" />
      <path d="M13.1 9A5.2 5.2 0 0 1 3.7 11.4" />
      <path d="M3.4 14.1v-2.9h2.9" />
    </Icon>
  );
}

/** A collapsed disclosure: a chevron pointing right. */
export function ChevronRightIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M6 3.5 10.5 8 6 12.5" />
    </Icon>
  );
}

/** An expanded disclosure: a chevron pointing down. */
export function ChevronDownIcon(props: IconProps) {
  return (
    <Icon {...props}>
      <path d="M3.5 6 8 10.5 12.5 6" />
    </Icon>
  );
}

/** The icon of a node's kind, for card rows and plain boxes. */
export function KindIcon({ node, ...props }: IconProps & { readonly node: Node }) {
  if (hasKind(node, 'class')) {
    return <ClassIcon {...props} />;
  }
  if (hasKind(node, 'method')) {
    return <MethodIcon {...props} />;
  }
  if (hasKind(node, 'function')) {
    return <FunctionIcon {...props} />;
  }
  if (hasKind(node, 'attribute')) {
    return <AttributeIcon {...props} classLevel={propsOf(node)?.scope === 'class'} />;
  }
  if (hasKind(node, 'property')) {
    return <PropertyIcon {...props} />;
  }
  if (hasKind(node, 'unresolved')) {
    return <UnresolvedIcon {...props} />;
  }
  if (hasKind(node, 'external')) {
    // An exception class outside the workspace has a symbol; a package lists its names.
    return propsOf(node)?.symbol === undefined ? (
      <PackageIcon {...props} />
    ) : (
      <ClassIcon {...props} />
    );
  }
  if (hasKind(node, 'module')) {
    // The __init__.py of a package stands for the package.
    return propsOf(node)?.packageInit === true ? (
      <FolderIcon {...props} />
    ) : (
      <ModuleIcon {...props} />
    );
  }
  if (hasKind(node, 'package')) {
    return propsOf(node)?.namespace === true ? (
      <NamespaceIcon {...props} />
    ) : (
      <FolderIcon {...props} />
    );
  }
  return <FunctionIcon {...props} />;
}
