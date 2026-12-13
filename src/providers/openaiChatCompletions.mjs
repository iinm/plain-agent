/**
 * @import { ModelInput, Message, MessageContentText, AssistantMessage, ModelOutput, PartialMessageContent, MessageContentThinking, MessageContentToolUse } from "../model"
 * @import { OpenAIAssistantMessage, OpenAIMessage, OpenAIMessageToolCall, OpenAIChatCompletionsModelConfig, OpenAIToolDefinition, OpenAIStreamData, OpenAIChatCompletion, OpenAIMessageContentImage, OpenAIChatCompletionRequest } from "./openaiChatCompletions"
 * @import { ToolDefinition } from "../tool"
 */

import { loadAwsCredentials, signAwsRequest } from "./platform/awsSigV4.mjs";
import { getAzureAccessToken } from "./platform/azure.mjs";
import {
  readBedrockStreamEvents,
  resolveBedrockSigningTarget,
} from "./platform/bedrock.mjs";
import { getGoogleCloudAccessToken } from "./platform/googleCloud.mjs";
import { retryModelCall } from "./retryModelCall.mjs";

/**
 * @param {import("../model.definition").PlatformConfig} platformConfig
 * @param {OpenAIChatCompletionsModelConfig} modelConfig
 * @param {ModelInput} input
 * @returns {Promise<ModelOutput | Error>}
 */
export async function callOpenAIChatCompletionsModel(
  platformConfig,
  modelConfig,
  input,
) {
  return await retryModelCall("OpenAI", input, async (attempt) => {
    const {
      send,
      readStream,
      rejectResponse,
      onPartialMessageContent,
      retry,
      reportUsage,
    } = attempt;
    const messages = convertGenericMessageToOpenAIFormat(input.messages);
    const tools = convertGenericeToolDefinitionToOpenAIFormat(
      input.tools || [],
    );

    const url = (() => {
      switch (platformConfig.name) {
        case "openai":
        case "openai-compatible":
          return `${platformConfig.baseURL}/v1/chat/completions`;
        case "bedrock":
          return `${platformConfig.baseURL}/model/${modelConfig.model}/invoke-with-response-stream`;
        case "bedrock-mantle":
          return `${platformConfig.baseURL}/v1/chat/completions`;
        case "vertex-ai":
          return `${platformConfig.baseURL}/endpoints/openapi/chat/completions`;
        case "azure":
          return `${platformConfig.baseURL}/models/chat/completions?api-version=2024-05-01-preview`;
        default:
          throw new Error(`Unsupported platform: ${platformConfig.name}`);
      }
    })();

    /** @type {Record<string,string>} */
    const headers = await (async () => {
      switch (platformConfig.name) {
        case "openai":
        case "openai-compatible":
          return {
            ...platformConfig.customHeaders,
            Authorization: `Bearer ${platformConfig.apiKey}`,
          };
        case "bedrock":
        case "bedrock-mantle":
          // Authorization is added by AWS SigV4 signing.
          return platformConfig.customHeaders ?? {};
        case "vertex-ai":
          return {
            ...platformConfig.customHeaders,
            Authorization: `Bearer ${await getGoogleCloudAccessToken()}`,
          };
        case "azure":
          return {
            ...platformConfig.customHeaders,
            Authorization: `Bearer ${await getAzureAccessToken(
              platformConfig.azureConfigDir
                ? { azureConfigDir: platformConfig.azureConfigDir }
                : undefined,
            )}`,
          };
      }
    })();

    const { model: _, ...modelConfigWithoutName } = modelConfig;
    const platformRequest = (() => {
      switch (platformConfig.name) {
        case "openai":
        case "openai-compatible":
          return {
            ...modelConfig,
            stream: true,
          };
        case "bedrock":
          return {
            ...modelConfigWithoutName,
          };
        case "bedrock-mantle":
          return {
            ...modelConfig,
            stream: true,
          };
        case "vertex-ai":
          return {
            ...modelConfig,
            stream: true,
          };
        case "azure":
          return {
            ...modelConfig,
            stream: true,
          };
      }
    })();

    /** @type {OpenAIChatCompletionRequest} */
    const request = {
      ...platformRequest,
      messages,
      tools: tools.length ? tools : undefined,
      stream_options: {
        include_usage: true,
      },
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

    // bedrock / bedrock-mantle + sso profile
    const runFetchForBedrock = async () => {
      const { region, service } = resolveBedrockSigningTarget(url);
      const urlParsed = new URL(url);
      const { hostname, pathname } = urlParsed;

      const credentials = await loadAwsCredentials(
        platformConfig.name === "bedrock" ||
          platformConfig.name === "bedrock-mantle"
          ? platformConfig.awsProfile
          : "",
      );

      const signed = signAwsRequest(
        {
          method: "POST",
          hostname,
          path: pathname,
          headers: {
            ...headers,
            host: hostname,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(request),
        },
        { region, service, credentials },
      );

      return send(url, {
        method: signed.method,
        headers: signed.headers,
        body: signed.body,
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });
    };

    const runFetch =
      platformConfig.name === "bedrock" ||
      platformConfig.name === "bedrock-mantle"
        ? runFetchForBedrock
        : runFetchDefault;

    const response = await runFetch();
    if (response.status !== 200) {
      return rejectResponse(
        response,
        "Failed to call OpenAI compatible model",
        {
          retryable: response.status === 429 || response.status >= 500,
        },
      );
    }

    if (!response.body) {
      throw new Error("Response body is empty");
    }

    const reader = response.body.getReader();
    const streamState = { completed: false };
    const eventStreamReader =
      platformConfig.name === "bedrock"
        ? /** @type {typeof readOpenAIStreamData} */ (readBedrockStreamEvents)
        : (
            /** @type {ReadableStreamDefaultReader<Uint8Array>} */
            reader,
          ) => {
            return readOpenAIStreamData(reader, () => {
              streamState.completed = true;
            });
          };

    /** @type {OpenAIStreamData[]} */
    const dataList = [];
    /** @type {PartialMessageContent | undefined} */
    let previousPartialContent;
    /** @type {OpenAIChatCompletion["usage"] | undefined} */
    let usage;
    let finished = false;
    for await (const data of readStream(eventStreamReader(reader))) {
      dataList.push(data);
      finished ||= Boolean(data.choices?.[0]?.finish_reason);
      if (
        !usage &&
        finished &&
        data.usage &&
        (data.choices?.length === 0 || data.choices?.[0]?.finish_reason)
      ) {
        usage = data.usage;
        reportUsage(usage);
      }
      const partialContents = convertOpenAIStreamDataToAgentPartialContent(
        data,
        previousPartialContent,
      );
      if (partialContents.length) {
        previousPartialContent = partialContents.at(-1);
      }
      if (onPartialMessageContent) {
        for (const partialContent of partialContents) {
          onPartialMessageContent(partialContent);
        }
      }
    }

    if (!finished && !streamState.completed) {
      return retry(new Error("OpenAI compatible stream did not complete."), {
        explainPartialOutput: true,
      });
    }
    const chatCompletion = convertOpenAIStreamDataToChatCompletion(dataList);
    if (chatCompletion instanceof Error) {
      return retry(
        new Error(
          `Failed to process OpenAI compatible stream: ${chatCompletion.message}`,
          { cause: chatCompletion },
        ),
      );
    }

    const { message, finish_reason } = chatCompletion.choices[0];
    /** @type {ModelOutput["incomplete"]} */
    let incomplete;
    if (finish_reason === "length") {
      incomplete = "truncated";
    } else if (finish_reason === "content_filter") {
      throw new Error("OpenAI compatible response was filtered.");
    } else if (finish_reason === undefined) {
      // The stream ended with `[DONE]` but never sent a finish reason.
      incomplete = "unknown";
    } else if (
      !["stop", "tool_calls", "function_call"].includes(finish_reason)
    ) {
      throw new Error("OpenAI compatible response was incomplete.");
    }
    return {
      message: convertOpenAIAssistantMessageToGenericFormat(message),
      providerTokenUsage: usage,
      incomplete,
    };
  });
}

/**
 * @param {Message[]} genericMessages
 * @returns {OpenAIMessage[]}
 */
function convertGenericMessageToOpenAIFormat(genericMessages) {
  /** @type {OpenAIMessage[]} */
  const openAIMessages = [];
  for (const genericMessage of genericMessages) {
    switch (genericMessage.role) {
      case "system": {
        openAIMessages.push({
          role: "system",
          content: genericMessage.content.map((part) => ({
            type: "text",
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
          openAIMessages.push({
            role: "tool",
            tool_call_id: result.toolUseId,
            content: toolResultContentString,
          });
        }

        /** @type {OpenAIMessageContentImage[]} */
        const imageParts = [];
        for (const result of toolResults) {
          for (const part of result.content) {
            if (part.type === "image") {
              imageParts.push({
                type: "image_url",
                image_url: {
                  url: `data:${part.mimeType};base64,${part.data}`,
                },
              });
            }
          }
        }

        if (imageParts.length) {
          openAIMessages.push({
            role: "user",
            content: imageParts,
          });
        }

        // User Input Parts
        if (userContentParts.length) {
          openAIMessages.push({
            role: "user",
            content: userContentParts.map((part) => {
              if (part.type === "text") {
                return { type: "text", text: part.text };
              }
              if (part.type === "image") {
                return {
                  type: "image_url",
                  image_url: {
                    url: `data:${part.mimeType};base64,${part.data}`,
                  },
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
        /** @type {MessageContentThinking[]} */
        const thinkingParts = genericMessage.content.filter(
          (part) => part.type === "thinking",
        );
        if (thinkingParts.length > 1) {
          console.error(
            `OpenAI Unsupported message format: ${JSON.stringify(genericMessage)}`,
          );
        }
        const thinking = thinkingParts.map((part) => part.thinking).join("\n");

        /** @type {MessageContentText[]} */
        const textParts = genericMessage.content.filter(
          (part) => part.type === "text",
        );
        if (textParts.length > 1) {
          console.error(
            `OpenAI Unsupported message format: ${JSON.stringify(genericMessage)}`,
          );
        }
        const text = textParts.map((part) => part.text).join("\n");

        /** @type {MessageContentToolUse[]} */
        const toolUseParts = genericMessage.content.filter(
          (part) => part.type === "tool_use",
        );

        /** @type {OpenAIMessageToolCall[]} */
        const toolCalls = toolUseParts.map((part) => ({
          id: part.toolUseId,
          type: "function",
          function: {
            name: part.toolName,
            arguments: JSON.stringify(part.input),
          },
        }));

        openAIMessages.push({
          role: "assistant",
          reasoning_content: thinking ? thinking : undefined,
          content: text ? text : undefined,
          tool_calls: toolCalls.length ? toolCalls : undefined,
        });
      }
    }
  }

  return openAIMessages;
}

/**
 * @param {ToolDefinition[]} genericToolDefs
 * @returns {OpenAIToolDefinition[]}
 */
function convertGenericeToolDefinitionToOpenAIFormat(genericToolDefs) {
  /** @type {OpenAIToolDefinition[]} */
  const openAIToolDefs = [];
  for (const toolDef of genericToolDefs) {
    openAIToolDefs.push({
      type: "function",
      function: {
        name: toolDef.name,
        description: toolDef.description,
        parameters: toolDef.inputSchema,
      },
    });
  }

  return openAIToolDefs;
}

/**
 * @param {OpenAIAssistantMessage} openAIAsistantMessage
 * @returns {AssistantMessage}
 */
function convertOpenAIAssistantMessageToGenericFormat(openAIAsistantMessage) {
  /** @type {AssistantMessage["content"]} */
  const content = [];
  if (openAIAsistantMessage.reasoning_content) {
    content.push({
      type: "thinking",
      thinking: openAIAsistantMessage.reasoning_content,
    });
  }

  if (openAIAsistantMessage.content) {
    content.push({ type: "text", text: openAIAsistantMessage.content });
  }

  if (openAIAsistantMessage.tool_calls) {
    for (const toolCall of openAIAsistantMessage.tool_calls) {
      if (toolCall.type === "function") {
        /** @type {Record<string, unknown>} */
        let args;
        try {
          args = JSON.parse(toolCall.function.arguments);
        } catch (err) {
          args = { err: String(err) };
        }

        content.push({
          type: "tool_use",
          toolUseId: toolCall.id,
          toolName: toolCall.function.name,
          input: args,
        });
      } else {
        throw new Error(
          `Unsupported tool call type: ${JSON.stringify(toolCall)}`,
        );
      }
    }
  }

  return {
    role: "assistant",
    content,
  };
}

/**
 * @param {OpenAIStreamData[]} dataList
 * @returns {OpenAIChatCompletion | Error}
 */
function convertOpenAIStreamDataToChatCompletion(dataList) {
  const firstData = dataList.at(0);
  if (!firstData) {
    return new Error("No data found in the stream");
  }

  const fistChoice = firstData.choices.at(0);
  if (!fistChoice) {
    return new Error("No choice found in the first data");
  }

  const message = /** @type {OpenAIAssistantMessage} */ (fistChoice.delta);

  /** @type {Partial<OpenAIChatCompletion>} */
  const chatCompletion = {
    ...firstData,
    choices: [
      {
        index: fistChoice.index,
        message,
        finish_reason: /** @type {string} */ (fistChoice.finish_reason),
      },
    ],
  };

  for (let i = 1; i < dataList.length; i++) {
    const data = dataList[i];
    const firstChoice = data?.choices.at(0);
    if (firstChoice) {
      const delta = firstChoice.delta;

      if (delta.reasoning_content) {
        message.reasoning_content =
          (message.reasoning_content ?? "") + delta.reasoning_content;
      }

      if (delta.content) {
        message.content = (message.content ?? "") + delta.content;
      }

      if (delta.tool_calls) {
        for (const toolCallDelta of delta.tool_calls) {
          const toolCall = message.tool_calls?.at(toolCallDelta.index);
          if (!toolCall) {
            if (!message.tool_calls) {
              message.tool_calls = [];
            }
            /** @type {OpenAIMessageToolCall[]} */ (message.tool_calls).push(
              /** @type {OpenAIMessageToolCall} */
              (toolCallDelta),
            );
          }
          if (toolCall && toolCallDelta.function) {
            toolCall.function.arguments =
              (toolCall.function.arguments ?? "") +
              toolCallDelta.function.arguments;
          }
        }
      }

      if (firstChoice.finish_reason && chatCompletion.choices) {
        chatCompletion.choices[0].finish_reason = firstChoice.finish_reason;
      }
    }
  }

  return /** @type {OpenAIChatCompletion} */ (chatCompletion);
}

/**
 * @param {OpenAIStreamData} data
 * @param {PartialMessageContent | undefined} previousPartialContent
 * @returns {PartialMessageContent[]}
 */
function convertOpenAIStreamDataToAgentPartialContent(
  data,
  previousPartialContent,
) {
  /** @type {PartialMessageContent[]} */
  const partialContents = [];
  const firstChoice = data.choices.at(0);

  if (firstChoice?.delta.reasoning_content) {
    partialContents.push({
      type: "thinking",
      content: firstChoice?.delta.reasoning_content,
      position: previousPartialContent?.type === "thinking" ? "delta" : "start",
    });
  }

  if (firstChoice?.delta.content) {
    const lastContent = partialContents.at(-1);
    if (lastContent && lastContent.type !== "text") {
      partialContents.push({
        type: lastContent.type,
        position: "stop",
      });
    }
    partialContents.push({
      type: "text",
      content: firstChoice.delta.content,
      position: previousPartialContent?.type === "text" ? "delta" : "start",
    });
  }

  if (firstChoice?.delta.tool_calls) {
    const lastContent = partialContents.at(-1);
    if (lastContent && lastContent.type !== "tool_use") {
      partialContents.push({
        type: lastContent.type,
        position: "stop",
      });
    }
    partialContents.push({
      type: "tool_use",
      content: [
        firstChoice.delta.tool_calls.at(0)?.function?.name,
        firstChoice.delta.tool_calls.at(0)?.function?.arguments,
      ]
        .filter((s) => s)
        .join(" "),
      position: previousPartialContent?.type === "tool_use" ? "delta" : "start",
    });
  }

  if (firstChoice?.finish_reason) {
    partialContents.push({
      type: previousPartialContent?.type || "unknown",
      position: "stop",
    });
  }

  if (
    partialContents.length &&
    previousPartialContent &&
    partialContents[0].position !== "stop" &&
    partialContents[0].type !== previousPartialContent.type
  ) {
    partialContents.unshift({
      type: previousPartialContent.type,
      position: "stop",
    });
  }

  return partialContents;
}

/**
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @param {() => void} [onDone]
 */
async function* readOpenAIStreamData(reader, onDone) {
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
      if (decodedData === "data: [DONE]") {
        onDone?.();
        void reader.cancel().catch(() => {});
        return;
      }
      if (decodedData.startsWith("data: ")) {
        /** @type {OpenAIStreamData} */
        const parsedData = JSON.parse(decodedData.slice("data: ".length));
        yield parsedData;
      }
    }

    if (dataEndIndices.length) {
      buffer = buffer.slice(dataEndIndices[dataEndIndices.length - 1] + 2);
    }
  }
}
