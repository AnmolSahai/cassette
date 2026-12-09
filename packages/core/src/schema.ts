import { z } from "zod";

import { assertNever } from "./assertNever.js";
import { CASSETTE_VERSION } from "./constants.js";

const sha256Schema = z.string().regex(/^sha256:[a-f0-9]{64}$/);

export const providerSchema = z.enum(["openai", "anthropic", "generic"]);
export const mcpTransportSchema = z.enum(["stdio", "streamable-http"]);
export const directionSchema = z.enum(["client-to-server", "server-to-client"]);
export const interactionErrorTypeSchema = z.enum(["timeout", "transport", "protocol", "cancelled"]);

export const timingSchema = z
  .object({
    offsetMs: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative(),
    streamChunkOffsetsMs: z.array(z.number().int().nonnegative()).optional(),
  })
  .strict();

export const matchMetaSchema = z
  .object({
    inputHash: sha256Schema,
    chainHash: sha256Schema,
    occurrence: z.number().int().nonnegative(),
    /**
     * Causal index within the session. Present on version 1.1.
     * Concurrent exchanges are ordered by start time, not completion.
     */
    sequence: z.number().int().nonnegative().optional(),
  })
  .strict();

export const redactionMarkSchema = z
  .object({
    path: z.string(),
    redactor: z.string().min(1),
  })
  .strict();

export const httpRequestSchema = z
  .object({
    method: z.string().min(1),
    url: z.string().min(1),
    headers: z.record(z.string()),
    body: z.unknown().optional(),
  })
  .strict();

export const httpResponseSchema = z
  .object({
    status: z.number().int(),
    headers: z.record(z.string()),
    body: z.unknown().optional(),
  })
  .strict();

export const interactionErrorSchema = z
  .object({
    type: interactionErrorTypeSchema,
    message: z.string(),
  })
  .strict();

const idSessionSchema = z
  .object({
    id: z.string().min(1),
  })
  .strict();

export const mcpSessionSchema = z
  .object({
    id: z.string().min(1),
    protocolVersion: z.string().min(1).optional(),
  })
  .strict();

const jsonRpcIdSchema = z.union([z.string(), z.number()]);

export const jsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: jsonRpcIdSchema,
    method: z.string().min(1),
    params: z.unknown().optional(),
  })
  .strict();

export const jsonRpcNotificationSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    method: z.string().min(1),
    params: z.unknown().optional(),
  })
  .strict();

export const jsonRpcMessageSchema = z.union([jsonRpcRequestSchema, jsonRpcNotificationSchema]);

export const jsonRpcErrorObjectSchema = z
  .object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  })
  .strict();

export const jsonRpcSuccessSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([jsonRpcIdSchema, z.null()]),
    result: z.unknown(),
  })
  .strict();

export const jsonRpcFailureSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: z.union([jsonRpcIdSchema, z.null()]),
    error: jsonRpcErrorObjectSchema,
  })
  .strict();

export const jsonRpcResponseSchema = z.union([jsonRpcSuccessSchema, jsonRpcFailureSchema]);

export const mcpHttpSchema = z
  .object({
    request: z
      .object({
        method: z.string().min(1),
        url: z.string().min(1),
        headers: z.record(z.string()),
      })
      .strict(),
    response: z
      .object({
        status: z.number().int(),
        headers: z.record(z.string()),
      })
      .strict()
      .optional(),
  })
  .strict();

const frameShape = {
  seq: z.number().int().nonnegative(),
  id: z.string().min(1),
  timing: timingSchema,
  match: matchMetaSchema,
  redactions: z.array(redactionMarkSchema),
};

export const llmInteractionSchema = z
  .object({
    ...frameShape,
    kind: z.literal("llm"),
    provider: providerSchema,
    session: idSessionSchema,
    request: httpRequestSchema,
    response: httpResponseSchema.optional(),
    error: interactionErrorSchema.optional(),
  })
  .strict();

export const mcpInteractionSchema = z
  .object({
    ...frameShape,
    kind: z.literal("mcp"),
    transport: mcpTransportSchema,
    session: mcpSessionSchema,
    direction: directionSchema,
    message: jsonRpcMessageSchema,
    response: jsonRpcResponseSchema.optional(),
    http: mcpHttpSchema.optional(),
    error: interactionErrorSchema.optional(),
  })
  .strict();

export const httpInteractionSchema = z
  .object({
    ...frameShape,
    kind: z.literal("http"),
    session: idSessionSchema,
    request: httpRequestSchema,
    response: httpResponseSchema.optional(),
    error: interactionErrorSchema.optional(),
  })
  .strict();

export const interactionSchema = z.discriminatedUnion("kind", [
  llmInteractionSchema,
  mcpInteractionSchema,
  httpInteractionSchema,
]);

const cassetteVersionSchema = z.union([z.literal(1), z.literal(CASSETTE_VERSION)]);

const cassetteObjectSchema = z
  .object({
    version: cassetteVersionSchema,
    name: z.string().min(1),
    recordedAt: z.string().datetime({ offset: true }).optional(),
    meta: z.record(z.string()).optional(),
    interactions: z.array(interactionSchema),
  })
  .strict();

export const cassetteSchema = cassetteObjectSchema.superRefine((cassette, ctx) => {
  const seenIds = new Set<string>();
  for (const [index, interaction] of cassette.interactions.entries()) {
    if (interaction.seq !== index) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["interactions", index, "seq"],
        message: `seq must be ${index} so frames stay ordered`,
      });
    }
    if (seenIds.has(interaction.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["interactions", index, "id"],
        message: `duplicate interaction id "${interaction.id}"`,
      });
    }
    seenIds.add(interaction.id);
    refineInteraction(interaction, index, ctx);
    refineSequence(cassette.version, interaction, index, ctx);
  }
});

function refineSequence(
  version: z.infer<typeof cassetteVersionSchema>,
  interaction: z.infer<typeof interactionSchema>,
  index: number,
  ctx: z.RefinementCtx,
): void {
  const sequence = interaction.match.sequence;
  switch (version) {
    case 1:
      if (sequence !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["interactions", index, "match", "sequence"],
          message: "version 1 interactions cannot include match.sequence",
        });
      }
      return;
    case 1.1:
      if (sequence === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["interactions", index, "match", "sequence"],
          message: "version 1.1 interactions require match.sequence",
        });
      }
      return;
    default:
      assertNever(version);
  }
}

function refineInteraction(
  interaction: z.infer<typeof interactionSchema>,
  index: number,
  ctx: z.RefinementCtx,
): void {
  switch (interaction.kind) {
    case "llm":
    case "http":
      return;
    case "mcp": {
      if (interaction.transport === "stdio" && interaction.http !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["interactions", index, "http"],
          message: "stdio interactions cannot include an http envelope",
        });
      }
      if (interaction.transport === "streamable-http" && interaction.http === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["interactions", index, "http"],
          message: "streamable-http interactions require an http envelope",
        });
      }
      if (!Object.hasOwn(interaction.message, "id") && interaction.response !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["interactions", index, "response"],
          message: "JSON-RPC notifications cannot include a response",
        });
      }
      return;
    }
    default:
      assertNever(interaction);
  }
}

export type Provider = z.infer<typeof providerSchema>;
export type McpTransport = z.infer<typeof mcpTransportSchema>;
export type Direction = z.infer<typeof directionSchema>;
export type Timing = z.infer<typeof timingSchema>;
export type MatchMeta = z.infer<typeof matchMetaSchema>;
export type RedactionMark = z.infer<typeof redactionMarkSchema>;
export type HttpRequest = z.infer<typeof httpRequestSchema>;
export type HttpResponse = z.infer<typeof httpResponseSchema>;
export type InteractionError = z.infer<typeof interactionErrorSchema>;
export type McpSession = z.infer<typeof mcpSessionSchema>;
export type JsonRpcRequest = z.infer<typeof jsonRpcRequestSchema>;
export type JsonRpcNotification = z.infer<typeof jsonRpcNotificationSchema>;
export type JsonRpcMessage = z.infer<typeof jsonRpcMessageSchema>;
export type JsonRpcSuccess = z.infer<typeof jsonRpcSuccessSchema>;
export type JsonRpcFailure = z.infer<typeof jsonRpcFailureSchema>;
export type JsonRpcResponse = z.infer<typeof jsonRpcResponseSchema>;
export type McpHttpEnvelope = z.infer<typeof mcpHttpSchema>;
export type LlmInteraction = z.infer<typeof llmInteractionSchema>;
export type McpInteraction = z.infer<typeof mcpInteractionSchema>;
export type HttpInteraction = z.infer<typeof httpInteractionSchema>;
export type Interaction = z.infer<typeof interactionSchema>;
export type Cassette = z.infer<typeof cassetteSchema>;
