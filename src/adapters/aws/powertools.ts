import { Logger as PowertoolsLogger } from '@aws-lambda-powertools/logger';
import { Metrics as PowertoolsMetrics, MetricUnit } from '@aws-lambda-powertools/metrics';

import type { Logger, Metrics } from '../../ports/runtime.js';

export class AwsLogger implements Logger {
  private readonly logger = new PowertoolsLogger({ serviceName: 'investec-ynab-sync' });
  info(message: string, context: Readonly<Record<string, unknown>> = {}): void {
    this.logger.info(message, context);
  }
  warn(message: string, context: Readonly<Record<string, unknown>> = {}): void {
    this.logger.warn(message, context);
  }
  error(message: string, context: Readonly<Record<string, unknown>> = {}): void {
    this.logger.error(message, context);
  }
}

export class AwsMetrics implements Metrics {
  readonly metrics = new PowertoolsMetrics({ namespace: 'InvestecYnab', serviceName: 'sync' });
  increment(name: string, value = 1): void {
    this.metrics.addMetric(name, MetricUnit.Count, value);
  }
  timing(name: string, milliseconds: number): void {
    this.metrics.addMetric(name, MetricUnit.Milliseconds, milliseconds);
  }
  flush(): void {
    this.metrics.publishStoredMetrics();
  }
}
