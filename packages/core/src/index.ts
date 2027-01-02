export { Client, OptInScope, createClient } from './client.js'
export {
  Service,
  StopReason,
  DeploymentKind,
  stopReasonFor,
  detectDeployment,
  EventServiceStarted,
  EventServiceHeartbeat,
  EventServiceStopped,
  AttrServiceUptimeMs,
  AttrServiceHeartbeatInterval,
  AttrServiceStopReason,
  AttrDeploymentKind,
  AttrRssBytes,
  EventServiceConfig,
  AttrSettingPrefix,
  MAX_SETTINGS,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  MIN_HEARTBEAT_INTERVAL_MS,
  MAX_HEARTBEAT_INTERVAL_MS,
} from './service.js'
export type { ServiceOptions, Gauge } from './service.js'
export {
  MetricOperationDuration,
  AttrOperationName,
  AttrOperationKind,
  AttrOperationOutcome,
  OperationKind,
  Outcome,
  outcomeForHttpStatus,
  isValidOperationName,
  OPERATION_UNMATCHED,
  OPERATION_OTHER,
  MAX_OPERATION_NAMES,
  MAX_OPERATION_NAME_LENGTH,
} from './operation.js'
export {
  StepStatus,
  SpanStepPrefix,
  AttrStepName,
  AttrStepStatus,
  AttrStepReason,
  AttrStepRuns,
  AttrStepFailedRuns,
  AttrStepRequests,
  AttrStepFindings,
  AttrStepCleanFindings,
  MAX_STEPS,
} from './step.js'
export type { Step } from './step.js'
export {
  CommandOutcome,
  decideOutcome,
  errorExitCode,
  isVerdict,
  processExitCode,
  runCommandEnd,
  VerdictError,
} from './outcome.js'
export type { CommandExit, ExitCodeFunction, OutcomeFunction } from './outcome.js'
export { httpHandler, expressMiddleware, fastifyPlugin } from './http.js'
export type {
  CommandResult,
  CounterOptions,
  DurationOptions,
  MetricHandleOptions,
  DimValues,
  CounterHandle,
  DurationHandle,
  ValueHandle,
} from './client.js'

export { counter, duration, value } from './metrics.js'
export type { TimerHandle } from './metrics.js'
export { getDefaultClient, setDefaultClient } from './defaultClient.js'

export type { ClientOptions, Transport } from './options.js'
export { AuthState, isValidAuthState, MAX_CONFIG_CUSTOMIZED_COUNT } from './sessionFacts.js'
export type { Lazy } from './sessionFacts.js'
export {
  DEFAULT_ENDPOINT_HTTP,
  DEFAULT_ENDPOINT_GRPC,
  DEFAULT_AUTH_HEADER,
  DEFAULT_EXPORT_TIMEOUT_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  DEFAULT_QUEUE_SIZE,
} from './options.js'

export {
  Tier,
  RESOURCE_ATTR_TIER,
  tierToString,
  parseTier,
  isValidTier,
  tierAllows,
  clampTier,
  ErrorCategory,
  isValidErrorCategory,
} from './tier.js'
export type { ErrorClassification } from './tier.js'

export type { ConsentProvider } from './consent.js'
export { StaticProvider, DisabledProvider, chainProviders } from './consent.js'

export { isCI, isDoNotTrackRequested, detectCIProvider, EnvConsentProvider } from './consentEnv.js'

export type { FileConsentProviderOptions } from './consentFile.js'
export { FileConsentProvider } from './consentFile.js'

export type { Stats } from './safety.js'

export {
  AttrCommandName,
  AttrExitCode,
  AttrOutcome,
  AttrDurationMs,
  AttrPeakRssBytes,
  AttrShell,
  AttrTerminal,
  AttrStdoutIsTty,
  AttrRuntimeName,
  AttrRuntimeVersion,
  AttrCpuTimeMs,
  AttrBinarySizeBytes,
  AttrStartupDurationMs,
  AttrConfigCustomizedCount,
  AttrAuthState,
  AttrCommandSuggestion,
  AttrFlagNames,
  AttrFlagDefaults,
  AttrSessionId,
  AttrInstallId,
  AttrHelpFlag,
  AttrInstallMethod,
  AttrActivationFeature,
  AttrErrorType,
  AttrErrorReason,
  AttrCounterName,
  AttrCounterLabel,
  AttrMeasureName,
  AttrMeasureLabel,
  AttrDimPrefix,
  MAX_DIMS,
  AttrValueName,
  AttrValueUnit,
  MetricValue,
  VALUE_BUCKET_BOUNDARIES,
  VALUE_UNITS,
  AttrErrorMessage,
  AttrErrorStack,
  EventSessionStarted,
  EventCommandInvoked,
  EventCommandCompleted,
  EventFeatureActivated,
  EventHelpViewed,
  EventCommandUnknown,
  EventErrorRaised,
  SpanCommandPrefix,
  MetricCommandInvocations,
  MetricCommandDuration,
  MetricErrors,
  MetricCounter,
  MetricMeasure,
  MEASURE_BUCKET_BOUNDARIES_MS,
} from './taxonomy.js'
export { nearestCommand } from './suggest.js'
export type { CommandCandidate } from './suggest.js'
export {
  ResourceAttrCLIVersion,
  ResourceAttrOS,
  ResourceAttrArch,
  ResourceAttrIsCI,
  ResourceAttrCIProvider,
} from './resource.js'
