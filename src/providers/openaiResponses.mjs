/**
 * @import { ModelInput, Message, AssistantMessage, ModelOutput, PartialMessageContent } from "../model"
 * @import { OpenAIFunctionToolCall, OpenAIInputImage, OpenAIInputItem, OpenAIModelConfig, OpenAIOutputItem, OpenAIOutputMessage, OpenAIReasoning, OpenAIRequest, OpenAIStreamEvent, OpenAIToolFunction } from "./openaiResponses"
 * @import { OpenAICodexOptions } from "./platform/openaiCodex.mjs"
 * @import { ToolDefinition } from "../tool"
 */

import { styleText } from "node:util";
import { noThrow } from "../utils/noThrow.mjs";
import {
  canRetry,
  describeError,
  retryIntervalMs,
  retryNetwork,
  streamInterruptedError,
  streamRetryAction,
} from "../utils/retryOnError.mjs";
import { loadAwsCredentials, signAwsRequest } from "./platform/awsSigV4.mjs";
import { getAzureAccessToken } from "./platform/azure.mjs";
import { resolveBedrockSigningTarget } from "./platform/bedrock.mjs";
import { prepareOpenAICodexRequest } from "./platform/openaiCodex.mjs";

/**
 * @typedef {Object} OpenAIResponsesCallOptions
 * @property {typeof fetch} [fetchImpl]
 * @property {OpenAICodexOptions} [openAICodex]
 * @property {(milliseconds: number) => Promise<void>} [sleep]
 */

/**
 * @typedef {Object} OpenAIResponsesRetryState
 * @property {number} retryCount
 * @property {boolean} codexAuthRetried
 */

/**
 * @param {import("../model.definition").PlatformConfig} platformConfig
 * @param {OpenAIModelConfig} modelConfig
 * @param {ModelInput} input
 * @param {OpenAIResponsesCallOptions} [options]
 * @returns {Promise<ModelOutput | Error>}
 */
export async function callOpenAIResponsesModel(
  platformConfig,
  modelConfig,
  input,
  options = {},
) {
  return await callOpenAIResponsesModelWithRetry(
    platformConfig,
    modelConfig,
    input,
    options,
    { retryCount: 0, codexAuthRetried: false },
  );
}

/**
 * @param {import("../model.definition").PlatformConfig} platformConfig
 * @param {OpenAIModelConfig} modelConfig
 * @param {ModelInput} input
 * @param {OpenAIResponsesCallOptions} options
 * @param {OpenAIResponsesRetryState} retryState
 * @returns {Promise<ModelOutput | Error>}
 */
async function callOpenAIResponsesModelWithRetry(
  platformConfig,
  modelConfig,
  input,
  options,
  retryState,
) {
  return await noThrow(async () => {
    const fetchImpl = options.fetchImpl ?? fetch;
    const sleep = options.sleep ?? defaultSleep;
    const retryCount = retryState.retryCount;
    let codexAuthRetried = retryState.codexAuthRetried;
    const messages = convertGenericMessageToOpenAIFormat(input.messages);
    const tools = convertGenericeToolDefinitionToOpenAIFormat(
      input.tools || [],
    );

    const { model, ...baseModelConfig } = modelConfig;

    /** @type {OpenAIRequest} */
    const request = {
      ...baseModelConfig,
      model: model,
      input: messages,
      tools: tools.length ? tools : undefined,
      stream: true,
    };

    let codexRequest =
      platformConfig.name === "openai-codex"
        ? await prepareOpenAICodexRequest(request, {
            ...options.openAICodex,
            customHeaders: platformConfig.customHeaders,
          })
        : undefined;

    const runFetchForOpenAICodex = async () => {
      if (!codexRequest) {
        throw new Error("OpenAI Codex request is not prepared");
      }
      return fetchImpl(codexRequest.url, {
        method: "POST",
        headers: codexRequest.headers,
        body: codexRequest.body,
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });
    };

    const runFetchForBedrockMantle = async () => {
      if (platformConfig.name !== "bedrock-mantle") {
        throw new Error(`Unsupported platform: ${platformConfig.name}`);
      }
      const url = `${platformConfig.baseURL}/v1/responses`;
      const body = JSON.stringify(request);
      const { region, service } = resolveBedrockSigningTarget(url);
      const { hostname, pathname } = new URL(url);

      const credentials = await loadAwsCredentials(platformConfig.awsProfile);

      const signed = signAwsRequest(
        {
          method: "POST",
          hostname,
          path: pathname,
          headers: {
            ...platformConfig.customHeaders,
            host: hostname,
            "Content-Type": "application/json",
          },
          body,
        },
        { region, service, credentials },
      );

      return fetchImpl(url, {
        method: signed.method,
        headers: signed.headers,
        body: signed.body,
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });
    };

    const runFetchDefault = async () => {
      const { apiKey, baseURL } = await (async () => {
        switch (platformConfig.name) {
          case "openai":
          case "openai-compatible":
            return {
              apiKey: platformConfig.apiKey,
              baseURL: platformConfig.baseURL,
            };
          case "azure":
            return {
              apiKey: await getAzureAccessToken(
                platformConfig.azureConfigDir
                  ? {
                      azureConfigDir: platformConfig.azureConfigDir,
                    }
                  : undefined,
              ),
              baseURL: platformConfig.baseURL,
            };
          default:
            throw new Error(`Unsupported platform: ${platformConfig.name}`);
        }
      })();

      return fetchImpl(`${baseURL}/v1/responses`, {
        method: "POST",
        headers: {
          ...platformConfig.customHeaders,
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });
    };

    const runFetch = () => {
      if (codexRequest) {
        return runFetchForOpenAICodex();
      }
      if (platformConfig.name === "bedrock-mantle") {
        return runFetchForBedrockMantle();
      }
      return runFetchDefault();
    };

    let response = await retryNetwork(runFetch, {
      label: "OpenAI model",
      sleep,
    });

    if (response.status === 401 && codexRequest && !codexAuthRetried) {
      const previousAuthorization = codexRequest.headers.Authorization;
      const nextRequest = await prepareOpenAICodexRequest(request, {
        ...options.openAICodex,
        customHeaders: platformConfig.customHeaders,
      });
      if (nextRequest.headers.Authorization !== previousAuthorization) {
        codexRequest = nextRequest;
        codexAuthRetried = true;
        response = await retryNetwork(runFetchForOpenAICodex, {
          label: "OpenAI model",
          sleep,
        });
      }
    }

    const retryInterval = retryIntervalMs(retryCount);
    if (
      (response.status === 429 || response.status >= 500) &&
      canRetry(retryCount)
    ) {
      console.error(
        styleText(
          "yellow",
          `OpenAI rate limit exceeded. Retry in ${retryInterval / 1000} seconds...`,
        ),
      );
      await sleep(retryInterval);
      return callOpenAIResponsesModelWithRetry(
        platformConfig,
        modelConfig,
        input,
        options,
        { retryCount: retryCount + 1, codexAuthRetried },
      );
    }

    if (response.status !== 200) {
      const responseBody =
        platformConfig.name === "openai-codex"
          ? undefined
          : await response.text();
      throw new Error(
        `Failed to call OpenAI model: status=${response.status}${responseBody === undefined ? "" : `, body=${responseBody}`}`,
      );
    }

    if (!response.body) {
      throw new Error("Response body is empty");
    }

    const reader = response.body.getReader();

    /** @type {OpenAIStreamEvent[]} */
    const streamEvents = [];
    const streamData =
      platformConfig.name === "openai-codex"
        ? readOpenAICodexStreamData(reader)
        : readOpenAIStreamData(reader);
    let partialContentEmitted = false;
    try {
      for await (const streamEvent of streamData) {
        streamEvents.push(streamEvent);
        const partialContent =
          convertOpenAIStreamDataToAgentPartialContent(streamEvent);
        if (input.onPartialMessageContent && partialContent) {
          input.onPartialMessageContent(partialContent);
          partialContentEmitted = true;
        }
      }
    } catch (error) {
      const action = streamRetryAction(error, {
        retryCount,
        partialContentEmitted,
      });
      if (action === "retry") {
        console.error(
          styleText(
            "yellow",
            `Failed to read OpenAI stream: ${describeError(error)}; Retry in ${retryInterval / 1000} seconds...`,
          ),
        );
        await sleep(retryInterval);
        return callOpenAIResponsesModelWithRetry(
          platformConfig,
          modelConfig,
          input,
          options,
          { retryCount: retryCount + 1, codexAuthRetried },
        );
      }
      if (action === "interrupted") {
        throw streamInterruptedError("OpenAI", error);
      }
      throw error;
    }

    const lastEvent = streamEvents.at(-1);
    if (lastEvent?.type === "response.failed") {
      throw new Error("OpenAI response failed");
    }
    if (lastEvent?.type !== "response.completed") {
      const lastEventSuffix =
        platformConfig.name === "openai-codex"
          ? ""
          : `: lastEvent=${lastEvent?.type ?? "none"}`;
      if (partialContentEmitted) {
        throw new Error(
          `OpenAI stream did not complete after partial content was emitted; not retrying to avoid duplicate output${lastEventSuffix}`,
        );
      }
      if (!canRetry(retryCount)) {
        throw new Error(
          `OpenAI stream did not complete after retries${lastEventSuffix}`,
        );
      }
      console.error(
        styleText(
          "yellow",
          `OpenAI stream did not complete${lastEventSuffix}. Retry in ${retryInterval / 1000} seconds...`,
        ),
      );
      await sleep(retryInterval);
      return callOpenAIResponsesModelWithRetry(
        platformConfig,
        modelConfig,
        input,
        options,
        { retryCount: retryCount + 1, codexAuthRetried },
      );
    }

    try {
      return {
        message: convertOpenAIAssistantMessageToGenericFormat(
          lastEvent.response.output,
        ),
        providerTokenUsage: lastEvent.response.usage,
      };
    } catch (error) {
      if (
        platformConfig.name === "openai-codex" &&
        error instanceof SyntaxError
      ) {
        throw new Error("Invalid OpenAI Codex response");
      }
      throw error;
    }
  });
}

/**
 * @param {number} milliseconds
 */
async function defaultSleep(milliseconds) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * @param {Message[]} genericMessages
 * @returns {OpenAIInputItem[]}
 */
function convertGenericMessageToOpenAIFormat(genericMessages) {
  /** @type {OpenAIInputItem[]} */
  const openAIInputItems = [];
  for (const genericMessage of genericMessages) {
    switch (genericMessage.role) {
      case "system": {
        openAIInputItems.push({
          role: "system",
          content: genericMessage.content.map((part) => ({
            type: "input_text",
            text: part.text,
          })),
        });
        break;
      }
      case "user": {
        const toolResults = genericMessage.content.filter(
          (part) => part.type === "tool_result",
        );
        const userContentParts = genericMessage.content.filter(
          (part) => part.type === "text" || part.type === "image",
        );

        // Tool Results
        let imageIndex = 0;
        for (const result of toolResults) {
          const toolResultContentString = result.content
            .map((part) => {
              switch (part.type) {
                case "text":
                  return part.text;
                case "image":
                  imageIndex += 1;
                  return `(Image [${imageIndex}] omitted. See next message from user.)`;
                default:
                  throw new Error(
                    `Unsupported content part: ${JSON.stringify(part)}`,
                  );
              }
            })
            .join("\n\n");
          openAIInputItems.push({
            type: "function_call_output",
            call_id: result.toolUseId,
            output: toolResultContentString,
          });
        }

        /** @type {OpenAIInputImage[]} */
        const imageInputs = [];
        for (const result of toolResults) {
          for (const part of result.content) {
            if (part.type === "image") {
              imageInputs.push({
                type: "input_image",
                image_url: `data:${part.mimeType};base64,${part.data}`,
                detail: "auto",
              });
            }
          }
        }

        if (imageInputs.length) {
          openAIInputItems.push({
            role: "user",
            content: imageInputs,
          });
        }

        // User Input Parts
        if (userContentParts.length) {
          openAIInputItems.push({
            role: "user",
            content: userContentParts.map((part) => {
              if (part.type === "text") {
                return { type: "input_text", text: part.text };
              }
              if (part.type === "image") {
                return {
                  type: "input_image",
                  image_url: `data:${part.mimeType};base64,${part.data}`,
                };
              }
              throw new Error(
                `Unsupported content part: ${JSON.stringify(part)}`,
              );
            }),
          });
        }

        break;
      }
      case "assistant": {
        // if (!genericMessage.provider?.source) {
        //   throw new Error(
        //     "Original message is required for assistant role but not provided.",
        //   );
        // }
        // const source = /** @type {OpenAIOutputItem[]} */ (
        //   genericMessage.provider.source
        // );
        // openAIInputItems.push(...source);

        for (const part of genericMessage.content) {
          if (part.type === "thinking") {
            openAIInputItems.push(
              /** @type {OpenAIReasoning} */ ({
                type: "reasoning",
                ...part.provider?.fields,
              }),
            );
          }
          if (part.type === "tool_use") {
            openAIInputItems.push(
              /** @type {OpenAIFunctionToolCall} */ ({
                type: "function_call",
                name: part.toolName,
                arguments: JSON.stringify(part.input),
                call_id: part.toolUseId,
                ...part.provider?.fields,
              }),
            );
          }
          if (part.type === "text") {
            const itemId = /** @type {string | undefined} */ (
              part.provider?.fields?.id
            );
            const item = /** @type {OpenAIOutputMessage | undefined} */ (
              openAIInputItems.find(
                (item) =>
                  "id" in item && item.id === itemId && item.type === "message",
              )
            );

            if (item) {
              item.content.push({
                type: "output_text",
                text: part.text,
              });
            } else {
              openAIInputItems.push(
                /** @type {OpenAIOutputMessage} */ ({
                  type: "message",
                  role: "assistant",
                  content: [
                    {
                      type: "output_text",
                      text: part.text,
                    },
                  ],
                  ...part.provider?.fields,
                }),
              );
            }
          }
        }
      }
    }
  }

  return openAIInputItems;
}

/**
 * @param {ToolDefinition[]} genericToolDefs
 * @returns {OpenAIToolFunction[]}
 */
function convertGenericeToolDefinitionToOpenAIFormat(genericToolDefs) {
  /** @type {OpenAIToolFunction[]} */
  const openAIToolDefs = [];
  for (const toolDef of genericToolDefs) {
    openAIToolDefs.push({
      type: "function",
      name: toolDef.name,
      description: toolDef.description,
      parameters: toolDef.inputSchema,
    });
  }

  return openAIToolDefs;
}

/**
 * @param {OpenAIOutputItem[]} openAIOutputItems
 * @returns {AssistantMessage}
 */
function convertOpenAIAssistantMessageToGenericFormat(openAIOutputItems) {
  /** @type {AssistantMessage["content"]} */
  const content = [];
  for (const item of openAIOutputItems) {
    if (item.type === "reasoning") {
      content.push({
        type: "thinking",
        thinking: item.summary.at(0)?.text ?? "",
        provider: {
          fields: {
            id: item.id,
            encrypted_content: item.encrypted_content,
            summary: item.summary,
          },
        },
      });
    }

    if (item.type === "message") {
      for (const part of item.content) {
        if (part.type === "output_text") {
          content.push({
            type: "text",
            text: part.text,
            provider: {
              fields: {
                id: item.id,
              },
            },
          });
        }
      }
    }

    if (item.type === "function_call") {
      content.push({
        type: "tool_use",
        toolUseId: item.call_id,
        toolName: item.name,
        input: JSON.parse(item.arguments),
        provider: {
          fields: {
            id: item.id,
          },
        },
      });
    }
  }

  return {
    role: "assistant",
    content,

    // provider: {
    //   source: openAIOutputItems,
    // },
  };
}

/**
 * @param {OpenAIStreamEvent} streamEvent
 * @returns {PartialMessageContent | undefined}
 */
function convertOpenAIStreamDataToAgentPartialContent(streamEvent) {
  // thinking
  if (streamEvent.type === "response.output_item.added") {
    if (streamEvent.item.type === "reasoning") {
      return {
        type: "thinking",
        position: "start",
      };
    }
  }

  if (streamEvent.type === "response.reasoning_summary_part.added") {
    return {
      type: "thinking",
      position: "delta",
      content: streamEvent.part.text,
    };
  }

  if (streamEvent.type === "response.reasoning_summary_text.delta") {
    return {
      type: "thinking",
      position: "delta",
      content: streamEvent.delta,
    };
  }

  if (streamEvent.type === "response.output_item.done") {
    if (streamEvent.item.type === "reasoning") {
      return {
        type: "thinking",
        position: "stop",
      };
    }
  }

  // text
  if (streamEvent.type === "response.content_part.added") {
    if (streamEvent.part.type === "output_text") {
      return {
        type: "text",
        position: "start",
        content: streamEvent.part.text,
      };
    }
    if (streamEvent.part.type === "refusal") {
      return {
        type: "refusal",
        position: "start",
        content: streamEvent.part.refusal,
      };
    }
  }

  if (streamEvent.type === "response.output_text.delta") {
    return {
      type: "text",
      position: "delta",
      content: streamEvent.delta,
    };
  }

  if (streamEvent.type === "response.content_part.done") {
    if (streamEvent.part.type === "output_text") {
      return {
        type: "text",
        position: "stop",
      };
    }
    if (streamEvent.part.type === "refusal") {
      return {
        type: "refusal",
        position: "stop",
      };
    }
  }

  // tool use
  if (streamEvent.type === "response.output_item.added") {
    if (streamEvent.item.type === "function_call") {
      return {
        type: "tool_use",
        position: "start",
        content: streamEvent.item.arguments,
      };
    }
  }

  if (streamEvent.type === "response.function_call_arguments.delta") {
    return {
      type: "tool_use",
      position: "delta",
      content: streamEvent.delta,
    };
  }

  if (streamEvent.type === "response.output_item.done") {
    if (streamEvent.item.type === "function_call") {
      return {
        type: "tool_use",
        position: "stop",
      };
    }
  }
}

/**
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 */
export async function* readOpenAIStreamData(reader) {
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
    const dataEndIndices = [];
    for (let i = 0; i < buffer.length - 1; i++) {
      if (buffer[i] === lineFeed && buffer[i + 1] === lineFeed) {
        dataEndIndices.push(i);
      }
    }

    for (let i = 0; i < dataEndIndices.length; i++) {
      const dataStartIndex = i === 0 ? 0 : dataEndIndices[i - 1] + 2;
      const dataEndIndex = dataEndIndices[i];
      const data = buffer.slice(dataStartIndex, dataEndIndex);
      const decodedData = new TextDecoder().decode(data);
      if (decodedData.startsWith("event: ")) {
        const eventDate = decodedData.split("\n").slice(1).join("\n");
        /** @type {OpenAIStreamEvent} */
        const parsedData = JSON.parse(eventDate.slice("data: ".length));
        yield parsedData;
      } else if (decodedData.startsWith("data: ")) {
        // Some compatible endpoints (e.g. bedrock-mantle) omit the `event:`
        // line and emit only the `data:` line.
        /** @type {OpenAIStreamEvent} */
        const parsedData = JSON.parse(decodedData.slice("data: ".length));
        yield parsedData;
      }
    }

    if (dataEndIndices.length) {
      buffer = buffer.slice(dataEndIndices[dataEndIndices.length - 1] + 2);
    }
  }
}

/**
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 */
async function* readOpenAICodexStreamData(reader) {
  try {
    yield* readOpenAIStreamData(reader);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error("Invalid OpenAI Codex stream response");
    }
    throw error;
  }
}
