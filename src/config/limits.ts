/** Request-size and rate limits (docs/conventions/api.md §11, PHASE_1_PLAN T1.6). */
export const JSON_BODY_LIMIT = '1mb';
export const URLENCODED_BODY_LIMIT = '100kb';

/**
 * Global per-IP limit for every API request — a flood guard, not a quota.
 * 1,200 / min (20 / s): a team behind one office NAT loads ~10 requests per
 * page (contacts, fields, lists, tags, refresh, WS ticket…); 300 / min locked
 * out ~20 people working together (found by the Phase 3 E2E suite).
 */
export const GLOBAL_RATE_LIMIT = { windowMs: 60_000, limit: 1200 } as const;

/** Preset for sensitive routes (login, password reset, OTP) — mounted in Phase 2. */
export const STRICT_RATE_LIMIT = { windowMs: 15 * 60_000, limit: 10 } as const;

/** WhatsApp Meta call diagnostics and their storage / rate limits (WCF). */
export const META_CALL_DIAG = {
  errorTtlDays: 7,
  listLimit: 50,
  throttleSec: 10,
  diagnosePer10Min: 6,
  healthErrorsPerHour: 5,
} as const;

/** Paths never rate-limited or access-logged (health checks land in T1.9). */
export const UNLIMITED_PATHS: readonly string[] = ['/health', '/ready'];

/**
 * Signed webhooks all come from a few provider addresses, so a per-IP limit would refuse real
 * events in a burst. The signature and the size limit protect these instead.
 */
export const WEBHOOK_PATHS: readonly string[] = [
  '/api/v1/webhooks/meta',
  '/api/v1/webhooks/razorpay',
];

/** Default lifetime of signed download URLs (seconds). */
export const SIGNED_URL_TTL_SEC = 900;

/**
 * Public auth routes (signup, OTP, login, refresh, reset, accept invite):
 * per IP **and** route. Generous enough for an office behind one NAT;
 * brute force is stopped by the per-email lockout and OTP attempt caps.
 */
export const AUTH_RATE_LIMIT = { windowMs: 15 * 60_000, limit: 30 } as const;
/** Phase 19: open signup without e-mail — 5 new accounts an hour per IP (`signup-ip`). */
export const SIGNUP_RATE_LIMIT = { windowMs: 60 * 60_000, limit: 5 } as const;

/**
 * `/auth/refresh` runs on every page load and tab (and every ~14 min), and is
 * authenticated by an unguessable httpOnly cookie — so it gets far more room
 * than the brute-forceable routes. Same window, per IP.
 */
export const AUTH_REFRESH_RATE_LIMIT = 600;

/** Contacts, imports and exports (PHASE_3_PLAN §1e). */
export const CONTACT_LIMITS = {
  importMaxBytes: 10 * 1024 * 1024,
  importMaxRows: 50_000,
  importMaxColumns: 100,
  /** Sum of uncompressed entry sizes in an .xlsx (zip-bomb guard). */
  xlsxMaxUncompressedBytes: 100 * 1024 * 1024,
  importBatchSize: 500,
  importSampleRows: 20,
  importSampleValues: 3,
  problemRowsInline: 100,
  customFieldsPerAccount: 50,
  listsPerAccount: 500,
  segmentsPerAccount: 100,
  segmentConditions: 20,
  tagsPerContact: 20,
  listsPerContact: 50,
  textValueMaxLength: 1000,
  bulkIdsMax: 1000,
  bulkFilterMax: 100_000,
  exportMaxRows: 100_000,
  exportBatchSize: 1000,
  progressThrottleMs: 1000,
  exportUrlTtlSec: 900,
  exportRetentionHours: 24,
  importFileRetentionDays: 30,
  deletedContactRetentionDays: 30,
  /** Redis lock TTL for one running import / bulk / export per account. */
  jobLockTtlMs: 30 * 60_000,
} as const;

/** Wallet, billing & payments (PHASE_4_PLAN §1, integers only). */
export const BILLING_LIMITS = {
  /** ₹100 – ₹5,00,000 per top-up, whole rupees. */
  topupMinMicros: 100_000_000,
  topupMaxMicros: 500_000_000_000,
  topupPresetsMicros: [500_000_000, 1_000_000_000, 2_000_000_000, 5_000_000_000],
  /** GST on top-ups: 18 % (CGST 9 + SGST 9, or IGST 18). */
  gstRateBps: 1800,
  callHoldMinutes: 3,
  callHoldExtendMinutes: 2,
  extendWhenRemainingSeconds: 60,
  graceSeconds: 30,
  staleHoldMs: 2 * 60 * 60_000,
  /** ₹10 lakh per manual adjustment. */
  maxAdjustmentMicros: 1_000_000_000_000,
  /** ₹1 lakh. */
  creditLimitMaxMicros: 100_000_000_000,
  thresholdMaxMicros: 100_000_000_000,
  /** ₹1 crore. */
  budgetMaxMicros: 10_000_000_000_000,
  /** Rate card values above ₹1,000 / minute are refused. */
  rateMaxMicros: 1_000_000_000,
  ledgerExportMaxDays: 366,
  ledgerExportMaxRows: 200_000,
  ledgerPageMax: 100,
  usageMaxDays: 366,
  topupOrdersPerHour: 10,
  orderExpiryMs: 24 * 60 * 60_000,
  stuckCreatingMs: 60 * 60_000,
  alertCooldownMs: 24 * 60 * 60_000,
  rateCardCacheMs: 60_000,
  walletUpdateThrottleMs: 1000,
  invoiceUrlTtlSec: 900,
  providerTimeoutMs: 10_000,
  webhookMaxBytes: 256 * 1024,
} as const;

/** AI agents, knowledge bases and the playground (PHASE_5_PLAN §1, integers only). */
export const AI_LIMITS = {
  agentsPerAccount: 50,
  nameMaxChars: 80,
  descriptionMaxChars: 300,
  personaMaxChars: 8000,
  lineMaxChars: 500,
  toneRulesMax: 10,
  toneRespondMaxChars: 300,
  neverSayMax: 20,
  neverSayMaxChars: 100,
  fallbackMaxChars: 300,
  functionsPerAgent: 10,
  paramsPerFunction: 10,
  functionTimeoutMsMin: 1000,
  functionTimeoutMsMax: 10_000,
  functionTimeoutMsDefault: 6000,
  functionResponseMaxBytes: 65_536,
  functionRedirectsMax: 2,
  toolResultMaxChars: 2000,
  toolResultPreviewChars: 500,
  toolRoundsMax: 3,
  toolCallsPerTurnMax: 10,
  kbPerAccount: 10,
  kbPerAgent: 3,
  sourcesPerKb: 25,
  chunksPerKb: 2000,
  filesPerUpload: 5,
  fileMaxBytes: 10_485_760,
  urlMaxBytes: 2_097_152,
  chunkTargetChars: 3200,
  chunkOverlapChars: 480,
  chunkMaxChars: 4000,
  embedBatch: 64,
  embeddingDims: 1536,
  vectorCacheBytes: 209_715_200,
  historyTurns: 20,
  historyTokens: 12_000,
  messageMaxChars: 2000,
  turnsPerSession: 200,
  playgroundPerMinute: 30,
  kbSourcesPerHour: 20,
  functionTestsPerMinute: 20,
  instructionsMaxChars: 24_000,
  spendCapMaxMicros: 100_000_000_000,
  maxOutputTokensMin: 50,
  maxOutputTokensMax: 1000,
  temperatureTenthsMax: 12,
  playgroundTtlDays: 30,
  toolCallTtlDays: 90,
  deletedAgentPurgeDays: 30,
  chatTimeoutMs: 30_000,
  embedTimeoutMs: 20_000,
  providerRetries: 2,
} as const;

/** Call flows, the flow engine, the simulator and flow audio (PHASE_6_PLAN §1, integers only). */
export const FLOW_LIMITS = {
  flowsPerAccount: 100,
  nameMaxChars: 80,
  descriptionMaxChars: 300,
  nodesMax: 150,
  edgesMax: 300,
  /** Canonical graph JSON, bytes. */
  graphMaxBytes: 524_288,
  labelMaxChars: 60,
  idMaxChars: 40,
  positionAbsMax: 100_000,
  variablesMax: 50,
  speakTextMaxChars: 1000,
  /** Longer speak texts get a warning (long for a phone call). */
  speakLongWarnChars: 400,
  promptTextMaxChars: 1000,
  shortTextMaxChars: 300,
  fallbackTextMaxChars: 500,
  dtmfKeysMax: 12,
  digitsMax: 20,
  gatherTimeoutSecMin: 3,
  gatherTimeoutSecMax: 30,
  dtmfTimeoutSecDefault: 7,
  speechTimeoutSecDefault: 8,
  gatherRetriesMax: 5,
  gatherRetriesDefault: 2,
  intentsMax: 10,
  keywordsPerIntent: 20,
  keywordMaxChars: 60,
  aiGoalMaxChars: 1000,
  aiPassVariablesMax: 10,
  aiMaxTurnsMax: 50,
  aiMaxTurnsDefault: 20,
  apiHeadersMax: 10,
  apiSaveResponseMax: 10,
  routerRulesMax: 10,
  ruleConditionsMax: 5,
  assignmentsMax: 10,
  transferTimeoutSecMin: 10,
  transferTimeoutSecMax: 60,
  transferTimeoutSecDefault: 30,
  smsMaxChars: 500,
  smsSinglePartChars: 160,
  waTemplateParamsMax: 10,
  waitSecMax: 60,
  flowMaxDurationSecMin: 60,
  flowMaxDurationSecMax: 3600,
  flowMaxDurationSecDefault: 900,
  stepsPerRunMax: 300,
  visitsPerNodeMax: 25,
  /** Nodes run between two customer inputs (non-waiting chain). */
  autoStepsMax: 50,
  traceRowsMax: 600,
  transcriptRowsMax: 400,
  inputsPerRunMax: 200,
  messagesPerRunMax: 10,
  simulatorInputsPerMinute: 60,
  simulatorTtlDays: 30,
  simulationsListed: 20,
  /** 5 MB. */
  audioMaxBytes: 5_242_880,
  audioMaxMs: 120_000,
  audiosPerAccount: 200,
  audioUploadsPerHour: 20,
  audioUrlTtlSec: 600,
  versionNotesMaxChars: 200,
  importMaxBytes: 524_288,
  deletedFlowPurgeDays: 30,
} as const;

/** Phase 7 voice calls (PHASE_7_PLAN §1l, PHASE_7_PROMPT §1). */
/** SIP line rules kept as data (Phase 18): carrier and regulator rules change. */
export const SIP_LIMITS = {
  /** 1600-series numbers for BFSI service calls: a hint on the phone numbers page. */
  series1600: /^\+911600\d{6}$/,
  /** Numbers the phone line may dial (toll-fraud guard, T18.14). */
  mobile: /^\+91[6-9]\d{9}$/,
  landline: /^\+91[1-9]\d{9}$/,
  /** Toll-free, premium, short and service codes behind +91 — never dialed. */
  blockedPrefixes: ['+911600', '+911800', '+911860', '+911900', '+91140'],
} as const;

export const CALL_LIMITS = {
  frameMs: 20,
  /** Web call leg: PCM16 mono 24 kHz. */
  webSampleRate: 24_000,
  /** 20 ms × 24 kHz × 2 bytes. */
  webFrameBytes: 960,
  /** SIP leg (Phase 13): G.711 μ-law 8 kHz. */
  phoneSampleRate: 8_000,
  /** Recordings: stereo PCM16 at this rate. */
  recordingSampleRate: 8_000,
  concurrentPerAccount: 3,
  concurrentPerProcess: 20,
  /** A hangup waits this long for a running AI turn's decisions (Phase 18, T18.12). */
  turnGraceMs: 3000,
  webCallsPerMinutePerUser: 10,
  readyTimeoutSec: 15,
  dropGraceSec: 5,
  inboundIdleSec: 30,
  maxCallSecHard: 3_600,
  framesPerSecMax: 60,
  framesBurst: 100,
  controlMaxBytes: 16_384,
  sayTextMaxChars: 500,
  ttsTextMaxChars: 1_000,
  ttsCacheUnusedDays: 30,
  functionCallsPerTurn: 5,
  hangupPlaybackWaitSec: 10,
  shutdownLineMaxSec: 5,
  /** Extend the wallet hold when it covers less than this. */
  holdLowWaterSec: 60,
  holdCheckEverySec: 5,
  heartbeatSec: 10,
  registryTtlSec: 30,
  staleHeartbeatSec: 60,
  /** Queued calls nobody connected to are canceled after this. */
  queuedStaleMin: 15,
  playbackAheadMs: 200,
  backpressureBytes: 65_536,
  digitsInterDigitSec: 3,
  transferAnswerSec: 60,
  latencySamplesMax: 200,
  recordingNoticeMaxChars: 200,
  recordingUrlTtlSec: 300,
  recordingUploadAttempts: 3,
  eventsListedMax: 2_000,
  transcriptListedMax: 2_000,
  callsPageMax: 100,
} as const;

/** Locked fixed lines spoken by the runtime (PHASE_7_PROMPT §1 "Fixed lines"). */
export const CALL_LINES = {
  recordingNotice: 'Yeh call quality ke liye record ki ja rahi hai.',
  walletEmpty: 'Aapka balance khatam ho gaya hai, call yahin samaapt ki ja rahi hai.',
  technical: 'Maaf kijiye, takneeki samasya ki wajah se call samaapt ho rahi hai.',
  silenceHi: 'Hello? Kya aap sun rahe hain?',
  silenceEn: 'Hello? Are you still there?',
} as const;

/** Phase 8 campaigns (PHASE_8_PLAN §1l, PHASE_8_PROMPT §1 "Limits"). */
export const CAMPAIGN_LIMITS = {
  nameMaxChars: 120,
  maxContacts: 50_000,
  maxActivePerAccount: 10,
  maxPickedContacts: 1_000,
  snapshotBatch: 1_000,
  scheduleAheadDays: 90,
  maxAttemptsMin: 1,
  maxAttemptsMax: 5,
  intervalMinMinutes: 15,
  intervalMaxMinutes: 1_440,
  callbackMaxDaysMax: 14,
  promiseDaysAfterMax: 14,
  dialsPerMinuteMax: 120,
  tickMs: 2_000,
  wakeDebounceMs: 100,
  claimLeaseMs: 120_000,
  slotLeaseMs: 30_000,
  windowEndBufferMin: 5,
  failuresToPause: 10,
  progressThrottleMs: 1_000,
  exportMaxRows: 100_000,
  deletedPurgeDays: 30,
  dryRunSpeeds: [1, 5, 10, 20],
  previewSampleRows: 20,
  etaWindowMinutes: 10,
  historyMax: 100,
  /** `rl:campaign:` campaign writes and `rl:callout:` single calls, per user per minute. */
  writesPerMinutePerUser: 60,
  singleCallsPerMinutePerUser: 10,
  /** Recurring parents handled per sweep; runs shown per parent. */
  sweepBatch: 100,
  runsListMax: 100,
  /** Average answered call when the flow has no history yet. */
  defaultAvgDurationSec: 60,
  estimateSampleCalls: 100,
  /** TRAI: commercial calls 09:00–21:00 (every live campaign). */
  trafficHardWindow: { start: '09:00', end: '21:00' },
  /** RBI recovery conduct: 08:00–19:00 (live campaigns with a recovery agent). */
  recoveryHardWindow: { start: '08:00', end: '19:00' },
  defaults: {
    maxAttempts: 3,
    intervalMinutes: 60,
    retryOn: ['no_answer', 'busy', 'failed'],
    concurrency: 5,
    dialsPerMinute: 30,
    priority: 'normal',
    callbackMaxDays: 7,
    promiseDaysAfter: 1,
    dryRunSpeed: 10,
  },
} as const;

/** Superadmin-set dialing limits per account (PHASE_8_PROMPT T8.6). */
export const ACCOUNT_LIMIT_RANGES = {
  maxConcurrentCalls: { min: 1, max: 200 },
  dialsPerMinute: { min: 1, max: 600 },
} as const;

/** Per-contact call caps an owner / admin may set (PHASE_8_PROMPT T8.6). */
export const CALL_CAP_RANGES = {
  perDay: { min: 1, max: 10 },
  perWeek: { min: 1, max: 50 },
  minGapMinutes: { min: 0, max: 1_440 },
} as const;

/** WhatsApp channels + Meta webhooks (PHASE_9_PLAN §1k). */
export const WHATSAPP_LIMITS = {
  /** Non-disconnected numbers per account. */
  maxChannelsPerAccount: 10,
  labelMax: 60,
  webhookMaxBytes: 3 * 1024 * 1024,
  /** Processed / ignored / failed events. */
  webhookEventTtlDays: 7,
  /** Events a later phase consumes (messages, calls, coexistence history …). */
  deferredEventTtlDays: 30,
  webhookProcessAttempts: 5,
  webhookRetryBaseMs: 30_000,
  graphTimeoutMs: 10_000,
  graphRetries: 3,
  graphRetryBaseMs: 500,
  connectPerHourPerAccount: 10,
  syncPerMinutePerChannel: 1,
  historyMax: 50,
  deletionStatusTtlDays: 365,
  signedRequestMaxAgeSec: 86_400,
  fakeCodeTtlSec: 600,
  lastEventThrottleMs: 60_000,
  workerConcurrency: 30,
  connectLockTtlMs: 60_000,
  /** Health job: channels checked at once. */
  healthConcurrency: 5,
  /** Two-step verification PIN length (Meta). */
  pinLength: 6,
} as const;

const MB = 1024 * 1024;
const HOUR_MS = 3_600_000;

/** WhatsApp inbox (PHASE_10_PLAN §1k; media sizes are Meta's). */
export const INBOX_LIMITS = {
  textMax: 4096,
  captionMax: 1024,
  imageMaxBytes: 5 * MB,
  videoMaxBytes: 16 * MB,
  audioMaxBytes: 16 * MB,
  stickerMaxBytes: 100 * 1024,
  documentMaxBytes: 100 * MB,
  inboundMediaMaxBytes: 100 * MB,
  buttonsMax: 3,
  buttonTitleMax: 20,
  buttonIdMax: 256,
  listRowsMax: 10,
  listSectionsMax: 10,
  listButtonMax: 20,
  rowTitleMax: 24,
  rowDescriptionMax: 72,
  sectionTitleMax: 24,
  headerTextMax: 60,
  footerMax: 60,
  bodyMax: 1024,
  ctaTextMax: 20,
  contactsMax: 10,
  conversationsPageMax: 50,
  messagesPageMax: 100,
  sendsPerMinutePerUser: 60,
  uploadsPerMinutePerUser: 20,
  sendAttempts: 5,
  sendRetryBaseMs: 2000,
  mediaDownloadAttempts: 6,
  mediaDownloadRetryBaseMs: 10_000,
  typingThrottleMs: 10_000,
  previewMax: 120,
  statusHistoryMax: 10,
  /** New-message bell: at most one per conversation in this window. */
  notificationThrottleMs: 600_000,
  orphanUploadTtlMs: 24 * HOUR_MS,
  /** Customer service window (Meta): free-form replies within 24 h of the customer's last message. */
  windowMs: 24 * HOUR_MS,
  voiceNoteMaxSeconds: 600,
  voiceNoteMinMs: 1000,
  retentionBatchSize: 1000,
  optOutKeywordsMax: 30,
  keywordMaxLength: 30,
  replyTextMax: 1024,
  optOutReplyCooldownMs: 24 * HOUR_MS,
  fileNameMax: 200,
  nfmResponseMaxBytes: 8 * 1024,
  reactionTargetMaxAgeMs: 30 * 24 * HOUR_MS,
  /** Media ids in webhooks stay downloadable for 7 days (Meta). */
  inboundMediaValidMs: 7 * 24 * HOUR_MS,
  orderWaitMaxRetries: 20,
  orderWaitDelayMs: 500,
  backfillBatchSize: 200,
  historyImportBatchSize: 500,
  /** Uploaded media ids stay valid 30 days at Meta; re-upload after 29. */
  metaMediaReuseMs: 29 * 24 * HOUR_MS,
  /** Signed media links (inbox bubbles). */
  mediaLinkTtlSec: 300,
  readReceiptAttempts: 3,
} as const;

/** WhatsApp message templates (Phase 11; Meta limits re-checked 23 Oct 2026). */
export const TEMPLATE_LIMITS = {
  nameMax: 512,
  namePattern: /^[a-z0-9_]+$/,
  headerTextMax: 60,
  headerVariablesMax: 1,
  bodyMax: 1024,
  footerMax: 60,
  buttonsMax: 10,
  quickRepliesMax: 10,
  urlButtonsMax: 2,
  phoneButtonsMax: 1,
  copyCodeButtonsMax: 1,
  voiceCallButtonsMax: 1,
  buttonTextMax: 25,
  urlMax: 2000,
  phoneMax: 20,
  copyCodeExampleMax: 20,
  variablesMax: 20,
  variableValueMax: 1024,
  templatesPerWabaUnverified: 250,
  templatesPerWabaVerified: 6000,
  createsPerHourPerWaba: 100,
  createsPerHourPerUser: 20,
  approvedEditsPer30Days: 10,
  approvedEditGapMs: 24 * HOUR_MS,
  /** Meta keeps a deleted template's name locked for 30 days. */
  deletedNameLockMs: 30 * 24 * HOUR_MS,
  syncPageSize: 100,
  syncPerMinutePerWaba: 1,
  statusHistoryMax: 30,
  /** At most one marketing template per contact in this window (owner default). */
  marketingPerContactWindowMs: 24 * HOUR_MS,
  headerExampleMaxBytes: { image: 5 * MB, video: 16 * MB, document: 100 * MB },
} as const;

/** WhatsApp message charges (Phase 11). */
export const WHATSAPP_BILLING_LIMITS = {
  /** 15 % on top of Meta's rate (owner default). */
  defaultMarkupBps: 1500,
  /** Holds without a decisive status are released after this (a late billable status charges again). */
  holdMaxAgeMs: 72 * HOUR_MS,
  reapBatch: 1000,
  reconcileDays: 3,
  /** Meta: 1,000 free service messages per number per month (from 1 Oct 2026). */
  freeServiceTierPerNumber: 1000,
  rateCardMarketsMax: 300,
  csvMaxBytes: 2 * MB,
} as const;

/** JS: Pinnacle Joint Solution credit line (console API, share job, outside-platform usage). */
export const WHATSAPP_JOINT_LIMITS = {
  /** Pinnacle's console (not a secret; the API key lives sealed in the platform setting). */
  consoleBaseUrl: 'https://consolev1.pinbot.ai',
  consoleTimeoutMs: 15_000,
  /** Pinnacle: wait 3–4 minutes between the relay and the credit line share. */
  shareDelayMinutesDefault: 4,
  shareDelayMinutesMin: 3,
  shareDelayMinutesMax: 30,
  /** Share attempts before the number is marked failed (superadmin bell). */
  shareAttemptsMax: 5,
  /** Numbers the share job handles per run (every 2 minutes). */
  shareBatch: 50,
  usageEveryHoursDefault: 6,
  usageEveryHoursMin: 1,
  usageEveryHoursMax: 24,
  /**
   * JS: closed UTC days billed each run (a late charge after the 72 h hold reaper still lands
   * inside); one more day before them is used for netting only.
   */
  usageLookbackDays: 4,
  /** Superadmin usage report: the widest range. */
  usageReportMaxDays: 92,
  apiKeyMin: 8,
  apiKeyMax: 512,
  suspendReasonMin: 3,
  suspendReasonMax: 200,
  partnerMessageMax: 300,
} as const;

/** WhatsApp calling (Phase 12): Meta's limits + our timings (PHASE_12_PLAN §1d / §1h). */
export const WHATSAPP_CALL_LIMITS = {
  /** Meta accepts inbound calls without pre_accept; keep switch for rollback. */
  preAcceptRequired: false,
  /** Normalize local SDP to the documented Meta audio profile before signaling. */
  metaSdpStrict: true,
  permissionRequestsPerDay: 1,
  permissionRequestsPerWeek: 2,
  temporaryPermissionDays: 7,
  connectedCallsPer24h: 100,
  unansweredNudge: 2,
  unansweredRevoke: 4,
  concurrentPerNumber: 1_000,
  initiationsPer24hPerNumber: 10_000,
  permissionCacheSec: 60,
  bicRingTimeoutSec: 45,
  uicRingTimeoutSec: 30,
  uicAnswerDeadlineSec: 30, // Meta: 30–60 s
  firstMediaWithinMs: 1_000, // Meta drops at ≈ 20 s
  keepAliveEveryMs: 20, // always send a frame (silence when idle)
  rtcpEverySec: 5,
  jitterBufferMs: 60,
  ownerTtlSec: 30,
  claimTtlSec: 120,
  pulseSec: 6,
  holdMinutes: 5,
  holdExtendMinutes: 5,
  lateTerminateGraceSec: 120,
  maxCallMinutesDefault: 30,
  requestBodyMax: 1_024,
  voiceCallButtonTextMax: 20,
  voiceCallTtlMinutesMax: 43_200,
  callHoursEntriesPerDayMax: 2,
  holidaysMax: 20,
  ringTargetsMax: 50,
  sdpMaxBytes: 16_384,
} as const;

/** Reports + analytics rollups (Phase 14, PHASE_14_PROMPT §1). */
export const REPORT_LIMITS = {
  maxRangeDays: 366,
  cacheTtlSec: 60,
  tableMaxRows: 500,
  exportMaxRows: 200_000,
  rollupRetentionMonths: 25,
  reconcileDays: 3,
  subscriptionsPerUser: 5,
  slowReportMs: 1_500,
  /** Changed entities per sweep batch (one transaction per batch). */
  sweepBatch: 500,
  /** The sweep re-reads this much before its watermark (late commits; idempotent). */
  sweepOverlapSec: 120,
  /** One analytics writer at a time (sweep, reconcile, rebuild CLI). */
  lockTtlSec: 600,
  /** Rebuilds read raw rows from this many days around the range (replies, refunds). */
  rebuildMarginDays: 2,
} as const;

/** Call-duration buckets (seconds, lower bounds) for medians without raw rows. */
export const DURATION_BUCKETS_SEC = [0, 15, 30, 60, 120, 300, 600, 1_800] as const;
/** First-response buckets (seconds, lower bounds). */
export const RESPONSE_BUCKETS_SEC = [0, 60, 300, 900, 3_600, 14_400, 86_400] as const;

/** Post-call AI insights + chat summaries (Phase 14, PHASE_14_PROMPT §1). */
export const INSIGHTS_LIMITS = {
  minCustomerTurns: 2,
  maxTranscriptChars: 24_000,
  summaryMaxChars: 600,
  maxOutputTokens: 800,
  retries: 1,
  chatMaxMessages: 200,
  /** Recorded calls are cut into speech segments (one transcript turn each). */
  sttSegmentMaxSec: 30,
  sttSegmentMinMs: 300,
  sttMaxSegments: 400,
  /** Calls ended at least this long ago are picked up (recording upload, last turns). */
  settleSec: 15,
  /** The insights sweep looks back this far when it has no watermark. */
  sweepLookbackHours: 24,
  sweepBatch: 200,
  dispositionsMax: 30,
  dispositionLabelMax: 40,
  /** Key information below this confidence is shown as "unsure". */
  lowConfidence: 0.6,
} as const;

/** Per-account retention (Phase 14, PHASE_14_PLAN §1h). Maximums come from the env defaults. */
export const RETENTION_LIMITS = {
  callsMinDays: 7,
  inboxMinDays: 30,
  recordingsMinDays: 1,
  /** Upper bound when the platform keeps chats forever (`INBOX_RETENTION_DAYS=0`). */
  maxDays: 3650,
  /** Rows per purge batch (resumable: each batch is deleted before the next is read). */
  purgeBatch: 1000,
} as const;

/** Public API (Phase 15, PHASE_15_PLAN §1b). Per-key limits apply to `X-API-Key` requests only. */
export const PUBLIC_API_LIMITS = {
  writesPerMinute: 60,
  readsPerMinute: 600,
  /** A superadmin can raise one account's limits up to these. */
  writesPerMinuteMax: 600,
  readsPerMinuteMax: 6_000,
  bulkUpsertMax: 1_000,
  externalRefMax: 100,
  ipAllowlistMax: 20,
  callVariablesMax: 50,
  requestLogTtlDays: 7,
  /** Revoked / changed keys stop working within this time. */
  keyCacheSec: 30,
} as const;

/** Outbound webhooks (Phase 15, PHASE_15_PLAN §1c). */
export const WEBHOOK_LIMITS = {
  endpointsPerAccount: 10,
  timeoutMs: 10_000,
  retryDelaysSec: [60, 300, 1_800, 7_200, 43_200],
  disableAfterGivenUp: 5,
  disableAfterFailingHours: 24,
  responseSnippetBytes: 1_024,
  eventTtlDays: 30,
  secretRotationOverlapHours: 24,
  maxPayloadBytes: 64 * 1024,
} as const;

/** WhatsApp after a call (Phase 15, PHASE_15_PLAN §1d). */
export const POSTCALL_LIMITS = {
  rulesPerAccount: 20,
  maxDelayMinutes: 1_440,
} as const;

/** Scheduled Google-Sheet imports (Phase 15, PHASE_15_PLAN §1e). */
export const SHEET_IMPORT_LIMITS = {
  importsPerAccount: 5,
  allowedHosts: ['docs.google.com'],
  /** Same byte / row caps as file imports (CONTACT_LIMITS). */
} as const;
