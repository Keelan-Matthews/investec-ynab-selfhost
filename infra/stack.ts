import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as eventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import type { Construct } from 'constructs';

export class InvestecYnabStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const credentialParameterName = new cdk.CfnParameter(this, 'CredentialParameterName', {
      type: 'String',
      description: 'Name of the pre-created encrypted Standard Parameter Store credential JSON.',
      allowedPattern: '^/investec-ynab/[a-zA-Z0-9_./-]+$',
    });
    const alertEmail = new cdk.CfnParameter(this, 'AlertEmail', {
      type: 'String',
      description: 'Email address for CloudWatch alerts.',
    });
    const alertTopic = new sns.Topic(this, 'Alerts', { displayName: 'Investec YNAB alerts' });
    new sns.CfnSubscription(this, 'AlertEmailSubscription', {
      protocol: 'email',
      topicArn: alertTopic.topicArn,
      endpoint: alertEmail.valueAsString,
    });
    const schedulerDlq = new sqs.Queue(this, 'SchedulerDlq', {
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    const workerDlq = new sqs.Queue(this, 'WorkerDlq', {
      fifo: true,
      retentionPeriod: cdk.Duration.days(14),
      enforceSSL: true,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
    });
    const workQueue = new sqs.Queue(this, 'WorkQueue', {
      fifo: true,
      contentBasedDeduplication: true,
      retentionPeriod: cdk.Duration.hours(1),
      visibilityTimeout: cdk.Duration.seconds(300),
      enforceSSL: true,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      deadLetterQueue: { queue: workerDlq, maxReceiveCount: 5 },
    });
    const table = new dynamodb.Table(this, 'Ledger', {
      partitionKey: { name: 'PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'SK', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      // DynamoDB's AWS-owned key keeps server-side AES-256 encryption while avoiding
      // metered KMS calls on every ledger operation. The AWS-managed aws/dynamodb key
      // provides audit visibility we do not need and would add avoidable request cost.
      encryption: dynamodb.TableEncryption.DEFAULT,
      timeToLiveAttribute: 'ttl',
    });
    table.addGlobalSecondaryIndex({
      indexName: 'DueStateIndex',
      partitionKey: { name: 'GSI1PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'GSI1SK', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    table.addGlobalSecondaryIndex({
      indexName: 'YnabMatchIndex',
      partitionKey: { name: 'GSI2PK', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'GSI2SK', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    const credentialParameterArn = `arn:${cdk.Aws.PARTITION}:ssm:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:parameter${credentialParameterName.valueAsString}`;
    const workerLogGroup = new logs.LogGroup(this, 'WorkerLogGroup', {
      logGroupName: '/aws/lambda/investec-ynab-worker',
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });
    const worker = new NodejsFunction(this, 'Worker', {
      entry: 'src/adapters/lambda/handler.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 512,
      timeout: cdk.Duration.seconds(50),
      // A single FIFO message group serializes SQS delivery. Do not reserve one
      // account-level Lambda concurrency slot: new AWS accounts retain at least
      // ten unreserved slots and reject that configuration. The ledger lease is
      // an independent lock if a delivery ever overlaps.
      functionName: 'investec-ynab-worker',
      tracing: lambda.Tracing.DISABLED,
      logGroup: workerLogGroup,
      environment: {
        TABLE_NAME: table.tableName,
        WORK_QUEUE_URL: workQueue.queueUrl,
        CREDENTIAL_PARAMETER_NAME: credentialParameterName.valueAsString,
        INVESTEC_BASE_URL: 'https://openapi.investec.com',
        YNAB_BASE_URL: 'https://api.ynab.com',
        OPENAI_BASE_URL: 'https://api.openai.com',
        POWERTOOLS_METRICS_NAMESPACE: 'InvestecYnab',
      },
      bundling: { minify: true, sourceMap: true, target: 'node24' },
    });
    table.grantReadWriteData(worker);
    worker.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'ReadCredentialParameter',
        actions: ['ssm:GetParameter'],
        resources: [credentialParameterArn],
      }),
    );
    worker.addToRolePolicy(
      new iam.PolicyStatement({
        sid: 'DecryptCredentialParameterViaSsm',
        actions: ['kms:Decrypt'],
        resources: [`arn:${cdk.Aws.PARTITION}:kms:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:key/*`],
        conditions: {
          StringEquals: { 'kms:ViaService': `ssm.${cdk.Aws.REGION}.amazonaws.com` },
          StringLike: { 'kms:EncryptionContext:PARAMETER_ARN': credentialParameterArn },
        },
      }),
    );
    workQueue.grantConsumeMessages(worker);
    workQueue.grantSendMessages(worker);
    worker.addEventSource(
      new eventSources.SqsEventSource(workQueue, { batchSize: 1, reportBatchItemFailures: false }),
    );

    const scheduleRole = new iam.Role(this, 'SchedulerRole', {
      assumedBy: new iam.ServicePrincipal('scheduler.amazonaws.com'),
    });
    workQueue.grantSendMessages(scheduleRole);
    schedulerDlq.grantSendMessages(scheduleRole);
    const minuteSchedule = new scheduler.CfnSchedule(this, 'MinuteSchedule', {
      name: 'investec-ynab-minute',
      flexibleTimeWindow: { mode: 'OFF' },
      scheduleExpression: 'rate(1 minute)',
      state: 'DISABLED',
      target: {
        arn: workQueue.queueArn,
        roleArn: scheduleRole.roleArn,
        input: JSON.stringify({
          scheduledTime: '<aws.scheduler.scheduled-time>',
          scheduleArn: '<aws.scheduler.schedule-arn>',
          mode: 'paused',
          deploymentEpoch: 'initial',
          schemaVersion: 1,
        }),
        sqsParameters: { messageGroupId: 'bank-sync' },
        deadLetterConfig: { arn: schedulerDlq.queueArn },
        retryPolicy: { maximumEventAgeInSeconds: 300, maximumRetryAttempts: 3 },
      },
    });
    const alarm = (
      constructId: string,
      alarmName: string,
      alarmDescription: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      operator = cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      options: {
        readonly evaluationPeriods?: number;
        readonly datapointsToAlarm?: number;
      } = {},
    ) =>
      new cloudwatch.Alarm(this, constructId, {
        alarmName,
        alarmDescription,
        metric,
        threshold,
        evaluationPeriods: options.evaluationPeriods ?? 1,
        ...(options.datapointsToAlarm ? { datapointsToAlarm: options.datapointsToAlarm } : {}),
        comparisonOperator: operator,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    const successMetric = new cloudwatch.Metric({
      namespace: 'InvestecYnab',
      metricName: 'RunSucceeded',
      dimensionsMap: { service: 'sync' },
      statistic: 'sum',
      period: cdk.Duration.minutes(5),
    });
    const pausedMetric = new cloudwatch.Metric({
      namespace: 'InvestecYnab',
      metricName: 'PausedHeartbeat',
      dimensionsMap: { service: 'sync' },
      statistic: 'sum',
      period: cdk.Duration.minutes(5),
    });
    const fatalPausedMetric = new cloudwatch.Metric({
      namespace: 'InvestecYnab',
      metricName: 'FatalPaused',
      dimensionsMap: { service: 'sync' },
      statistic: 'sum',
      period: cdk.Duration.minutes(1),
    });
    const heartbeatAlarm = new cloudwatch.Alarm(this, 'MissingSuccessHeartbeat', {
      alarmName: 'investec-ynab-heartbeat',
      alarmDescription:
        'No successful or paused worker heartbeat arrived in five minutes. Check Scheduler state, queue age, and Lambda logs; pause hard only after recording the outage.',
      metric: new cloudwatch.MathExpression({
        expression: 'FILL(success,0)+FILL(paused,0)',
        usingMetrics: { success: successMetric, paused: pausedMetric },
        period: cdk.Duration.minutes(5),
      }),
      threshold: 1,
      // A provider can briefly fail while SQS safely retries the tick. Require
      // two whole missing-heartbeat windows so that a recovered retry does not
      // create a misleading "outage" email at the five-minute boundary.
      evaluationPeriods: 2,
      datapointsToAlarm: 2,
      comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.BREACHING,
    });
    const operatorPolicy = new iam.ManagedPolicy(this, 'OperatorPolicy', {
      description:
        'Least-privilege CLI access for the Investec YNAB operator; intentionally excludes secrets.',
      statements: [
        new iam.PolicyStatement({
          actions: ['cloudformation:DescribeStacks'],
          resources: [cdk.Aws.STACK_ID],
        }),
        new iam.PolicyStatement({
          actions: [
            'dynamodb:GetItem',
            'dynamodb:PutItem',
            'dynamodb:UpdateItem',
            'dynamodb:Query',
            'dynamodb:DescribeTable',
          ],
          resources: [table.tableArn, `${table.tableArn}/index/*`],
        }),
        new iam.PolicyStatement({
          actions: ['sqs:SendMessage', 'sqs:GetQueueAttributes'],
          resources: [workQueue.queueArn],
        }),
        new iam.PolicyStatement({
          actions: ['scheduler:GetSchedule', 'scheduler:UpdateSchedule'],
          resources: [minuteSchedule.attrArn],
        }),
        new iam.PolicyStatement({
          actions: ['iam:PassRole'],
          resources: [scheduleRole.roleArn],
          conditions: {
            StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' },
          },
        }),
        new iam.PolicyStatement({
          actions: ['cloudwatch:EnableAlarmActions', 'cloudwatch:DisableAlarmActions'],
          resources: [heartbeatAlarm.alarmArn],
        }),
      ],
    });
    const fatalPausedAlarm = alarm(
      'FatalPaused',
      'investec-ynab-fatal-paused',
      'A permanent authentication, schema, configuration, or invariant failure paused the runtime. Inspect the fatal error and repair it before deliberately resuming live mode.',
      fatalPausedMetric,
      0,
    );
    const schedulerDlqAlarm = alarm(
      'SchedulerDlqMessages',
      'investec-ynab-scheduler-dlq-messages',
      'Scheduler delivery reached its dead-letter queue. Inspect the failed event and Scheduler-to-SQS role, then enqueue a fresh run after repair.',
      schedulerDlq.metricApproximateNumberOfMessagesVisible(),
      0,
    );
    const workerDlqAlarm = alarm(
      'WorkerDlqMessages',
      'investec-ynab-worker-dlq-messages',
      'A worker message failed five times and reached the worker DLQ. Inspect logs and ledger state; do not delete or replay it blindly.',
      workerDlq.metricApproximateNumberOfMessagesVisible(),
      0,
    );
    const aiCreditsAlarm = alarm(
      'AiCreditsExhausted',
      'investec-ynab-ai-credits-exhausted',
      "The configured OpenAI API key has no spendable credits, so new merchants cannot receive web-backed payee and category suggestions. Check billing for the key's project and restore credits.",
      new cloudwatch.Metric({
        namespace: 'InvestecYnab',
        metricName: 'AiCreditsExhausted',
        dimensionsMap: { service: 'sync' },
        statistic: 'sum',
        period: cdk.Duration.hours(1),
      }),
      0,
    );
    // Keep only alarms that represent durable data loss risk or a runtime that
    // cannot recover without the operator. Transient failures remain visible in
    // the dashboard and logs and are covered by retries, overlap, and heartbeat.
    [fatalPausedAlarm, schedulerDlqAlarm, workerDlqAlarm, aiCreditsAlarm].forEach((item) =>
      item.addAlarmAction(new cloudwatchActions.SnsAction(alertTopic)),
    );
    new cloudwatch.Dashboard(this, 'Dashboard', {
      dashboardName: 'investec-ynab-sync',
      widgets: [
        [
          new cloudwatch.GraphWidget({
            title: 'Worker health',
            left: [worker.metricErrors(), worker.metricDuration()],
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'Queue age',
            left: [workQueue.metricApproximateAgeOfOldestMessage()],
          }),
        ],
        [
          new cloudwatch.GraphWidget({
            title: 'Operator review queue (non-paging)',
            left: [
              new cloudwatch.Metric({
                namespace: 'InvestecYnab',
                metricName: 'AttentionCreated',
                dimensionsMap: { service: 'sync' },
                statistic: 'sum',
                period: cdk.Duration.minutes(5),
              }),
              new cloudwatch.Metric({
                namespace: 'InvestecYnab',
                metricName: 'PersistentHeldCredit',
                dimensionsMap: { service: 'sync' },
                statistic: 'sum',
                period: cdk.Duration.minutes(5),
              }),
            ],
          }),
        ],
      ],
    });
    new cdk.CfnOutput(this, 'WorkQueueUrl', { value: workQueue.queueUrl });
    new cdk.CfnOutput(this, 'LedgerTableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'SchedulerName', { value: minuteSchedule.name ?? minuteSchedule.ref });
    new cdk.CfnOutput(this, 'HeartbeatAlarmName', { value: heartbeatAlarm.alarmName });
    new cdk.CfnOutput(this, 'AlertTopicArn', { value: alertTopic.topicArn });
    new cdk.CfnOutput(this, 'OperatorPolicyArn', { value: operatorPolicy.managedPolicyArn });
  }
}
