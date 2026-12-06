// One line per problem, each with the place in the config it came from.
// Messages never repeat a value from the config, because a value may be a secret.
export class ConfigError extends Error {
  readonly problems: string[]
  constructor(problems: string[]) {
    super(`The config has ${problems.length} problem${problems.length === 1 ? '' : 's'}:\n${problems.map((p) => `- ${p}`).join('\n')}`)
    this.name = 'ConfigError'
    this.problems = problems
  }
}
