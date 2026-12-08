export class LlmProxyError extends Error {
  readonly statusCode: number

  constructor(message: string, statusCode = 500) {
    super(message)
    this.name = "LlmProxyError"
    this.statusCode = statusCode
  }
}
