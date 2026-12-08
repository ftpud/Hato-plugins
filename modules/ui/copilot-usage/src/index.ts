import { usageMeter } from '@hato/sdk/usage-meter';

// Copilot's monthly allowance. The ACP service calls the provider's `limits` method and publishes
// acp.limits, which the Assistant rail draws as a single bar (expanded) or ring (collapsed).
export default usageMeter('copilot-usage', 'copilot', 'Copilot', {
  command: 'copilot account quota',
  liveHint: 'The Copilot CLI answers with its own sign-in; Hato does not read your GitHub token.',
});
