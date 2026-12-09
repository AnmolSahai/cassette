import OpenAI from "openai"

const model = process.env["OPENAI_MODEL"] ?? "gpt-4o-mini"
const baseURL = openaiBaseUrl(process.env["OPENAI_BASE_URL"])
const client = new OpenAI({
  maxRetries: 0,
  timeout: 30_000,
  ...(baseURL !== undefined ? { baseURL } : {}),
})
const response = await client.chat.completions.create({
  model,
  messages: [{ role: "user", content: "Reply with the single word hi" }],
  max_completion_tokens: 8,
  temperature: 0,
  store: false,
})
const text = response.choices[0]?.message?.content ?? ""
const usage = response.usage
process.stdout.write(`ANSWER ${text}\n`)
process.stdout.write(`TOKENS ${usage?.prompt_tokens ?? 0} ${usage?.completion_tokens ?? 0}\n`)

function openaiBaseUrl(value: string | undefined): string | undefined {
  if (value === undefined || value.length === 0) {
    return undefined
  }
  const base = value.replace(/\/$/, "")
  return base.endsWith("/v1") ? base : `${base}/v1`
}
