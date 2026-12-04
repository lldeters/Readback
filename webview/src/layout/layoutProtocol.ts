// Messages between the page (layoutClient.ts) and the layout worker (webview/worker/
// layout.worker.ts). Both sides import this module, so it uses neither DOM nor worker APIs.
import type { ElkNode } from 'elkjs/lib/elk-api';

/** Asks the worker to prove that it runs and that ELK is loaded. */
export interface PingRequest {
  readonly type: 'ping';
  readonly id: number;
}

/** Runs a small built-in layout, so that the first real layout runs on warm code. */
export interface WarmUpRequest {
  readonly type: 'warmUp';
  readonly id: number;
}

/** Lays out an ELK graph; its root carries the layout options. */
export interface LayoutRequest {
  readonly type: 'layout';
  readonly id: number;
  readonly graph: ElkNode;
}

export type LayoutWorkerRequest = PingRequest | WarmUpRequest | LayoutRequest;

export interface PongResponse {
  readonly type: 'pong';
  readonly id: number;
}

export interface WarmedUpResponse {
  readonly type: 'warmedUp';
  readonly id: number;
  readonly layoutMs: number;
}

/** The laid-out graph without ELK's $H hashes and without the input's layout options. */
export interface LayoutResultResponse {
  readonly type: 'layoutResult';
  readonly id: number;
  /** Time ELK spent on this layout inside the worker. */
  readonly layoutMs: number;
  readonly graph: ElkNode;
}

/** The request failed: ELK rejected the graph, or ELK could not be loaded at all. */
export interface FailedResponse {
  readonly type: 'failed';
  readonly id: number;
  readonly message: string;
  /**
   * tooLarge: ELK threw a RangeError, which means it ran out of the worker's stack (a chain of
   * about 2,900 to 3,550 boxes in Chromium, by its shape; ADR 018) or of another limit: the graph
   * is too large for it.
   */
  readonly reason?: 'tooLarge';
}

export type LayoutWorkerResponse =
  PongResponse | WarmedUpResponse | LayoutResultResponse | FailedResponse;

/**
 * Sent on its own, not as an answer, when the Content Security Policy blocks something in the
 * worker. Violations fire only on the worker's global scope, so the page sees them only this way.
 */
export interface CspViolationNotice {
  readonly type: 'cspViolation';
  readonly directive: string;
  readonly blockedUri: string;
}

/** Longest error text the worker reports. */
export const MAX_WORKER_MESSAGE_LENGTH = 1000;

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRequestId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** An ELK graph at the top level; ELK itself checks the rest and rejects what is invalid. */
export function isElkGraph(value: unknown): value is ElkNode {
  return isRecord(value) && typeof value.id === 'string';
}

/** Guard for what the worker receives. */
export function isLayoutWorkerRequest(value: unknown): value is LayoutWorkerRequest {
  if (!isRecord(value) || !isRequestId(value.id)) {
    return false;
  }
  switch (value.type) {
    case 'ping':
    case 'warmUp':
      return true;
    case 'layout':
      return isElkGraph(value.graph);
    default:
      return false;
  }
}

/** Guard for a CSP violation that the worker forwards. */
export function isCspViolationNotice(value: unknown): value is CspViolationNotice {
  return (
    isRecord(value) &&
    value.type === 'cspViolation' &&
    typeof value.directive === 'string' &&
    typeof value.blockedUri === 'string'
  );
}

/** Guard for what the page receives from the worker. */
export function isLayoutWorkerResponse(value: unknown): value is LayoutWorkerResponse {
  if (!isRecord(value) || !isRequestId(value.id)) {
    return false;
  }
  switch (value.type) {
    case 'pong':
      return true;
    case 'warmedUp':
      return isDuration(value.layoutMs);
    case 'layoutResult':
      return isDuration(value.layoutMs) && isElkGraph(value.graph);
    case 'failed':
      return (
        typeof value.message === 'string' &&
        (value.reason === undefined || value.reason === 'tooLarge')
      );
    default:
      return false;
  }
}
