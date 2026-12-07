// A made-up config written in TypeScript. Node strips the types when it loads it.
type Kind = 'host' | 'source'

const provider = (name: string, kind: Kind) => ({
  name,
  kind,
  settings: {} as Record<string, unknown>,
  capabilities: (): string[] => [],
  isWrite: (): boolean => false,
  read: async (): Promise<{ state: 'unknown'; reason: string; readAt: string }> => ({ state: 'unknown', reason: 'made up', readAt: new Date(0).toISOString() }),
})

export default {
  sites: [
    {
      name: 'meadow-notes',
      source: provider('fake-source', 'source'),
      environments: [{ name: 'dev', branch: 'dev', host: provider('fake-host', 'host') }],
    },
  ],
}
