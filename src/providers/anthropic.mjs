/**
 * @import { ModelInput, Message, AssistantMessage, ModelOutput, PartialMessageContent } from "../model";
 * @import { AnthropicChatCompletion, AnthropicChatCompletionUsage, AnthropicMessage, AnthropicToolDefinition, AnthropicModelConfig, AnthropicAssistantMessage, AnthropicStreamEvent, AnthropicAssistantMessageContent, AnthropicRequestInput } from "./anthropic";
 * @import { ToolDefinition } from "../tool";
 */

import { loadAwsCredentials, signAwsRequest } from "./platform/awsSigV4.mjs";
import { readBedrockStreamEvents } from "./platform/bedrock.mjs";
import { getGoogleCloudAccessToken } from "./platform/googleCloud.mjs";
import { retryModelCall } from "./retryModelCall.mjs";

/**
 * @param {import("../model.definition").PlatformConfig} platformConfig
 * @param {AnthropicModelConfig} modelConfig
 * @param {ModelInput} input
 * @returns {Promise<ModelOutput | Error>}
 */
export async function callAnthropicModel(platformConfig, modelConfig, input) {
  return await retryModelCall("Anthropic", input, async (attempt) => {
    const {
      send,
      readStream,
      rejectResponse,
      onPartialMessageContent,
      reportUsage,
      retry,
    } = attempt;
    const messages = convertGenericMessageToAnthropicFormat(input.messages);
    const cacheEnabledMessages = enableContextCaching(
      messages,
      input.additionalCacheBreakpointIndices,
    );
    const tools = convertGenericToolDefinitionToAnthropicFormat(
      input.tools || [],
    );

    const url = (() => {
      switch (platformConfig.name) {
        case "anthropic":
          return `${platformConfig.baseURL}/v1/messages`;
        case "bedrock":
          return `${platformConfig.baseURL}/model/${modelConfig.model}/invoke-with-response-stream`;
        case "vertex-ai":
          return `${platformConfig.baseURL}/publishers/anthropic/models/${modelConfig.model}:streamRawPredict`;
        default:
          throw new Error(`Unsupported platform: ${platformConfig.name}`);
      }
    })();

    /** @type {Record<string,string>} */
    const headers = await (async () => {
      switch (platformConfig.name) {
        case "anthropic":
          return {
            ...platformConfig.customHeaders,
            "anthropic-version": "2023-06-01",
            "x-api-key": `${platformConfig.apiKey}`,
          };
        case "bedrock":
          return platformConfig.customHeaders ?? {};
        case "vertex-ai":
          return {
            ...platformConfig.customHeaders,
            Authorization: `Bearer ${await getGoogleCloudAccessToken()}`,
          };
      }
    })();

    const { model: _, ...modelConfigWithoutName } = modelConfig;
    const platformRequest = (() => {
      switch (platformConfig.name) {
        case "anthropic":
          return {
            ...modelConfig,
            stream: true,
          };
        case "bedrock":
          return {
            anthropic_version: "bedrock-2023-05-31",
            ...modelConfigWithoutName,
          };
        case "vertex-ai":
          return {
            anthropic_version: "vertex-2023-10-16",
            stream: true,
            ...modelConfigWithoutName,
          };
      }
    })();

    /** @type {AnthropicRequestInput} */
    const request = {
      ...platformRequest,
      system: cacheEnabledMessages
        .filter((m) => m.role === "system")
        .flatMap((m) => m.content),
      messages: cacheEnabledMessages.filter((m) => m.role !== "system"),
      tools: tools.length ? tools : undefined,
    };

    const runFetchDefault = async () =>
      send(url, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });

    // bedrock + sso profile
    const runFetchForBedrock = async () => {
      const region =
        url.match(/bedrock-runtime\.([\w-]+)\.amazonaws\.com/)?.[1] ?? "";
      const urlParsed = new URL(url);
      const { hostname, pathname } = urlParsed;

      const credentials = await loadAwsCredentials(
        platformConfig.name === "bedrock" ? platformConfig.awsProfile : "",
      );

      const signed = signAwsRequest(
        {
          method: "POST",
          hostname,
          path: pathname,
          headers: {
            host: hostname,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(request),
        },
        { region, service: "bedrock", credentials },
      );

      return send(url, {
        method: signed.method,
        headers: signed.headers,
        body: signed.body,
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });
    };

    const runFetch =
      platformConfig.name === "bedrock" ? runFetchForBedrock : runFetchDefault;

    const response = await runFetch();
    if (response.status !== 200) {
      return rejectResponse(response, "Failed to call Anthropic model", {
        retryable: response.status === 429 || response.status >= 500,
      });
    }

    if (!response.body) {
      throw new Error("Response body is empty");
    }

    const reader = response.body.getReader();
    const eventStreamReader =
      platformConfig.name === "bedrock"
        ? /** @type {typeof readAnthropicStreamEvents} */ (
            readBedrockStreamEvents
          )
        : readAnthropicStreamEvents;

    /** @type {AnthropicStreamEvent[]} */
    const events = [];
    /** @type {PartialMessageContent | undefined} */
    let previousPartialContent;
    /** @type {AnthropicChatCompletionUsage | undefined} */
    let usage;
    let hasOutputUsage = false;
    for await (const event of readStream(eventStreamReader(reader))) {
      if (event.type === "error") {
        void reader.cancel().catch(() => {});
        const type = event.error?.type;
        const suffix = type ? ` (${type})` : "";
        if (
          type === "overloaded_error" ||
          type === "rate_limit_error" ||
          type === "api_error"
        ) {
          const message = `Anthropic stream reported a retryable error${suffix}.`;
          return retry(new Error(message), {
            diagnostic: message,
            explainPartialOutput: true,
          });
        }
        throw new Error(`Anthropic stream reported an error${suffix}.`);
      }
      events.push(event);
      if (event.type === "message_start") usage = event.message.usage;
      if (event.type === "message_delta" && event.usage && usage) {
        // The latest counts include the tokens already reported.
        const latest = Object.fromEntries(
          Object.entries(event.usage).filter(([, value]) => value != null),
        );
        usage = { ...usage, ...latest };
        hasOutputUsage ||= typeof event.usage.output_tokens === "number";
        if (event.delta.stop_reason && hasOutputUsage) reportUsage(usage);
      }
      if (event.type === "message_stop") {
        if (usage && hasOutputUsage) reportUsage(usage);
        void reader.cancel().catch(() => {});
        break;
      }

      const partialContent = convertAnthropicStreamEventToAgentPartialContent(
        event,
        previousPartialContent,
      );

      if (partialContent) {
        previousPartialContent = partialContent;
      }

      if (onPartialMessageContent && partialContent) {
        onPartialMessageContent(partialContent);
      }
    }

    if (events.at(-1)?.type !== "message_stop") {
      throw new Error("Anthropic stream did not complete.");
    }
    const terminalDelta = events.findLast(
      (event) => event.type === "message_delta" && event.delta.stop_reason,
    );
    const stopReason =
      terminalDelta?.type === "message_delta"
        ? (terminalDelta.delta.stop_reason ?? undefined)
        : undefined;
    /** @type {ModelOutput["incomplete"]} */
    let incomplete;
    if (stopReason === "max_tokens") {
      incomplete = "truncated";
    } else if (stopReason === "pause_turn" || stopReason === undefined) {
      incomplete = "unknown";
    } else if (stopReason === "refusal") {
      throw new Error("Anthropic response was refused.");
    } else if (
      !["end_turn", "tool_use", "stop_sequence"].includes(stopReason)
    ) {
      throw new Error("Anthropic response was incomplete.");
    }
    const chatCompletion = convertAnthropicStreamEventsToChatCompletion(events);
    return {
      message: convertAnthropicAssistantMessageToGenericFormat(chatCompletion),
      providerTokenUsage: hasOutputUsage ? usage : undefined,
      incomplete,
    };
  });
}

/**
 * @param {Message[]} genericMessages
 * @returns {AnthropicMessage[]}
 */
function convertGenericMessageToAnthropicFormat(genericMessages) {
  /** @type {AnthropicMessage[]} */
  const anthropicMessages = [];
  for (const genericMessage of genericMessages) {
    switch (genericMessage.role) {
      case "system": {
        anthropicMessages.push({
          role: "system",
          content: genericMessage.content.map((part) => {
            if (part.type === "text") {
              return { type: "text", text: part.text };
            }
            throw new Error(
              `Unsupported content part: ${JSON.stringify(part)}`,
            );
          }),
        });
        break;
      }
      case "user": {
        anthropicMessages.push({
          role: "user",
          content: genericMessage.content.map((part) => {
            if (part.type === "text") {
              return { type: "text", text: part.text };
            }
            if (part.type === "image") {
              return {
                type: "image",
                source: {
                  type: "base64",
                  media_type: part.mimeType,
                  data: part.data,
                },
              };
            }
            if (part.type === "tool_result") {
              return {
                type: "tool_result",
                tool_use_id: part.toolUseId,
                content: part.content.map((contentPart) => {
                  switch (contentPart.type) {
                    case "text":
                      return { type: "text", text: contentPart.text };
                    case "image":
                      return {
                        type: "image",
                        source: {
                          type: "base64",
                          media_type: contentPart.mimeType,
                          data: contentPart.data,
                        },
                      };
                    default:
                      throw new Error(
                        `Unsupported content part: ${JSON.stringify(contentPart)}`,
                      );
                  }
                }),
                is_error: part.isError,
              };
            }
            throw new Error(
              `Unsupported content part: ${JSON.stringify(part)}`,
            );
          }),
        });
        break;
      }
      case "assistant": {
        anthropicMessages.push({
          role: "assistant",
          content: genericMessage.content.map((part) => {
            if (part.type === "thinking") {
              const signature = /** @type {string} */ (
                part.provider?.fields?.signature
              );
              return {
                type: "thinking",
                thinking: part.thinking,
                signature,
              };
            }
            if (part.type === "redacted_thinking") {
              const data = /** @type {string} */ (part.provider?.fields?.data);
              return {
                type: "redacted_thinking",
                data,
              };
            }
            if (part.type === "text") {
              return { type: "text", text: part.text };
            }
            if (part.type === "tool_use") {
              return {
                type: "tool_use",
                id: part.toolUseId,
                name: part.toolName,
                input: part.input,
              };
            }
            throw new Error(`Unknown message part type: ${part}`);
          }),
        });
        break;
      }
    }
  }

  return anthropicMessages;
}

/**
 * @param {ToolDefinition[]} genericToolDefs
 * @returns {AnthropicToolDefinition[]}
 */
function convertGenericToolDefinitionToAnthropicFormat(genericToolDefs) {
  /** @type {AnthropicToolDefinition[]} */
  const anthropicToolDefs = [];
  for (const tool of genericToolDefs) {
    anthropicToolDefs.push({
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
    });
  }
  return anthropicToolDefs;
}

/**
 * @param {AnthropicAssistantMessage} anthropicAssistantMessage
 * @returns {AssistantMessage}
 */
function convertAnthropicAssistantMessageToGenericFormat(
  anthropicAssistantMessage,
) {
  /** @type {AssistantMessage["content"]} */
  const content = [];
  for (const part of anthropicAssistantMessage.content) {
    if (part.type === "thinking") {
      content.push({
        type: "thinking",
        thinking: part.thinking,
        provider: { fields: { signature: part.signature } },
      });
    } else if (part.type === "redacted_thinking") {
      content.push({
        type: "redacted_thinking",
        provider: { fields: { data: part.data } },
      });
    } else if (part.type === "text") {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "tool_use") {
      content.push({
        type: "tool_use",
        toolUseId: part.id,
        toolName: part.name,
        input: part.input,
      });
    }
  }

  return {
    role: "assistant",
    content,
  };
}

/**
 * @param {AnthropicStreamEvent[]} events
 * @returns {AnthropicChatCompletion}
 */
function convertAnthropicStreamEventsToChatCompletion(events) {
  /** @type {Partial<AnthropicChatCompletion>} */
  let chatCompletion = {};
  /** @type {string[]} */
  const toolUseInputJsonBuffer = [];
  for (const event of events) {
    if (event.type === "message_start") {
      chatCompletion = Object.assign(chatCompletion, event.message);
    } else if (event.type === "message_delta") {
      Object.assign(chatCompletion, event.delta);
    } else if (event.type === "content_block_start") {
      chatCompletion.content = chatCompletion.content || [];
      chatCompletion.content.push(
        /** @type {AnthropicAssistantMessageContent} */ (event.content_block),
      );
    } else if (event.type === "content_block_delta") {
      const lastContentPart = chatCompletion.content?.at(-1);
      if (lastContentPart) {
        switch (event.delta.type) {
          case "text_delta": {
            if (lastContentPart.type === "text") {
              lastContentPart.text = lastContentPart.text + event.delta.text;
            }
            break;
          }
          case "thinking_delta": {
            if (lastContentPart.type === "thinking") {
              lastContentPart.thinking =
                lastContentPart.thinking + event.delta.thinking;
            }
            break;
          }
          case "signature_delta": {
            if (lastContentPart.type === "thinking") {
              lastContentPart.signature = event.delta.signature;
            }
            break;
          }
          case "input_json_delta": {
            if (lastContentPart.type === "tool_use") {
              toolUseInputJsonBuffer.push(event.delta.partial_json);
            }
            break;
          }
        }
      } else {
        throw new Error(
          "Anthropic sent a content delta without a content block.",
        );
      }
    } else if (event.type === "content_block_stop") {
      const lastContentPart = chatCompletion.content?.at(-1);
      if (lastContentPart?.type === "tool_use") {
        const rawInput = toolUseInputJsonBuffer.join("");
        try {
          lastContentPart.input = JSON.parse(rawInput || "{}");
        } catch (error) {
          lastContentPart.input = { err: String(error), raw: rawInput };
        }
        toolUseInputJsonBuffer.length = 0;
      }
    }
  }

  return /** @type {AnthropicChatCompletion} */ (chatCompletion);
}

/**
 * @param {AnthropicStreamEvent} event
 * @param {PartialMessageContent | undefined} previousPartialContent
 * @returns {PartialMessageContent | undefined}
 */
function convertAnthropicStreamEventToAgentPartialContent(
  event,
  previousPartialContent,
) {
  switch (event.type) {
    case "content_block_start":
      return {
        type: event.content_block.type,
        position: "start",
      };
    case "content_block_delta":
      switch (event.delta.type) {
        case "text_delta":
          return {
            type: "text",
            content: event.delta.text,
            position: "delta",
          };
        case "thinking_delta":
          return {
            type: "thinking",
            content: event.delta.thinking,
            position: "delta",
          };
        case "input_json_delta":
          return {
            type: "tool_use",
            content: event.delta.partial_json,
            position: "delta",
          };
      }
      break;
    case "content_block_stop":
      return {
        type: previousPartialContent?.type || "unknown",
        position: "stop",
      };
  }
}

// Anthropic allows at most 4 cache breakpoints per request.
const MAX_CACHE_BREAKPOINTS = 4;

/**
 * Additional breakpoints take priority over the automatic ones; when the total
 * exceeds MAX_CACHE_BREAKPOINTS, automatic breakpoints are dropped last-first.
 * Omitting `additionalCacheBreakpointIndices` reproduces the automatic behavior.
 * @param {AnthropicMessage[]} messages
 * @param {number[]} [additionalCacheBreakpointIndices]
 * @returns {AnthropicMessage[]}
 */
function enableContextCaching(messages, additionalCacheBreakpointIndices) {
  // End of each run of consecutive user messages, so that multiple user
  // messages inserted in one turn count as a single breakpoint position and
  // the previous turn's cached boundary keeps a breakpoint (=> cache read hit).
  /** @type {number[]} */
  const userRunEndIndices = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "user" && messages[i + 1]?.role !== "user") {
      userRunEndIndices.push(i);
    }
  }

  // Ordered by priority (most valuable first).
  const autoTargetIndices = [
    // last user run
    userRunEndIndices.at(-1),
    // second last user run
    userRunEndIndices.at(-2),
    // system prompt
    messages[0]?.role === "system" ? 0 : undefined,
  ].filter((index) => index !== undefined);

  const additionalTargetIndices = (
    additionalCacheBreakpointIndices ?? []
  ).filter(
    (index) => Number.isInteger(index) && index >= 0 && index < messages.length,
  );

  /** @type {Set<number>} */
  const cacheTargetIndices = new Set();
  for (const index of [...additionalTargetIndices, ...autoTargetIndices]) {
    if (cacheTargetIndices.size >= MAX_CACHE_BREAKPOINTS) {
      break;
    }
    cacheTargetIndices.add(index);
  }

  const contextCachingEnabledMessages = messages.map((message, index) => {
    if (cacheTargetIndices.has(index)) {
      return {
        ...message,
        content: message.content.map((part, partIndex) =>
          partIndex === message.content.length - 1
            ? { ...part, cache_control: { type: "ephemeral" } }
            : part,
        ),
      };
    }
    return message;
  });

  return /** @type {AnthropicMessage[]} */ (contextCachingEnabledMessages);
}

/**
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 */
async function* readAnthropicStreamEvents(reader) {
  let buffer = new Uint8Array();

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }

    const nextBuffer = new Uint8Array(buffer.length + value.length);
    nextBuffer.set(buffer);
    nextBuffer.set(value, buffer.length);
    buffer = nextBuffer;

    const lineFeed = "\n".charCodeAt(0);
    const eventEndIndices = [];
    for (let i = 0; i < buffer.length - 1; i++) {
      if (buffer[i] === lineFeed && buffer[i + 1] === lineFeed) {
        eventEndIndices.push(i);
      }
    }

    for (let i = 0; i < eventEndIndices.length; i++) {
      const eventStartIndex = i === 0 ? 0 : eventEndIndices[i - 1] + 2;
      const eventEndIndex = eventEndIndices[i];
      const event = buffer.slice(eventStartIndex, eventEndIndex);
      const decodedEvent = new TextDecoder().decode(event);
      const data = decodedEvent.split("\n").at(-1);
      if (data?.startsWith("data: ")) {
        /** @type {AnthropicStreamEvent} */
        const parsedData = JSON.parse(data.slice("data: ".length));
        yield parsedData;
      }
    }

    if (eventEndIndices.length) {
      buffer = buffer.slice(eventEndIndices[eventEndIndices.length - 1] + 2);
    }
  }
}
