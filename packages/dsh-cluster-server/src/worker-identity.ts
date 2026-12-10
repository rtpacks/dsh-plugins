import type { Context } from '@deepseek-ai/cordis';
import type {} from 'dsh-cluster-coordinator';

export const inject = ['cluster', 'sessionController'];
export function apply(ctx: Context): void {
  if (!process.send) throw new Error('Start this worker through dsh-cluster-server start');
  process.send({
    type: 'dsh-cluster-worker-ready',
    nodeId: ctx.cluster.config.nodeId,
    instanceId: ctx.cluster.instanceId,
  });
}
