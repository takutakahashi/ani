import { getConfig } from "@/src/config/runtime";
import { selectRule } from "@/src/matcher/match";
import {
  normalizeAnthropicMessages,
  normalizeChatMessages,
  normalizeResponseInput,
  type PromptPart,
} from "@/src/prompt/normalize";
import { createFunctionHelp, findEchoDirective } from "@/src/prompt/echo-directive";
import { findReturnDirective, type ReturnDirective } from "@/src/prompt/return-directive";
import { findToolDirective } from "@/src/prompt/tool-directive";
import { createPlan, estimateTokens, type ResponsePlan } from "@/src/scenario/plan";

interface RequestBody {
  model?: unknown;
  messages?: unknown;
  input?: unknown;
  max_tokens?: unknown;
  system?: unknown;
  stream?: unknown;
}

type Endpoint = "chat" | "responses" | "anthropic";

export async function handleChatCompletions(request: Request): Promise<Response> {
  return handleGeneration(request, "chat");
}

export async function handleResponses(request: Request): Promise<Response> {
  return handleGeneration(request, "responses");
}

export async function handleAnthropicMessages(request: Request): Promise<Response> {
  return handleGeneration(request, "anthropic");
}

export function handleModels(request: Request): Response {
  const config = getConfig();
  const unauthorized = authenticate(request, config.server.api_key);
  if (unauthorized !== undefined) return unauthorized;
  const now = Math.floor(Date.now() / 1_000);
  return json({
    object: "list",
    data: [{ id: config.defaults.model, object: "model", created: now, owned_by: "ani" }],
  });
}

async function handleGeneration(request: Request, endpoint: Endpoint): Promise<Response> {
  const started = performance.now();
  const config = getConfig();
  const unauthorized = authenticate(request, config.server.api_key, endpoint);
  if (unauthorized !== undefined) return unauthorized;

  try {
    const body = await readJson(request, config.server.max_body_bytes);
    if (typeof body.model !== "string" || body.model.length === 0) {
      return endpointError(endpoint, 400, "model must be a non-empty string", "invalid_request_error", "invalid_value");
    }
    if (endpoint === "anthropic" && (!Number.isInteger(body.max_tokens) || (body.max_tokens as number) <= 0)) {
      return endpointError(endpoint, 400, "max_tokens must be a positive integer", "invalid_request_error", "invalid_value");
    }

    let parts: PromptPart[];
    try {
      parts = endpoint === "chat"
        ? normalizeChatMessages(body.messages)
        : endpoint === "anthropic"
          ? normalizeAnthropicMessages(body.system, body.messages)
          : normalizeResponseInput(body.input);
    } catch (error) {
      return endpointError(
        endpoint,
        400,
        error instanceof Error ? error.message : String(error),
        "invalid_request_error",
        "invalid_value",
      );
    }

    const rule = selectRule(config.rules, { model: body.model, headers: request.headers, parts });
    const plan = createPlan(config, rule, body.model, parts);
    const directive = findReturnDirective(parts);
    const echoText = findEchoDirective(parts);
    const commandId = findToolDirective(parts);
    if (echoText !== undefined) applyResponseText(plan, echoText);
    else if (commandId !== undefined) {
      const command = config.commands.find((candidate) => candidate.id === commandId);
      if (command === undefined) {
        applyResponseText(plan, `Unknown command id: ${commandId}\n\n${createFunctionHelp(config.commands.map(({ id }) => id))}`);
      } else {
        plan.command = command;
        plan.text = "";
        plan.outputTokens = estimateTokens(JSON.stringify(command.input));
      }
    } else if (directive !== undefined) applyReturnDirective(plan, directive, request, body);
    else if (rule === undefined) applyResponseText(plan, createFunctionHelp(config.commands.map(({ id }) => id)));
    await delay(plan.latencyMs, request.signal);
    const response = render(plan, body.model, endpoint, body.stream === true);
    logRequest(request, endpoint, body.model, plan, performance.now() - started);
    return response;
  } catch (error) {
    if (error instanceof BodyError) {
      return endpointError(endpoint, error.status, error.message, "invalid_request_error", error.code);
    }
    if (request.signal.aborted) return new Response(null, { status: 499 });
    console.error(JSON.stringify({ event: "request.error", message: error instanceof Error ? error.message : String(error) }));
    return endpointError(endpoint, 500, "internal server error", "api_error", "internal_error");
  }
}

function applyResponseText(plan: ResponsePlan, text: string): void {
  plan.command = undefined;
  plan.text = text;
  plan.outputTokens = Math.ceil([...text].length / 4);
  if (plan.error !== undefined) plan.error = { ...plan.error, message: text };
}

function applyReturnDirective(
  plan: ResponsePlan,
  directive: ReturnDirective,
  request: Request,
  body: RequestBody,
): void {
  if (directive.status !== undefined) plan.status = directive.status;
  if (directive.latencyMs !== undefined) plan.latencyMs = directive.latencyMs;
  if (directive.retryAfter !== undefined) plan.headers["retry-after"] = directive.retryAfter;
  if (directive.responseText !== undefined) plan.text = directive.responseText;
  if (directive.debugResponse === true) plan.text = createDebugResponse(request, body);
  applyResponseText(plan, plan.text);
}

function createDebugResponse(request: Request, body: RequestBody): string {
  const headers = Object.fromEntries(
    [...request.headers].filter(([name]) => !isSensitiveHeader(name)),
  );
  return JSON.stringify({ method: request.method, url: request.url, headers, body });
}

function isSensitiveHeader(name: string): boolean {
  return /(?:authorization|cookie|credential|secret|token|api[-_]?key)/i.test(name);
}

function render(plan: ResponsePlan, model: string, endpoint: Endpoint, stream: boolean): Response {
  const headers = new Headers(plan.headers);
  if (plan.ruleId !== undefined) headers.set("x-ani-rule-id", plan.ruleId);
  if (endpoint === "anthropic") headers.set("request-id", `req_${randomId()}`);
  if (plan.status === 204 || plan.status === 205 || plan.status === 304) {
    return new Response(null, { status: plan.status, headers });
  }
  if (plan.status < 200 || plan.status >= 300) {
    const error = plan.error ?? {
      message: plan.text || `mock HTTP ${plan.status}`,
      type: "api_error",
      param: null,
      code: null,
    };
    if (endpoint === "anthropic") {
      return anthropicError(plan.status, error.message, anthropicErrorType(plan.status, error.type), headers);
    }
    return json({ error }, { status: plan.status, headers });
  }

  const created = Math.floor(Date.now() / 1_000);
  if (endpoint === "anthropic") {
    const message = createAnthropicResponse(plan, model, `msg_${randomId()}`);
    if (stream) return renderAnthropicStream(message, plan, headers);
    return json(message, { status: plan.status, headers });
  }
  if (endpoint === "chat") {
    const id = `chatcmpl_${randomId()}`;
    if (stream) return renderChatStream(plan, model, id, created, headers);
    return json(createChatResponse(plan, model, id, created), { status: plan.status, headers });
  }

  const responseId = `resp_${randomId()}`;
  const messageId = `msg_${randomId()}`;
  const response = createResponsesResponse(plan, model, responseId, messageId, created);
  if (stream) return renderResponsesStream(response, plan, messageId, headers);
  return json(response, { status: plan.status, headers });
}

function createAnthropicResponse(plan: ResponsePlan, model: string, id: string): Record<string, unknown> {
  const content = plan.command === undefined
    ? [{ type: "text", text: plan.text }]
    : [{ type: "tool_use", id: `toolu_${randomId()}`, name: plan.command.tool, input: plan.command.input }];
  return {
    id,
    type: "message",
    role: "assistant",
    content,
    model,
    stop_reason: plan.command === undefined ? "end_turn" : "tool_use",
    stop_sequence: null,
    usage: {
      input_tokens: plan.inputTokens,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: plan.outputTokens,
    },
  };
}

function renderAnthropicStream(
  message: Record<string, unknown>,
  plan: ResponsePlan,
  headers: Headers,
): Response {
  const initialMessage = {
    ...message,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: (message.usage as { input_tokens: number }).input_tokens, output_tokens: 0 },
  };
  const content = (message.content as Record<string, unknown>[])[0];
  const contentEvents = plan.command === undefined
    ? [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: plan.text } },
      ]
    : [
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: content.id, name: plan.command.tool, input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(plan.command.input) },
        },
      ];
  const events = [
    { type: "message_start", message: initialMessage },
    ...contentEvents,
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: plan.command === undefined ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: plan.outputTokens },
    },
    { type: "message_stop" },
  ];
  return sse(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`), headers);
}

function randomId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

function createChatResponse(plan: ResponsePlan, model: string, id: string, created: number): Record<string, unknown> {
  const message = plan.command === undefined
    ? { role: "assistant", content: plan.text, refusal: null, annotations: [] }
    : {
        role: "assistant",
        content: null,
        refusal: null,
        annotations: [],
        tool_calls: [createChatToolCall(plan)],
      };
  return {
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message,
        logprobs: null,
        finish_reason: plan.command === undefined ? "stop" : "tool_calls",
      },
    ],
    usage: {
      prompt_tokens: plan.inputTokens,
      completion_tokens: plan.outputTokens,
      total_tokens: plan.inputTokens + plan.outputTokens,
    },
  };
}

function createResponsesResponse(
  plan: ResponsePlan,
  model: string,
  responseId: string,
  messageId: string,
  created: number,
): Record<string, unknown> {
  return {
    id: responseId,
    object: "response",
    created_at: created,
    completed_at: created,
    status: "completed",
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    model,
    output: [
      plan.command === undefined
        ? createOutputMessage(messageId, plan.text, "completed")
        : createFunctionCall(plan, messageId, "completed"),
    ],
    output_text: plan.command === undefined ? plan.text : "",
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: { effort: null, summary: null },
    store: false,
    temperature: 1,
    text: { format: { type: "text" } },
    tool_choice: "auto",
    tools: [],
    top_p: 1,
    truncation: "disabled",
    usage: {
      input_tokens: plan.inputTokens,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: plan.outputTokens,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: plan.inputTokens + plan.outputTokens,
    },
    user: null,
    metadata: {},
  };
}

function createOutputMessage(id: string, text: string, status: "in_progress" | "completed"): Record<string, unknown> {
  return {
    id,
    type: "message",
    status,
    role: "assistant",
    content: status === "completed" ? [{ type: "output_text", text, annotations: [], logprobs: [] }] : [],
  };
}

function renderChatStream(plan: ResponsePlan, model: string, id: string, created: number, headers: Headers): Response {
  const base = { id, object: "chat.completion.chunk", created, model };
  const chunks = plan.command === undefined
    ? [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, logprobs: null, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: { content: plan.text }, logprobs: null, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: "stop" }] },
      ]
    : [
        { ...base, choices: [{ index: 0, delta: { role: "assistant", content: null }, logprobs: null, finish_reason: null }] },
        {
          ...base,
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, ...createChatToolCall(plan) }] },
            logprobs: null,
            finish_reason: null,
          }],
        },
        { ...base, choices: [{ index: 0, delta: {}, logprobs: null, finish_reason: "tool_calls" }] },
      ];
  return sse([...chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"], headers);
}

function renderResponsesStream(
  response: Record<string, unknown>,
  plan: ResponsePlan,
  messageId: string,
  headers: Headers,
): Response {
  const text = plan.text;
  const initialResponse = { ...response, completed_at: null, status: "in_progress", output: [], output_text: "", usage: null };
  const pendingMessage = plan.command === undefined
    ? createOutputMessage(messageId, "", "in_progress")
    : createFunctionCall(plan, messageId, "in_progress");
  const completedMessage = plan.command === undefined
    ? createOutputMessage(messageId, text, "completed")
    : createFunctionCall(plan, messageId, "completed");
  const emptyPart = { type: "output_text", text: "", annotations: [], logprobs: [] };
  const completedPart = { ...emptyPart, text };
  const itemEvents = plan.command === undefined
    ? [
        { type: "response.content_part.added", item_id: messageId, output_index: 0, content_index: 0, part: emptyPart },
        { type: "response.output_text.delta", item_id: messageId, output_index: 0, content_index: 0, delta: text, logprobs: [] },
        { type: "response.output_text.done", item_id: messageId, output_index: 0, content_index: 0, text, logprobs: [] },
        { type: "response.content_part.done", item_id: messageId, output_index: 0, content_index: 0, part: completedPart },
      ]
    : [
        {
          type: "response.function_call_arguments.delta",
          item_id: messageId,
          output_index: 0,
          delta: JSON.stringify(plan.command.input),
        },
        {
          type: "response.function_call_arguments.done",
          item_id: messageId,
          output_index: 0,
          arguments: JSON.stringify(plan.command.input),
        },
      ];
  const events = [
    { type: "response.created", response: initialResponse },
    { type: "response.output_item.added", output_index: 0, item: pendingMessage },
    ...itemEvents,
    { type: "response.output_item.done", output_index: 0, item: completedMessage },
    { type: "response.completed", response },
  ];
  return sse(
    events.map((event, sequenceNumber) => {
      const data = { ...event, sequence_number: sequenceNumber };
      return `event: ${event.type}\ndata: ${JSON.stringify(data)}\n\n`;
    }),
    headers,
  );
}

function createChatToolCall(plan: ResponsePlan): Record<string, unknown> {
  if (plan.command === undefined) throw new Error("command is required");
  return {
    id: `call_${randomId()}`,
    type: "function",
    function: { name: plan.command.tool, arguments: JSON.stringify(plan.command.input) },
  };
}

function createFunctionCall(
  plan: ResponsePlan,
  id: string,
  status: "in_progress" | "completed",
): Record<string, unknown> {
  if (plan.command === undefined) throw new Error("command is required");
  return {
    id,
    type: "function_call",
    status,
    arguments: status === "completed" ? JSON.stringify(plan.command.input) : "",
    call_id: `call_${id.slice(4)}`,
    name: plan.command.tool,
  };
}

function sse(events: string[], headers: Headers): Response {
  headers.set("content-type", "text/event-stream; charset=utf-8");
  headers.set("cache-control", "no-cache");
  return new Response(events.join(""), { status: 200, headers });
}

class BodyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function readJson(request: Request, maxBytes: number): Promise<RequestBody> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new BodyError(413, "request_too_large", `request body exceeds ${maxBytes} bytes`);
  }
  const source = await request.text();
  if (new TextEncoder().encode(source).byteLength > maxBytes) {
    throw new BodyError(413, "request_too_large", `request body exceeds ${maxBytes} bytes`);
  }
  try {
    const value: unknown = JSON.parse(source);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("body must be an object");
    return value as RequestBody;
  } catch (error) {
    throw new BodyError(400, "invalid_json", error instanceof Error ? error.message : "invalid JSON");
  }
}

function authenticate(request: Request, expected: string | undefined, endpoint: Endpoint = "chat"): Response | undefined {
  if (expected === undefined) return undefined;
  const authorized = endpoint === "anthropic"
    ? safeEqual(request.headers.get("x-api-key") ?? "", expected)
      || safeEqual(request.headers.get("authorization") ?? "", `Bearer ${expected}`)
    : safeEqual(request.headers.get("authorization") ?? "", `Bearer ${expected}`);
  if (!authorized) {
    if (endpoint === "anthropic") return anthropicError(401, "invalid x-api-key", "authentication_error");
    return apiError(401, "Incorrect API key provided", "invalid_request_error", "invalid_api_key");
  }
  return undefined;
}

function endpointError(
  endpoint: Endpoint,
  status: number,
  message: string,
  type: string,
  code: string | null,
): Response {
  return endpoint === "anthropic"
    ? anthropicError(status, message, anthropicErrorType(status, type))
    : apiError(status, message, type, code);
}

function anthropicErrorType(status: number, configuredType?: string): string {
  if (configuredType?.endsWith("_error")) return configuredType;
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  if (status >= 500) return "api_error";
  return "invalid_request_error";
}

function anthropicError(status: number, message: string, type: string, initialHeaders?: Headers): Response {
  const requestId = `req_${randomId()}`;
  const headers = new Headers(initialHeaders);
  headers.set("request-id", requestId);
  return json({ type: "error", error: { type, message }, request_id: requestId }, { status, headers });
}

function safeEqual(left: string, right: string): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
  }
  return difference === 0;
}

function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, milliseconds);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

function apiError(status: number, message: string, type: string, code: string | null, param: string | null = null): Response {
  return json({ error: { message, type, param, code } }, { status });
}

function json(body: unknown, init?: ResponseInit): Response {
  const headers = new Headers(init?.headers);
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { ...init, headers });
}

function logRequest(
  request: Request,
  endpoint: string,
  model: string,
  plan: ResponsePlan,
  elapsedMs: number,
): void {
  console.info(
    JSON.stringify({
      event: "request.completed",
      request_id: request.headers.get("x-request-id"),
      endpoint,
      model,
      rule_id: plan.ruleId ?? null,
      status: plan.status,
      latency_ms: Math.round(elapsedMs),
      input_tokens: plan.inputTokens,
      output_tokens: plan.outputTokens,
    }),
  );
}
