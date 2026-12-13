// VS Code's call hierarchy for the language-server comparison (WP24, ADR 017): the thin adapter
// of callHierarchyCompare.ts's port over the built-in commands vscode.prepareCallHierarchy,
// vscode.provideOutgoingCalls and vscode.provideIncomingCalls. They ask the first call hierarchy
// provider for the document (a Python language server such as Pylance or basedpyright) and answer
// [] when there is none. The items keep VS Code's own objects, which the later commands need back.
import * as vscode from 'vscode';
import type { Position } from '../shared/generated/graph';
import type { CallHierarchyPort, PortCall, PortItem } from './callHierarchyCompare';
import type { HierarchyKind, Span } from './callHierarchyMerge';

export const PREPARE_CALL_HIERARCHY = 'vscode.prepareCallHierarchy';
export const PROVIDE_OUTGOING_CALLS = 'vscode.provideOutgoingCalls';
export const PROVIDE_INCOMING_CALLS = 'vscode.provideIncomingCalls';

/** What a language server's item is in the graph's terms, by its symbol kind. */
export function hierarchyKind(kind: vscode.SymbolKind): HierarchyKind {
  switch (kind) {
    case vscode.SymbolKind.File:
    case vscode.SymbolKind.Module:
    case vscode.SymbolKind.Namespace:
    case vscode.SymbolKind.Package:
      return 'module';
    case vscode.SymbolKind.Class:
    case vscode.SymbolKind.Interface:
    case vscode.SymbolKind.Enum:
    case vscode.SymbolKind.Struct:
      return 'class';
    case vscode.SymbolKind.Method:
    case vscode.SymbolKind.Constructor:
    case vscode.SymbolKind.Property:
      return 'method';
    default:
      return 'function';
  }
}

function span(range: vscode.Range): Span {
  return {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character },
  };
}

function portItem(item: vscode.CallHierarchyItem): PortItem {
  return {
    item: {
      file: item.uri.fsPath,
      name: item.name,
      kind: hierarchyKind(item.kind),
      range: span(item.range),
      selectionRange: span(item.selectionRange),
    },
    handle: item,
  };
}

/** Only items of files take part: an item of another scheme has no place in the graph. */
function isFileItem(item: vscode.CallHierarchyItem | undefined): item is vscode.CallHierarchyItem {
  return item?.uri.scheme === 'file';
}

/** The calls of an answer whose other end is an item of a file, with their sites. */
function calls<C extends { readonly fromRanges: readonly vscode.Range[] }>(
  answer: readonly C[] | undefined,
  otherOf: (call: C) => vscode.CallHierarchyItem | undefined,
): PortCall[] {
  return (answer ?? []).flatMap((call) => {
    const other = otherOf(call);
    return isFileItem(other) ? [{ other: portItem(other), sites: call.fromRanges.map(span) }] : [];
  });
}

/** The port of callHierarchyCompare.ts over VS Code's commands. */
export function vscodeCallHierarchy(): CallHierarchyPort {
  return {
    async prepare(file: string, position: Position): Promise<PortItem[]> {
      const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[] | undefined>(
        PREPARE_CALL_HIERARCHY,
        vscode.Uri.file(file),
        new vscode.Position(position.line, position.character),
      );
      return (items ?? []).filter(isFileItem).map(portItem);
    },
    async outgoing(item: PortItem): Promise<PortCall[]> {
      return calls(
        await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[] | undefined>(
          PROVIDE_OUTGOING_CALLS,
          item.handle,
        ),
        (call: vscode.CallHierarchyOutgoingCall) => call.to,
      );
    },
    async incoming(item: PortItem): Promise<PortCall[]> {
      return calls(
        await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[] | undefined>(
          PROVIDE_INCOMING_CALLS,
          item.handle,
        ),
        (call: vscode.CallHierarchyIncomingCall) => call.from,
      );
    },
  };
}
