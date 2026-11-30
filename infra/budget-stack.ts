import * as cdk from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as ce from 'aws-cdk-lib/aws-ce';
import type { Construct } from 'constructs';

/** AWS Budgets is deployed from us-east-1 because CloudFormation does not expose it in af-south-1. */
export class BudgetStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const alertEmail = new cdk.CfnParameter(this, 'AlertEmail', {
      type: 'String',
      description: 'Email address for cost alerts.',
    });
    new budgets.CfnBudget(this, 'Budget', {
      budget: {
        budgetName: 'investec-ynab-monthly',
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: 5, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold: 3,
            thresholdType: 'ABSOLUTE_VALUE',
          },
          subscribers: [{ subscriptionType: 'EMAIL', address: alertEmail.valueAsString }],
        },
        {
          notification: {
            notificationType: 'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold: 5,
            thresholdType: 'ABSOLUTE_VALUE',
          },
          subscribers: [{ subscriptionType: 'EMAIL', address: alertEmail.valueAsString }],
        },
      ],
    });
    const monitor = new ce.CfnAnomalyMonitor(this, 'CostAnomalyMonitor', {
      monitorName: 'investec-ynab-cost-monitor',
      monitorType: 'CUSTOM',
      monitorSpecification: JSON.stringify({
        Tags: { Key: 'Project', Values: ['investec-ynab'] },
      }),
    });
    new ce.CfnAnomalySubscription(this, 'CostAnomalySubscription', {
      subscriptionName: 'investec-ynab-cost-anomalies',
      frequency: 'DAILY',
      monitorArnList: [monitor.attrMonitorArn],
      threshold: 1,
      subscribers: [{ type: 'EMAIL', address: alertEmail.valueAsString }],
    });
  }
}
