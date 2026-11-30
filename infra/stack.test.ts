import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';

import { InvestecYnabStack } from './stack.js';

describe('InvestecYnabStack safety contract', () => {
  const template = Template.fromStack(
    new InvestecYnabStack(new cdk.App(), 'TestStack', { env: { region: 'af-south-1' } }),
  );

  it('keeps the minute schedule disabled at deployment', () => {
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      Name: 'investec-ynab-minute',
      State: 'DISABLED',
      ScheduleExpression: 'rate(1 minute)',
      FlexibleTimeWindow: { Mode: 'OFF' },
    });
  });

  it('serializes the worker through its single FIFO message group and retains protected state', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Architectures: ['arm64'],
      ReservedConcurrentExecutions: Match.absent(),
      Timeout: 50,
      VpcConfig: Match.absent(),
    });
    template.hasResourceProperties('AWS::DynamoDB::Table', {
      BillingMode: 'PAY_PER_REQUEST',
      DeletionProtectionEnabled: true,
      // CloudFormation's false flag selects DynamoDB's always-on AWS-owned
      // encryption instead of an account-visible, metered KMS key.
      SSESpecification: { SSEEnabled: false },
      TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: true },
      GlobalSecondaryIndexes: Match.arrayWith([
        Match.objectLike({ IndexName: 'DueStateIndex' }),
        Match.objectLike({ IndexName: 'YnabMatchIndex' }),
      ]),
    });
  });

  it('uses a one-hour encrypted FIFO work queue with five receives', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      FifoQueue: true,
      ContentBasedDeduplication: true,
      MessageRetentionPeriod: 3600,
      VisibilityTimeout: 300,
      SqsManagedSseEnabled: true,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 5 }),
    });
  });

  it('lets the worker enqueue serialized bounded-backfill continuations', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          WORK_QUEUE_URL: { Ref: Match.stringLikeRegexp('WorkQueue') },
        }),
      },
    });
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: Match.arrayWith(['sqs:SendMessage']),
            Effect: 'Allow',
            Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('WorkQueue'), 'Arn'] },
          }),
        ]),
      },
      Roles: Match.arrayWith([{ Ref: Match.stringLikeRegexp('WorkerServiceRole') }]),
    });
  });

  it('creates a guarded heartbeat alarm', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'investec-ynab-heartbeat',
      AlarmDescription: Match.stringLikeRegexp('No successful or paused worker heartbeat'),
      ComparisonOperator: 'LessThanThreshold',
      TreatMissingData: 'breaching',
      EvaluationPeriods: 2,
      DatapointsToAlarm: 2,
    });
    expect(template.findResources('AWS::SNS::Topic')).not.toEqual({});
  });

  it('keeps transient provider and capacity signals diagnostic instead of metered alarms', () => {
    const alarms = JSON.stringify(template.findResources('AWS::CloudWatch::Alarm'));
    const dashboard = JSON.stringify(template.findResources('AWS::CloudWatch::Dashboard'));
    expect(alarms).not.toContain('investec-ynab-worker-errors');
    expect(alarms).not.toContain('investec-ynab-worker-duration-p95');
    expect(alarms).not.toContain('investec-ynab-work-queue-age');
    expect(alarms).not.toContain('investec-ynab-worker-throttles');
    expect(alarms).not.toContain('investec-ynab-dynamodb-throttles');
    expect(alarms).not.toContain('investec-ynab-scheduler-target-errors');
    expect(alarms).not.toContain('investec-ynab-scheduler-dropped-invocations');
    expect(dashboard).toContain('Errors');
    expect(dashboard).toContain('Duration');
    expect(dashboard).toContain('ApproximateAgeOfOldestMessage');
  });

  it('pages when a permanent failure has paused the runtime', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'investec-ynab-fatal-paused',
      Namespace: 'InvestecYnab',
      MetricName: 'FatalPaused',
      Threshold: 0,
      Period: 60,
      AlarmActions: Match.anyValue(),
    });
  });

  it('pages on durable scheduler and worker delivery failures', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'investec-ynab-scheduler-dlq-messages',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      AlarmActions: Match.anyValue(),
    });
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      AlarmName: 'investec-ynab-worker-dlq-messages',
      MetricName: 'ApproximateNumberOfMessagesVisible',
      AlarmActions: Match.anyValue(),
    });
  });

  it('keeps operator review and held-credit observations visible but non-paging', () => {
    const alarms = JSON.stringify(template.findResources('AWS::CloudWatch::Alarm'));
    const dashboard = JSON.stringify(template.findResources('AWS::CloudWatch::Dashboard'));
    expect(alarms).not.toContain('AttentionItems');
    expect(alarms).not.toContain('PersistentHeldCredits');
    expect(dashboard).toContain('AttentionCreated');
    expect(dashboard).toContain('PersistentHeldCredit');
  });

  it('gives every alarm a stable name but emails only actionable failures', () => {
    const alarms = Object.values(template.findResources('AWS::CloudWatch::Alarm')).map(
      (resource) => resource.Properties as Record<string, unknown>,
    );
    expect(alarms).toHaveLength(5);
    for (const alarm of alarms) {
      expect(alarm.AlarmName).toEqual(expect.stringMatching(/^investec-ynab-/));
      expect(alarm.AlarmDescription).toEqual(expect.any(String));
      expect(String(alarm.AlarmDescription)).toMatch(/Inspect|Check|Repair|watch|resume/i);
    }
    const pagingNames = alarms
      .filter((alarm) => Array.isArray(alarm.AlarmActions))
      .map((alarm) => alarm.AlarmName)
      .sort();
    expect(pagingNames).toEqual([
      'investec-ynab-ai-credits-exhausted',
      'investec-ynab-fatal-paused',
      'investec-ynab-scheduler-dlq-messages',
      'investec-ynab-worker-dlq-messages',
    ]);
  });

  it('provides a secret-free least-privilege operator policy', () => {
    template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'iam:PassRole',
            Effect: 'Allow',
            Resource: { 'Fn::GetAtt': [Match.stringLikeRegexp('SchedulerRole'), 'Arn'] },
            Condition: {
              StringEquals: { 'iam:PassedToService': 'scheduler.amazonaws.com' },
            },
          }),
        ]),
      },
    });
    const policies = template.findResources('AWS::IAM::ManagedPolicy');
    const serialized = JSON.stringify(policies);
    expect(serialized).toContain('scheduler:UpdateSchedule');
    expect(serialized).toContain('iam:PassRole');
    expect(serialized).toContain('sqs:SendMessage');
    expect(serialized).toContain('dynamodb:Query');
    expect(serialized).not.toContain('secretsmanager:');
  });

  it('reads only the configured encrypted credential parameter', () => {
    template.hasResourceProperties('AWS::Lambda::Function', {
      Environment: {
        Variables: Match.objectLike({
          CREDENTIAL_PARAMETER_NAME: { Ref: 'CredentialParameterName' },
        }),
      },
    });
    const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));
    expect(policies).toContain('ssm:GetParameter');
    expect(policies).toContain('kms:Decrypt');
    expect(policies).toContain('kms:ViaService');
    expect(policies).toContain('kms:EncryptionContext:PARAMETER_ARN');
    expect(policies).not.toContain('secretsmanager:');
  });
});
