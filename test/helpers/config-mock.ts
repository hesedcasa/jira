import type {Config} from '@oclif/core'

export function createMockConfig(): Config {
  return {
    bin: 'jira',
    configDir: '/tmp/test-config',
    // The members below are inert for direct run() tests but let a test drive
    // the full _run() lifecycle: init() reads userAgent and removeEnvVar()
    // resolves scoped env-var keys, while topicSeparator ':' keeps oclif's
    // argv normalization a no-op.
    runHook: async () => ({failures: [], successes: []}),
    scopedEnvVar: () => undefined,
    scopedEnvVarKey: (name: string) => `${name}`,
    scopedEnvVarKeys: () => [],
    topicSeparator: ':' as ' ' | ':',
    userAgent: '@hesed/jira test',
  } as unknown as Config
}
