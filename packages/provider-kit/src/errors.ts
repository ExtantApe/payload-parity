export class ProviderSettingsError extends Error {
  constructor(provider: string, detail: string) {
    super(`Settings for provider "${provider}" are not valid: ${detail}`)
    this.name = 'ProviderSettingsError'
  }
}

export class ProviderDefinitionError extends Error {
  constructor(detail: string) {
    super(`Provider definition is not valid: ${detail}`)
    this.name = 'ProviderDefinitionError'
  }
}

export class ProviderCallError extends Error {
  constructor(provider: string, capability: string, detail: string) {
    super(`Provider "${provider}" could not run "${capability}": ${detail}`)
    this.name = 'ProviderCallError'
  }
}

export class SecretError extends Error {
  constructor(detail: string) {
    super(detail)
    this.name = 'SecretError'
  }
}
