import * as cdk from 'aws-cdk-lib';
import { BudgetStack } from './budget-stack.js';
import { InvestecYnabStack } from './stack.js';

const app = new cdk.App();
for (const stack of [
  new InvestecYnabStack(app, 'InvestecYnabStack', { env: { region: 'af-south-1' } }),
  new BudgetStack(app, 'InvestecYnabBudgetStack', { env: { region: 'us-east-1' } }),
]) {
  cdk.Tags.of(stack).add('Project', 'investec-ynab');
}
