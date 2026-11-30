import { readFile, writeFile } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';

import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import {
  CloudWatchClient,
  DisableAlarmActionsCommand,
  EnableAlarmActionsCommand,
} from '@aws-sdk/client-cloudwatch';
import {
  GetScheduleCommand,
  SchedulerClient,
  UpdateScheduleCommand,
} from '@aws-sdk/client-scheduler';

import { DynamoConfigStore } from '../aws/config-store.js';
import { DynamoLedger } from '../aws/dynamo-ledger.js';
import { createSourceIdentity } from '../../domain/identity.js';
import { parsePlainDate, Temporal } from '../../domain/date.js';
import { normalizeDescription } from '../../domain/merchant.js';
import type { RuntimeMode, SyncConfig } from '../../domain/types.js';
import { planBackfillChunks } from '../../application/backfill-plan.js';
import { assertConfiguration } from '../../application/config.js';

const [command, ...args] = process.argv.slice(2);
const table = required('TABLE_NAME');
const configStore = new DynamoConfigStore(table);

switch (command) {
  case 'setup':
    await setup(args);
    break;
  case 'doctor':
    await doctor(args);
    break;
  case 'discover':
    await discover();
    break;
  case 'init-config':
    await initConfig(args);
    break;
  case 'status':
    await status();
    break;
  case 'pause':
    await setMode('paused');
    if (args.includes('--hard')) await setScheduleState();
    break;
  case 'resume':
    await setMode(
      args.includes('--live') ? 'live' : 'shadow',
      args.includes('--canary'),
      args.includes('--manual'),
      args.includes('--new-epoch'),
    );
    break;
  case 'run':
    await enqueue(args.includes('--live') ? 'live' : 'shadow');
    break;
  case 'runs':
    await runs();
    break;
  case 'explain':
    await explain(args);
    break;
  case 'attention':
    await attention(args);
    break;
  case 'retry':
    await enqueue((await configStore.get()).mode);
    break;
  case 'pending':
    await setPendingPolicy(args);
    break;
  case 'mappings':
    await mappings(args);
    break;
  case 'import-payee-map':
    await importPayeeMap(args);
    break;
  case 'backfill':
    await backfill(args);
    break;
  case 'baseline':
    await baseline();
    break;
  default:
    usage();
}

async function setup(values: string[]): Promise<void> {
  const path = valueAfter(values, '--config');
  if (!path) throw new Error('setup requires --config <sanitized-config.json>');
  const raw = JSON.parse(await readFile(path, 'utf8')) as Omit<
    SyncConfig,
    'maxTransactionMilliunits'
  > & { maxTransactionMilliunits: string };
  if (raw.mode !== 'paused' || raw.deploymentEpoch !== 'initial' || raw.liveBaselineComplete) {
    throw new Error(
      'Initial setup must use mode=paused, deploymentEpoch=initial, and liveBaselineComplete=false',
    );
  }
  await configStore.put(
    { ...raw, maxTransactionMilliunits: BigInt(raw.maxTransactionMilliunits) },
    true,
  );
  console.log('Configuration stored. Run doctor before enabling a schedule.');
}
async function doctor(values: string[]): Promise<void> {
  const config = await configStore.get();
  assertConfiguration({ ...config, mode: 'paused' });
  if (values.includes('--remote')) {
    await enqueue(config.mode, 'doctor');
    console.log('Remote provider doctor queued; inspect status after it completes.');
    return;
  }
  console.log(
    `Local doctor passed: ${config.accountMappings.length} mapped accounts, mode=${config.mode}, epoch=${config.deploymentEpoch}`,
  );
}
async function discover(): Promise<void> {
  const config = await configStore.get();
  await enqueue(config.mode, 'discover');
  console.log('Sanitized provider discovery queued; inspect status after it completes.');
}
async function initConfig(values: string[]): Promise<void> {
  const output = requiredValue(values, '--output');
  const config = await configStore.get();
  const report = await new DynamoLedger(table).getOperationalReport(
    namespaceFor(config),
    'discovery',
  );
  if (!report?.ok) throw new Error('Run discover and wait for a successful report first');
  const pairs = values
    .filter((value) => value.startsWith('--map='))
    .map((value) => value.slice('--map='.length).split('='));
  if (pairs.length === 0) {
    throw new Error('init-config requires one or more --map=INVESTEC_ID=YNAB_ID arguments');
  }
  const investecAccounts = readReportArray(report.summary.investecAccounts);
  const ynabAccounts = readReportArray(report.summary.ynabAccounts);
  const accountMappings = pairs.map(([investecId, ynabId]) => {
    if (!investecId || !ynabId) throw new Error('Invalid --map argument');
    const investec = investecAccounts.find((account) => account.id === investecId);
    const ynab = ynabAccounts.find((account) => account.id === ynabId);
    if (!investec || !ynab)
      throw new Error(`Discovery report does not contain ${investecId}=${ynabId}`);
    return {
      investecAccountId: investecId,
      ynabAccountId: ynabId,
      currency: String(investec.currency),
      enabled: false,
      onBudget: ynab.onBudget === true,
      accountType: supportedAccountType(ynab.type),
    } as const;
  });
  const generated = {
    ...config,
    mode: 'paused' as const,
    liveBaselineComplete: false,
    accountMappings,
    transferEnabled: false,
    transferRoutes: [],
    aiSuggestions: { ...config.aiSuggestions, enabled: false, webSearchEnabled: false },
    maxTransactionMilliunits: config.maxTransactionMilliunits.toString(),
  };
  await writeFile(output, `${JSON.stringify(generated, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log(`Private disabled config written to ${output}; review routes, then rerun setup.`);
}

function readReportArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) throw new Error('Discovery report is malformed');
  return value.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === 'object'),
  );
}

function supportedAccountType(
  value: unknown,
): SyncConfig['accountMappings'][number]['accountType'] {
  if (
    value === 'checking' ||
    value === 'savings' ||
    value === 'creditCard' ||
    value === 'cash' ||
    value === 'otherAsset' ||
    value === 'otherLiability'
  ) {
    return value;
  }
  return 'otherAsset';
}
async function status(): Promise<void> {
  const config = await configStore.get();
  const ledger = new DynamoLedger(table);
  const namespace = namespaceFor(config);
  const [doctorReport, discoveryReport] = await Promise.all([
    ledger.getOperationalReport(namespace, 'doctor'),
    ledger.getOperationalReport(namespace, 'discovery'),
  ]);
  console.log(
    JSON.stringify(
      {
        mode: config.mode,
        epoch: config.deploymentEpoch,
        liveBaselineComplete: config.liveBaselineComplete,
        pendingPolicy: config.pendingPolicy,
        accounts: config.accountMappings.length,
        doctor: doctorReport,
        discovery: discoveryReport,
      },
      null,
      2,
    ),
  );
}
function namespaceFor(config: SyncConfig): string {
  const phase =
    config.mode === 'live' || config.deploymentEpoch.startsWith('live-') ? 'LIVE' : 'SHADOW';
  return `${phase}#${config.deploymentEpoch}`;
}
async function runs(): Promise<void> {
  const config = await configStore.get();
  console.log(
    JSON.stringify(await new DynamoLedger(table).listRuns(namespaceFor(config), 25), null, 2),
  );
}
async function mappings(values: string[]): Promise<void> {
  const ledger = new DynamoLedger(table);
  if (values[0] === 'approve') {
    const config = await configStore.get();
    const description = requiredValue(values, '--description');
    const accountId = valueAfter(values, '--account') ?? '*';
    const payeeId = valueAfter(values, '--payee-id');
    const payeeName = valueAfter(values, '--payee-name');
    if (!payeeId && !payeeName)
      throw new Error('mappings approve requires --payee-id or --payee-name');
    const categoryId = valueAfter(values, '--category-id');
    if (payeeId && !(await ledger.hasActiveYnabEntity(namespaceFor(config), 'PAYEE', payeeId))) {
      throw new Error('Payee ID is absent or deleted in the current YNAB mirror');
    }
    if (
      categoryId &&
      !(await ledger.hasActiveYnabEntity(namespaceFor(config), 'CATEGORY', categoryId))
    ) {
      throw new Error('Category ID is absent or deleted in the current YNAB mirror');
    }
    await ledger.putPayeeMapping({
      accountId,
      normalizedDescription: normalizeDescription(description),
      ...(payeeId ? { payeeId } : {}),
      ...(payeeName ? { payeeName } : {}),
      ...(categoryId ? { categoryId } : {}),
      approved: true,
      origin: 'manual',
    });
    console.log('Mapping approved for future transactions only.');
    return;
  }
  console.log(JSON.stringify(await ledger.listPayeeMappings(), null, 2));
}
async function setPendingPolicy(values: string[]): Promise<void> {
  const value = values[0];
  if (value !== 'enable' && value !== 'observe') {
    throw new Error('pending requires enable or observe');
  }
  const current = await configStore.get();
  if (current.mode === 'live') {
    throw new Error('Pause or enter a fresh shadow epoch before changing pending policy');
  }
  const pendingPolicy =
    value === 'enable' ? ('enabled_for_proven_classes' as const) : ('observe_only' as const);
  await configStore.put({ ...current, pendingPolicy });
  console.log(
    value === 'enable'
      ? 'Pending writes enabled: live pending rows will be created uncleared.'
      : 'Pending writes disabled: pending rows will be observed only.',
  );
}
async function importPayeeMap(values: string[]): Promise<void> {
  const path = values[0];
  if (!path) throw new Error('import-payee-map requires an absolute CSV path');
  const rows: Array<Record<string, string>> = parse(await readFile(path, 'utf8'), {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });
  const ledger = new DynamoLedger(table);
  const config = await configStore.get();
  const approveExact = values.includes('--approve-exact');
  const candidates = approveExact
    ? await ledger.getYnabSuggestionCandidates(namespaceFor(config))
    : { payees: [] };
  const payeesByName = new Map(
    candidates.payees.map((payee) => [payee.name.trim().toLocaleUpperCase('en-ZA'), payee]),
  );
  let imported = 0;
  let approved = 0;
  for (const row of rows) {
    if (!row.description || !row.payee) continue;
    const exact = payeesByName.get(row.payee.trim().toLocaleUpperCase('en-ZA'));
    await ledger.putPayeeMapping({
      accountId: valueAfter(values, '--account') ?? '*',
      normalizedDescription: normalizeDescription(row.description),
      ...(exact ? { payeeId: exact.id } : { payeeName: row.payee }),
      approved: Boolean(exact),
      origin: 'legacy_import',
    });
    imported += 1;
    if (exact) approved += 1;
  }
  console.log(
    `Imported ${imported} mappings; ${approved} exact live YNAB payees approved, ${imported - approved} require review.`,
  );
}
async function explain(values: string[]): Promise<void> {
  const [accountId, uuid] = values;
  if (!accountId || !uuid) throw new Error('explain requires <investec-account-id> <uuid>');
  const config = await configStore.get();
  const record = await new DynamoLedger(table).getRecord(
    namespaceFor(config),
    createSourceIdentity(accountId, uuid),
  );
  console.log(
    JSON.stringify(
      record
        ? {
            source: record.identity.key,
            state: record.state,
            version: record.version,
            importId: record.identity.importId,
            intentHash: record.intent?.payloadHash,
            ynabTransactionId: record.ynabTransactionId,
            counterpartId: record.ynabCounterpartId,
            reason: record.reason,
          }
        : null,
      null,
      2,
    ),
  );
}
async function setMode(
  mode: RuntimeMode,
  canary = false,
  manual = false,
  newEpoch = false,
): Promise<void> {
  if (canary && manual) throw new Error('Use either --canary or --manual, not both');
  if (canary && mode !== 'live') throw new Error('--canary is valid only with resume --live');
  if (newEpoch && mode !== 'shadow') {
    throw new Error('--new-epoch is valid only with resume --shadow');
  }
  const current = await configStore.get();
  if (mode === 'live' && !current.liveBaselineComplete) {
    throw new Error(
      'Live mode requires a completed final baseline; keep the worker in shadow mode',
    );
  }
  if (
    mode === 'shadow' &&
    current.liveBaselineComplete &&
    current.deploymentEpoch.startsWith('live-')
  ) {
    throw new Error(
      'Cannot reuse a completed live baseline as shadow state; follow the rollback runbook',
    );
  }
  const deploymentEpoch =
    mode === 'shadow' && (newEpoch || !current.deploymentEpoch.startsWith('shadow-'))
      ? `shadow-${Date.now()}`
      : current.deploymentEpoch;
  await configStore.put({ ...current, mode, deploymentEpoch });
  if (mode !== 'paused') {
    await updateSchedule(mode, deploymentEpoch, canary || manual ? 'DISABLED' : 'ENABLED');
    await setHeartbeatAlarmActions(!canary && !manual);
  }
  const scheduleStatus =
    mode === 'paused'
      ? 'scheduled ticks are acknowledged without provider calls'
      : canary || manual
        ? 'the schedule remains disabled for manual verification'
        : 'the schedule is enabled';
  console.log(`Runtime mode set to ${mode}; ${scheduleStatus}. Inactive epochs are rejected.`);
}
async function updateSchedule(
  mode: Exclude<RuntimeMode, 'paused'>,
  deploymentEpoch: string,
  state: 'ENABLED' | 'DISABLED',
): Promise<void> {
  const client = new SchedulerClient({});
  const current = await client.send(new GetScheduleCommand({ Name: required('SCHEDULE_NAME') }));
  if (!current.Target || !current.ScheduleExpression || !current.FlexibleTimeWindow)
    throw new Error('Scheduler configuration is incomplete');
  await client.send(
    new UpdateScheduleCommand({
      Name: required('SCHEDULE_NAME'),
      ...(current.GroupName ? { GroupName: current.GroupName } : {}),
      State: state,
      ScheduleExpression: current.ScheduleExpression,
      FlexibleTimeWindow: current.FlexibleTimeWindow,
      Target: {
        ...current.Target,
        Input: JSON.stringify({
          scheduledTime: '<aws.scheduler.scheduled-time>',
          scheduleArn: '<aws.scheduler.schedule-arn>',
          mode,
          deploymentEpoch,
          schemaVersion: 1,
        }),
      },
    }),
  );
}
async function setScheduleState(): Promise<void> {
  const config = await configStore.get();
  await updateSchedule('shadow', config.deploymentEpoch, 'DISABLED');
  await setHeartbeatAlarmActions(false);
}
async function setHeartbeatAlarmActions(enabled: boolean): Promise<void> {
  const alarmName = required('HEARTBEAT_ALARM_NAME');
  const client = new CloudWatchClient({});
  await client.send(
    enabled
      ? new EnableAlarmActionsCommand({ AlarmNames: [alarmName] })
      : new DisableAlarmActionsCommand({ AlarmNames: [alarmName] }),
  );
}
async function baseline(): Promise<void> {
  const config = await configStore.get();
  if (config.mode !== 'paused')
    throw new Error('Pause the worker before creating its final live baseline');
  if (config.liveBaselineComplete)
    throw new Error(
      'A live baseline already exists; start a new deployment epoch explicitly to replace it',
    );
  const deploymentEpoch = `live-${Date.now()}`;
  await configStore.put({ ...config, deploymentEpoch, liveBaselineComplete: false });
  await enqueue('paused', 'baseline');
}
async function backfill(values: string[]): Promise<void> {
  const from = parsePlainDate(requiredValue(values, '--from'));
  const to = parsePlainDate(requiredValue(values, '--to'));
  if (Temporal.PlainDate.compare(from, to) > 0) {
    throw new Error('Backfill --from must be on or before --to');
  }
  const config = await configStore.get();
  if (config.mode === 'paused') throw new Error('Resume shadow or live mode before backfilling');
  const maximumPostingDays = Math.max(
    0,
    ...config.transferRoutes.map((route) => route.maximumPostingDays),
  );
  const plan = planBackfillChunks(from, to, maximumPostingDays);
  for (const chunk of plan.chunks) {
    await enqueue(config.mode, 'backfill', {
      from: chunk.from.toString(),
      to: chunk.to.toString(),
    });
  }
  console.log(
    `Enqueued ${plan.chunks.length} ordered ${plan.windowDays}-day backfill chunks with ${plan.overlapDays}-day transfer overlap.`,
  );
}
async function attention(values: string[]): Promise<void> {
  const config = await configStore.get();
  const namespace = namespaceFor(config);
  const ledger = new DynamoLedger(table);
  if (values[0] === 'resolve') {
    const [accountId, uuid] = values.slice(1);
    if (!accountId || !uuid)
      throw new Error('attention resolve requires <investec-account-id> <uuid>');
    const identity = createSourceIdentity(accountId, uuid);
    const record = await ledger.getRecord(namespace, identity);
    if (!record) throw new Error('Source record does not exist');
    if (record.state === 'quarantined') {
      const resolved = await ledger.resolveQuarantine(namespace, identity);
      if (!resolved) throw new Error('Quarantined source changed before it could be resolved');
      console.log('Quarantined source suppressed; no YNAB mutation was made.');
    } else {
      await ledger.resolveClassificationAttention(namespace, identity);
      console.log('Classification attention resolved; source transaction state was preserved.');
    }
    return;
  }
  const records = await ledger.listAttention(namespace);
  console.log(
    JSON.stringify(
      records.map((record) => ({
        source: record.sourceKey,
        kind: record.kind,
        state: record.state,
        reason: record.reason,
      })),
      null,
      2,
    ),
  );
}
async function enqueue(
  mode: RuntimeMode,
  action: 'sync' | 'baseline' | 'backfill' | 'doctor' | 'discover' = 'sync',
  range: { from: string; to: string } | undefined = undefined,
): Promise<void> {
  const config = await configStore.get();
  if (mode !== config.mode)
    throw new Error(`Configured mode is ${config.mode}; refusing a ${mode} message`);
  const queueUrl = required('WORK_QUEUE_URL');
  await new SQSClient({}).send(
    new SendMessageCommand({
      QueueUrl: queueUrl,
      MessageGroupId: 'bank-sync',
      MessageBody: JSON.stringify({
        scheduledTime: new Date().toISOString(),
        scheduleArn: 'manual',
        mode,
        deploymentEpoch: config.deploymentEpoch,
        schemaVersion: 1,
        action,
        ...range,
      }),
    }),
  );
  console.log(`Enqueued ${mode} run.`);
}
function valueAfter(values: string[], flag: string): string | undefined {
  const index = values.indexOf(flag);
  return index < 0 ? undefined : values[index + 1];
}
function requiredValue(values: string[], flag: string): string {
  const value = valueAfter(values, flag);
  if (!value) throw new Error(`Missing required argument ${flag}`);
  return value;
}
function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}
function usage(): never {
  throw new Error(
    'Commands: setup --config, doctor [--remote], discover, init-config --output PATH --map=INVESTEC_ID=YNAB_ID, status, pause [--hard], resume --shadow [--new-epoch]|--live [--canary|--manual], pending enable|observe, run --shadow|--live, baseline, backfill --from YYYY-MM-DD --to YYYY-MM-DD, runs, explain, attention, retry, mappings, import-payee-map [--approve-exact]',
  );
}
