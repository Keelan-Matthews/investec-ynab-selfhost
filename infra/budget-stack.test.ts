import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';

import { BudgetStack } from './budget-stack.js';

describe('BudgetStack', () => {
  const template = Template.fromStack(
    new BudgetStack(new cdk.App(), 'BudgetTest', { env: { region: 'us-east-1' } }),
  );

  it('creates the USD 3 and USD 5 budget notifications', () => {
    template.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: {
        BudgetLimit: { Amount: 5, Unit: 'USD' },
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
      },
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Notification: {
            ComparisonOperator: 'GREATER_THAN',
            NotificationType: 'ACTUAL',
            Threshold: 3,
            ThresholdType: 'ABSOLUTE_VALUE',
          },
        }),
        Match.objectLike({
          Notification: {
            ComparisonOperator: 'GREATER_THAN',
            NotificationType: 'FORECASTED',
            Threshold: 5,
            ThresholdType: 'ABSOLUTE_VALUE',
          },
        }),
      ]),
    });
    const budget = Object.values(template.findResources('AWS::Budgets::Budget'))[0];
    expect(budget).toBeDefined();
  });

  it('creates a daily tagged-project cost anomaly subscription', () => {
    template.hasResourceProperties('AWS::CE::AnomalyMonitor', {
      MonitorType: 'CUSTOM',
      MonitorName: 'investec-ynab-cost-monitor',
    });
    template.hasResourceProperties('AWS::CE::AnomalySubscription', {
      Frequency: 'DAILY',
      SubscriptionName: 'investec-ynab-cost-anomalies',
      Threshold: 1,
    });
  });
});
