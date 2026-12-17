'use strict';

function createExecutionRouter({ capabilities, commandCenter, logs }) {
  function route({ capability, params = {}, deviceId }) {
    const planned = capabilities.plan(capability, params, deviceId);
    const executor = capability.startsWith('worker.termux.') ? 'termux' : planned.scope === 'android' ? 'android' : 'desktop';
    return { ...planned, executor };
  }
  async function submit(input) {
    const planned = route(input);
    logs?.info('execution_router', 'توجيه إلى منفذ القدرة المسجلة', { executor: planned.executor, capability: planned.capability, deviceId: planned.deviceId });
    // CommandCenter owns exact-parameter approvals, idempotency and verification.
    // No second queue, worker engine or permissive shell executor is created here.
    return commandCenter.submitCapability({ ...input, capability: planned.capability, params: planned.params, deviceId: planned.deviceId || undefined });
  }
  return { route, submit };
}
module.exports = { createExecutionRouter };
