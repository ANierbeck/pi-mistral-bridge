// Drives a registered provider's `refreshModels` callback the way Pi's
// ModelRuntime does (ADR-0032), without a real runtime: the cache phase
// (`allowNetwork` false) with an optional stored snapshot, or the network
// phase. Resolves with the list Pi would apply.
export interface RegisteredProvider {
  name: string;
  config: any;
}

export function refreshOf(
  registrations: readonly RegisteredProvider[],
  options: { allowNetwork?: boolean; stored?: unknown[] } = {}
): Promise<any[]> {
  const config = registrations.at(-1)?.config;
  if (typeof config?.refreshModels !== 'function') throw new Error('no refreshModels registered');
  return config.refreshModels({
    allowNetwork: options.allowNetwork ?? false,
    stored: options.stored ? { models: options.stored } : undefined,
    publish: async () => true,
    signal: new AbortController().signal,
  });
}
