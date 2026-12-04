// The analysis requests of contract v2 (ADR 012): their params and results, and the typed request
// types. Each analysis package adds its RequestType constant here in the commit that adds its
// Methods entry and its engine handler, e.g.
//   export const ClassAnatomyRequest = analysisRequest(Methods.classAnatomy);
import { RequestType } from 'vscode-jsonrpc/node';
import type {
  AnalysisOptions,
  CallGraphParams,
  ClassAnatomyParams,
  ControlFlowParams,
  DiffCompareParams,
  EngineErrorData,
  IndexFilesParams,
  ModuleGraphParams,
} from '../../shared/generated/engineProtocol';
import type {
  ChangeSummary,
  Diagnostic,
  GraphDocument,
  IndexResult,
} from '../../shared/generated/graph';
import { Methods } from '../protocol';

/** Params and result of every analysis request, by method name (ADR 012). */
export interface AnalysisRequestMap {
  'python/classAnatomy': { readonly params: ClassAnatomyParams; readonly result: GraphDocument };
  'python/callGraph': { readonly params: CallGraphParams; readonly result: GraphDocument };
  'python/controlFlow': { readonly params: ControlFlowParams; readonly result: GraphDocument };
  'python/moduleGraph': { readonly params: ModuleGraphParams; readonly result: GraphDocument };
  'python/indexFiles': { readonly params: IndexFilesParams; readonly result: IndexResult };
  'diff/compare': { readonly params: DiffCompareParams; readonly result: ChangeSummary };
}

export type AnalysisMethod = keyof AnalysisRequestMap;

/** Every analysis request takes the options of the settings; the client fills them in. */
export interface AnalysisParams {
  options?: AnalysisOptions;
}

/** Every analysis result reports its problems as diagnostics, never as JSON-RPC errors. */
export interface AnalysisResult {
  readonly diagnostics: Diagnostic[];
}

export type AnalysisRequestType<P extends AnalysisParams, R extends AnalysisResult> = RequestType<
  P,
  R,
  EngineErrorData
>;

/** The request type of an analysis method, typed by AnalysisRequestMap. */
export function analysisRequest<M extends AnalysisMethod>(
  method: M,
): AnalysisRequestType<AnalysisRequestMap[M]['params'], AnalysisRequestMap[M]['result']> {
  return new RequestType(method);
}

export const ClassAnatomyRequest = analysisRequest(Methods.classAnatomy);
export const CallGraphRequest = analysisRequest(Methods.callGraph);
export const ControlFlowRequest = analysisRequest(Methods.controlFlow);
export const ModuleGraphRequest = analysisRequest(Methods.moduleGraph);
export const IndexFilesRequest = analysisRequest(Methods.indexFiles);
export const DiffCompareRequest = analysisRequest(Methods.diffCompare);
