// Real-DSH test fixture: invoke the native approval service before the first model step.
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/dsh-user-approval';

export const inject = ['approval'];
export function apply(ctx: Context): void {
  const asked = new Set<string>();
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (!asked.has(agent.id)) {
      asked.add(agent.id);
      const outcome = await ctx.approval.request({
        agent,
        toolName: 'cluster-test',
        reason: 'Verify cross-node approval routing',
        signal,
      });
      if (outcome !== 'allowed-once') return { kind: 'reject' };
    }
    return next();
  });
}
