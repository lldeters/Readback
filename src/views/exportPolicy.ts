// What the host accepts from the page's export (WP25, D13, ADR 019), kept free of 'vscode' so it
// can be unit-tested: the formats and their size limits (texts up to 32 Mi UTF-16 code units, which
// UTF-8 writes in at most 96 MiB; PNG up to 64 MiB; the clipboard up to 1 Mi code units), PNG bytes
// that start with the PNG signature, and a file name that is valid on every platform. The protocol
// guard (isWebviewToHostMessage) already drops messages above the limits; the policy checks again
// where the bytes are written, so that exportFile.ts never writes anything it did not check
// itself.
import {
  MAX_COPY_TEXT_LENGTH,
  MAX_EXPORT_PNG_BYTES,
  MAX_EXPORT_TEXT_LENGTH,
  type ExportFormat,
} from '../shared/webviewProtocol';

/** The file extension of each format; Mermaid's own is .mmd. */
export const EXPORT_EXTENSIONS: Readonly<Record<ExportFormat, string>> = {
  svg: 'svg',
  png: 'png',
  mermaid: 'mmd',
  json: 'json',
};

/** The first eight bytes of every PNG file. */
export const PNG_SIGNATURE: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The longest file name most file systems allow, in UTF-8 bytes. */
export const MAX_FILE_NAME_BYTES = 255;

/** The name of a file whose suggested name had nothing left. */
export const FALLBACK_FILE_STEM = 'hearback-export';

export function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === 'string' && Object.hasOwn(EXPORT_EXTENSIONS, value);
}

/** Why an export was refused. */
export type ExportRejection =
  /** Not one of svg, png, mermaid and json. */
  | 'unknownFormat'
  /** A string for PNG, bytes for a text format, or anything else. */
  | 'wrongData'
  /** Above the limit of its format. */
  | 'tooLarge'
  /** PNG bytes that do not start with the PNG signature. */
  | 'notPng';

export type ExportCheck =
  | { readonly ok: true; readonly format: ExportFormat; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: ExportRejection };

/** Whether the bytes start with the PNG signature. */
export function hasPngSignature(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((value, position) => bytes[position] === value)
  );
}

/**
 * Checks the format and the data of an export and gives the bytes to write: PNG as received, the
 * text formats as UTF-8.
 */
export function checkExport(format: unknown, data: unknown): ExportCheck {
  if (!isExportFormat(format)) {
    return { ok: false, reason: 'unknownFormat' };
  }
  if (format === 'png') {
    if (!(data instanceof Uint8Array)) {
      return { ok: false, reason: 'wrongData' };
    }
    if (data.byteLength > MAX_EXPORT_PNG_BYTES) {
      return { ok: false, reason: 'tooLarge' };
    }
    return hasPngSignature(data)
      ? { ok: true, format, bytes: data }
      : { ok: false, reason: 'notPng' };
  }
  if (typeof data !== 'string') {
    return { ok: false, reason: 'wrongData' };
  }
  if (data.length > MAX_EXPORT_TEXT_LENGTH) {
    return { ok: false, reason: 'tooLarge' };
  }
  return { ok: true, format, bytes: new TextEncoder().encode(data) };
}

export type CopyCheck =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'wrongData' | 'tooLarge' };

/** Checks the text of "Copy as Mermaid" (copyText). */
export function checkCopyText(text: unknown): CopyCheck {
  if (typeof text !== 'string') {
    return { ok: false, reason: 'wrongData' };
  }
  return text.length > MAX_COPY_TEXT_LENGTH
    ? { ok: false, reason: 'tooLarge' }
    : { ok: true, text };
}

/**
 * Characters no file name may contain on Windows, macOS or Linux: the separators, the characters
 * Windows reserves, controls, and the bidirectional controls that could make a name look like
 * another one (an extension that reads backwards).
 */
const NOT_IN_FILE_NAMES = /[<>:"/\\|?*\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** Device names Windows reserves, with any extension (CON, CON.svg). */
const WINDOWS_DEVICES = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/iu;

const encoder = new TextEncoder();

/** The longest prefix of whole code points that fits into a number of UTF-8 bytes. */
function fitBytes(text: string, bytes: number): string {
  let result = '';
  let used = 0;
  for (const char of Array.from(text)) {
    const size = encoder.encode(char).byteLength;
    if (used + size > bytes) {
      break;
    }
    result += char;
    used += size;
  }
  return result;
}

/**
 * The file name to suggest for an export: the page's suggestion without the characters any
 * platform forbids, without leading and trailing dots and spaces, never a Windows device name,
 * ending in the format's extension, and at most 255 UTF-8 bytes long.
 */
export function exportFileName(suggested: string, format: ExportFormat): string {
  const extension = `.${EXPORT_EXTENSIONS[format]}`;
  let stem = suggested.normalize('NFC').replace(NOT_IN_FILE_NAMES, '_');
  if (stem.toLowerCase().endsWith(extension)) {
    stem = stem.slice(0, -extension.length);
  }
  stem = stem.replace(/^[.\s]+|[.\s]+$/gu, '');
  if (WINDOWS_DEVICES.test(stem)) {
    stem = `_${stem}`;
  }
  stem = fitBytes(stem, MAX_FILE_NAME_BYTES - encoder.encode(extension).byteLength).replace(
    /[.\s]+$/u,
    '',
  );
  return `${stem === '' ? FALLBACK_FILE_STEM : stem}${extension}`;
}
