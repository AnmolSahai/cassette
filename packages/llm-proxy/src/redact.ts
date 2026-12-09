import {
  combineRedactionRules,
  defaultRedactionRules,
  REDACTED,
  type RedactionRule,
} from "agent-cassette-core"

/**
 * OpenAI sends the org and project on the request, and echoes them on the response.
 * They are account identifiers. Request ids (`x-request-id`, `openai-request-id`,
 * `request-id`) are not in this set and stay on the cassette so replay can return them.
 */
const OPENAI_SECRET_HEADERS = new Set(["openai-organization", "openai-project"])

export const openaiHeaderRule: RedactionRule = {
  id: "openai-headers",
  apply(visit) {
    if (visit.location !== "header" || visit.key === undefined) {
      return undefined
    }
    if (!OPENAI_SECRET_HEADERS.has(visit.key.toLowerCase())) {
      return undefined
    }
    if (visit.value === REDACTED) {
      return undefined
    }
    return REDACTED
  },
}

/** Default Cassette rules plus the OpenAI account headers. Caller rules are kept. */
export function llmRedactionRules(extra: readonly RedactionRule[] | undefined): readonly RedactionRule[] {
  const rest = extra ?? defaultRedactionRules
  if (rest.includes(openaiHeaderRule)) {
    return rest
  }
  return combineRedactionRules([openaiHeaderRule], rest)
}
