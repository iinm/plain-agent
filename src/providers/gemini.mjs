/**
 * @import { ModelInput, Message, AssistantMessage, ModelOutput, PartialMessageContent, ProviderTokenUsage } from "../model";
 * @import { GeminiCachedContents, GeminiContent, GeminiContentPartFunctionCall, GeminiContentPartText, GeminiCreateCachedContentInput as GeminiCreateCachedContentInput, GeminiFunctionContent, GeminiGenerateContentInput, GeminiGeneratedContent, GeminiModelConfig, GeminiModelContent, GeminiSystemContent, GeminiToolConfig, GeminiToolDefinition, GeminiUserContent } from "./gemini";
 * @import { ToolDefinition } from "../tool";
 */

import { styleText } from "node:util";
import { getGoogleCloudAccessToken } from "./platform/googleCloud.mjs";
import { retryModelCall } from "./retryModelCall.mjs";

/**
 * @callback GeminiModelCaller
 * @param {GeminiModelConfig} config
 * @param {ModelInput} input
 * @returns {Promise<ModelOutput | Error>}
 */

/**
 * References:
 * - https://ai.google.dev/gemini-api/docs/caching
 * - https://ai.google.dev/api/caching
 * @param {import("../model.definition").PlatformConfig} platformConfig
 * @param {GeminiModelConfig} modelConfig
 * @returns {GeminiModelCaller}
 */
export function createCacheEnabledGeminiModelCaller(
  platformConfig,
  modelConfig,
) {
  if (platformConfig.name !== "gemini" && platformConfig.name !== "vertex-ai") {
    throw new Error(`Unsupported platform: ${platformConfig.name}`);
  }
  const baseURL =
    platformConfig.baseURL ||
    "https://generativelanguage.googleapis.com/v1beta";

  const props = {
    cacheTTL: 2 * 60, // seconds
    // https://ai.google.dev/gemini-api/docs/caching
    minCacheableTokenCount: 4096,
  };

  /**
   * @typedef {Object} CacheState
   * @property {string} name
   * @property {number} contentsLength - Length of contents without system
   * @property {Date} expireTime
   */

  const state = {
    /** @type {CacheState=} */
    cache: undefined,
  };
  const { model, explicitCaching, ...modelConfigWithoutName } = modelConfig;

  /** @type {GeminiModelCaller} */
  async function modelCaller(config, input) {
    return await retryModelCall("Gemini", input, async (attempt) => {
      const {
        send,
        readStream,
        rejectResponse,
        onPartialMessageContent,
        retry,
        reportUsage,
      } = attempt;
      const contents = convertGenericMessageToGeminiFormat(input.messages);
      const tools = convertGenericToolDefinitionToGeminiFormat(
        input.tools || [],
      );
      /** @type {GeminiToolConfig} */
      const toolConfig = {
        functionCallingConfig: {
          // Workaround to prevent MALFORMED_FUNCTION_CALL issues with gemini 3 flash
          mode: "VALIDATED",
        },
      };
      const systemInstruction = contents.find((c) => c.role === "system");
      const contentsWithoutSystem = contents.filter((c) => c.role !== "system");

      // Clear cache if messages are cleared
      if (contentsWithoutSystem.length <= (state.cache?.contentsLength ?? 0)) {
        state.cache = undefined;
      }

      const url = (() => {
        switch (platformConfig.name) {
          case "gemini":
            return `${baseURL}/models/${config.model}:streamGenerateContent?alt=sse`;
          case "vertex-ai":
            return `${baseURL}/publishers/google/models/${config.model}:streamGenerateContent?alt=sse`;
          default:
            throw new Error(`Unsupported platform: ${platformConfig.name}`);
        }
      })();

      /** @type {Record<string,string>} */
      const headers = await (async () => {
        switch (platformConfig.name) {
          case "gemini":
            return {
              ...platformConfig.customHeaders,
              "x-goog-api-key": platformConfig.apiKey,
            };
          case "vertex-ai":
            return {
              ...platformConfig.customHeaders,
              Authorization: `Bearer ${await getGoogleCloudAccessToken(platformConfig.account)}`,
            };
        }
      })();

      /** @type {Pick<GeminiGenerateContentInput, "generationConfig" | "safetySettings">} */
      const baseRequest = {
        generationConfig: {},
        safetySettings: [
          {
            category: "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            threshold: "BLOCK_NONE",
          },
          { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
          { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
          {
            category: "HARM_CATEGORY_DANGEROUS_CONTENT",
            threshold: "BLOCK_NONE",
          },
        ],
        ...modelConfigWithoutName,
      };

      /** @type {GeminiGenerateContentInput} */
      const request =
        state.cache && Date.now() < state.cache.expireTime.getTime()
          ? {
              ...baseRequest,
              cachedContent: state.cache.name,
              contents: contentsWithoutSystem.slice(state.cache.contentsLength),
            }
          : {
              ...baseRequest,
              system_instruction: systemInstruction,
              contents: contentsWithoutSystem,
              tools: input.tools?.length ? tools : [],
              toolConfig,
            };

      const response = await send(url, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(8 * 60 * 1000),
      });
      if (response.status !== 200) {
        return rejectResponse(response, "Failed to call Gemini model", {
          retryable: response.status === 429 || response.status >= 500,
        });
      }

      if (!response.body) {
        throw new Error("Response body is empty");
      }

      const reader = response.body.getReader();

      /** @type {GeminiGeneratedContent[]} */
      const streamContents = [];
      /** @type {GeminiGeneratedContent["usageMetadata"]} */
      let metadata;
      /** @type {ProviderTokenUsage | undefined} */
      let tokenUsage;
      let blocked = false;
      let finished = false;
      let previousPartialContent;
      for await (const streamContent of readStream(
        readGeminiStreamContents(reader),
      )) {
        streamContents.push(streamContent);
        const blockReason = streamContent.promptFeedback?.blockReason;
        blocked ||= Boolean(
          blockReason && blockReason !== "BLOCK_REASON_UNSPECIFIED",
        );
        const finishReason = streamContent.candidates?.at(0)?.finishReason;
        finished ||=
          blocked ||
          Boolean(finishReason && finishReason !== "FINISH_REASON_UNSPECIFIED");
        if (streamContent.usageMetadata) {
          metadata = { ...metadata, ...streamContent.usageMetadata };
          if (finished && !tokenUsage && hasFinalUsage(metadata, blocked)) {
            tokenUsage = {
              promptTokenCount: metadata.promptTokenCount ?? 0,
              cachedContentTokenCount: metadata.cachedContentTokenCount ?? 0,
              candidatesTokenCount: metadata.candidatesTokenCount ?? 0,
              toolUsePromptTokenCount: metadata.toolUsePromptTokenCount ?? 0,
              thoughtsTokenCount: metadata.thoughtsTokenCount ?? 0,
              totalTokenCount: metadata.totalTokenCount,
            };
            reportUsage(tokenUsage);
          }
        }

        const partialContents =
          convertGeminiStreamContentToAgentPartialContents(
            streamContent,
            previousPartialContent,
          );
        previousPartialContent = partialContents.at(-1);

        if (onPartialMessageContent && partialContents.length) {
          for (const partialContent of partialContents) {
            onPartialMessageContent(partialContent);
          }
        }
      }

      if (onPartialMessageContent && previousPartialContent) {
        onPartialMessageContent({
          type: previousPartialContent.type,
          position: "stop",
        });
      }

      if (blocked) throw new Error("Gemini blocked the prompt.");
      const content = convertGeminiStreamContentsToContent(streamContents);
      const finishReason = content.candidates?.at(0)?.finishReason;
      const message = convertGeminiAssistantMessageToGenericFormat(content);
      if (message instanceof GeminiNoCandidateError) {
        return retry(message, { diagnostic: message.name });
      }
      if (message instanceof GeminiMalformedFunctionCallError) {
        throw message;
      }

      // Create context cache for next request
      if (
        explicitCaching !== false &&
        props.minCacheableTokenCount < (metadata?.promptTokenCount ?? 0)
      ) {
        await updateCache({
          contentsWithoutSystem: [
            ...contentsWithoutSystem,
            /** @type {GeminiModelContent} */ (
              content.candidates?.at(0)?.content
            ),
          ],
          systemInstruction,
          tools,
          toolConfig,
          headers,
        });
      }

      return {
        message,
        providerTokenUsage: tokenUsage,
        incomplete: finishReason === "MAX_TOKENS" ? "truncated" : undefined,
      };
    });
  }

  /**
   * @typedef {Object} UpdateCacheParams
   * @property {(GeminiUserContent|GeminiModelContent|GeminiFunctionContent)[]} contentsWithoutSystem
   * @property {GeminiSystemContent=} systemInstruction
   * @property {GeminiToolDefinition[]=} tools
   * @property {GeminiToolConfig=} toolConfig
   * @property {Record<string,string>} headers
   */

  /**
   * @param {UpdateCacheParams} params
   */
  async function updateCache({
    contentsWithoutSystem,
    systemInstruction,
    tools,
    toolConfig,
    headers,
  }) {
    const modelPrefix =
      platformConfig.name === "vertex-ai"
        ? `${baseURL.match(/projects\/[^/]+\/locations\/[^/]+/)?.[0] || ""}/publishers/google/models`
        : "models";

    const url = `${baseURL}/cachedContents`;

    /** @type {GeminiCreateCachedContentInput} */
    const request = {
      model: `${modelPrefix}/${modelConfig.model}`,
      ttl: `${props.cacheTTL}s`,
      system_instruction: systemInstruction,
      contents: contentsWithoutSystem,
      tools,
      toolConfig,
    };

    await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(8 * 60 * 1000),
    })
      .then(async (response) => {
        if (response.status !== 200) {
          console.error(
            styleText(
              "yellow",
              `Failed to create Gemini context cache: status=${response.status}, body=${await response.text()}`,
            ),
          );
        } else {
          /** @type {GeminiCachedContents} */
          const cachedContents = await response.json();

          // Delete old cache if previous cache is alive
          if (state.cache && Date.now() < state.cache.expireTime.getTime()) {
            fetch(
              `${url}/${state.cache.name.replace(/.*cachedContents\//, "")}`,
              {
                method: "DELETE",
                headers: {
                  ...headers,
                  "Content-Type": "application/json",
                },
                signal: AbortSignal.timeout(120 * 1000),
              },
            )
              .then(async (response) => {
                if (response.status !== 200) {
                  console.error(
                    styleText(
                      "yellow",
                      `Failed to delete Gemini context cache: status=${response.status}, body=${await response.text()}`,
                    ),
                  );
                }
              })
              .catch((error) => {
                console.error(
                  styleText(
                    "yellow",
                    `Failed to delete Gemini context cache: ${error}`,
                  ),
                );
              });
          }

          state.cache = {
            name: cachedContents.name,
            contentsLength: contentsWithoutSystem.length,
            expireTime: new Date(cachedContents.expireTime),
          };
        }
      })
      .catch((error) => {
        console.error(
          styleText(
            "yellow",
            `Failed to create Gemini context cache: ${error}`,
          ),
        );
      });
  }

  return modelCaller;
}

/**
 * @param {Message[]} messages
 * @returns {GeminiContent[]}
 */
function convertGenericMessageToGeminiFormat(messages) {
  /** @type {GeminiContent[]} */
  const geminiContents = [];
  for (const message of messages) {
    switch (message.role) {
      case "system": {
        geminiContents.push({
          role: "system",
          parts: message.content.map((part) => ({
            text: part.text,
          })),
        });
        break;
      }
      case "user": {
        const toolUseResults = message.content.filter(
          (part) => part.type === "tool_result",
        );
        const userContentParts = message.content.filter(
          (part) => part.type === "text" || part.type === "image",
        );

        if (toolUseResults.length) {
          geminiContents.push({
            role: "user",
            parts: toolUseResults.map((toolResult) => ({
              functionResponse: {
                name: toolResult.toolName,
                response: {
                  name: toolResult.toolName,
                  content: toolResult.content.map((part) => {
                    switch (part.type) {
                      case "text":
                        return { text: part.text };
                      case "image":
                        return {
                          inline_data: {
                            mime_type: part.mimeType,
                            data: part.data,
                          },
                        };
                      default:
                        throw new Error(
                          `Unsupported content part: ${JSON.stringify(part)}`,
                        );
                    }
                  }),
                },
              },
            })),
          });
        }

        if (userContentParts.length) {
          geminiContents.push({
            role: "user",
            parts: userContentParts.map((part) => {
              if (part.type === "text") {
                return { text: part.text };
              }
              if (part.type === "image") {
                return {
                  inline_data: {
                    mime_type: part.mimeType,
                    data: part.data,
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
        /** @type {(GeminiContentPartText | GeminiContentPartFunctionCall)[]} */
        const parts = [];
        for (const part of message.content) {
          if (part.type === "thinking") {
            parts.push({
              text: part.thinking,
              thought: true,
              ...(part.provider?.fields || {}),
            });
          } else if (part.type === "text") {
            parts.push({
              text: part.text,
              ...(part.provider?.fields || {}),
            });
          } else if (part.type === "tool_use") {
            parts.push({
              functionCall: {
                name: part.toolName,
                args: part.input,
              },
              ...(part.provider?.fields || {}),
            });
          }
        }
        geminiContents.push({
          role: "model",
          parts,
        });
        break;
      }
    }
  }

  return geminiContents;
}

/**
 * @param {ToolDefinition[]} tools
 * @returns {GeminiToolDefinition[]}
 */
function convertGenericToolDefinitionToGeminiFormat(tools) {
  /** @type {GeminiToolDefinition["functionDeclarations"]} */
  const functionDeclarations = [];
  for (const tool of tools) {
    functionDeclarations.push({
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.inputSchema,
    });
  }

  return [
    {
      functionDeclarations,
    },
  ];
}

/**
 * @param {GeminiGeneratedContent} content
 * @returns {AssistantMessage | GeminiNoCandidateError | GeminiMalformedFunctionCallError}
 */
function convertGeminiAssistantMessageToGenericFormat(content) {
  const candidate = content.candidates?.at(0);
  if (!candidate) {
    return new GeminiNoCandidateError(
      `No candidates found: content=${JSON.stringify(content)}`,
    );
  }

  if (candidate.finishReason === "MALFORMED_FUNCTION_CALL") {
    return new GeminiMalformedFunctionCallError(
      `Malformed function call: content=${JSON.stringify(content)}`,
    );
  }

  if (candidate.finishReason === undefined) {
    throw new Error("Gemini generation did not finish normally.");
  }
  if (
    candidate.finishReason !== "STOP" &&
    candidate.finishReason !== "MAX_TOKENS"
  ) {
    throw new Error(`Gemini generation stopped: ${candidate.finishReason}.`);
  }

  /** @type {AssistantMessage["content"]} */
  const assistantMessageContent = [];
  for (const part of candidate.content?.parts || []) {
    if ("text" in part) {
      if (part.thought) {
        // thought summary
        assistantMessageContent.push({
          type: "thinking",
          thinking: part.text,
        });
      } else {
        assistantMessageContent.push({
          type: "text",
          text: part.text,
          provider: part.thoughtSignature
            ? { fields: { thoughtSignature: part.thoughtSignature } }
            : undefined,
        });
      }
    }
    if ("functionCall" in part) {
      assistantMessageContent.push({
        type: "tool_use",
        toolUseId: part.functionCall.name,
        toolName: part.functionCall.name,
        input: part.functionCall.args,
        provider: part.thoughtSignature
          ? { fields: { thoughtSignature: part.thoughtSignature } }
          : undefined,
      });
    }
  }

  return {
    role: "assistant",
    content: assistantMessageContent,
  };
}
/**
 * @param {GeminiGeneratedContent["usageMetadata"]} metadata
 * @param {boolean} blocked
 * @returns {boolean}
 */
function hasFinalUsage(metadata, blocked) {
  if (typeof metadata?.promptTokenCount !== "number") return false;
  return (
    blocked ||
    typeof metadata.candidatesTokenCount === "number" ||
    typeof metadata.thoughtsTokenCount === "number" ||
    typeof metadata.toolUsePromptTokenCount === "number"
  );
}

/**
 * @param {GeminiGeneratedContent[]} events
 * @returns {GeminiGeneratedContent}
 */
function convertGeminiStreamContentsToContent(events) {
  const firstContent = events.at(0);
  if (!firstContent) {
    throw new Error("No content found");
  }

  /** @type {GeminiGeneratedContent & { candidates: NonNullable<GeminiGeneratedContent["candidates"]> }} */
  const mergedContent = { ...firstContent, candidates: [] };

  for (const event of events) {
    const candidate = event.candidates?.at(0);
    const current = mergedContent.candidates.at(0);
    if (candidate && !current) {
      mergedContent.candidates.push({
        ...candidate,
        content: {
          ...candidate.content,
          parts: [...(candidate.content?.parts ?? [])],
        },
      });
    } else if (candidate && current) {
      current.content.parts?.push(...(candidate.content?.parts ?? []));
      if (candidate.finishReason) current.finishReason = candidate.finishReason;
      if (candidate.finishMessage)
        current.finishMessage = candidate.finishMessage;
    }
  }

  return mergedContent;
}

/**
 * @param {GeminiGeneratedContent} event
 * @param {PartialMessageContent | undefined} previousPartialContent
 * @returns {PartialMessageContent[]}
 */
function convertGeminiStreamContentToAgentPartialContents(
  event,
  previousPartialContent,
) {
  const candidate = event.candidates?.at(0);
  /** @type {PartialMessageContent[]} */
  const partialMessageContents = [];
  if (candidate?.content?.parts?.length) {
    /** @type {string | undefined} */
    let previousPartType = previousPartialContent?.type;
    for (const part of candidate.content.parts) {
      const partType =
        "text" in part ? (part.thought ? "thinking" : "text") : "tool_use";

      if (previousPartType && previousPartType !== partType) {
        partialMessageContents.push({
          type: previousPartType,
          position: "stop",
        });
      }

      if (previousPartType !== partType) {
        previousPartType = partType;
        partialMessageContents.push({
          type: partType,
          position: "start",
        });
      }

      if ("text" in part) {
        if (part.thought) {
          partialMessageContents.push({
            type: "thinking",
            content: part.text,
            position: "delta",
          });
        } else {
          partialMessageContents.push({
            type: "text",
            content: part.text,
            position: "delta",
          });
        }
      }

      if ("functionCall" in part) {
        if (previousPartialContent?.type === "tool_use") {
          partialMessageContents.push({
            type: "tool_use",
            content: "\n",
            position: "delta",
          });
        }
        partialMessageContents.push({
          type: "tool_use",
          content: part.functionCall.name,
          position: "delta",
        });
      }
    }
  }

  return partialMessageContents;
}

class GeminiNoCandidateError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "GeminiNoCandidateError";
  }
}

class GeminiMalformedFunctionCallError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = "GeminiMalformedFunctionCallError";
  }
}

/**
 * @param {ReadableStreamDefaultReader<Uint8Array>} reader
 * @returns {AsyncGenerator<GeminiGeneratedContent>}
 */
async function* readGeminiStreamContents(reader) {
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

    const carriageReturn = "\r".charCodeAt(0);
    const lineFeed = "\n".charCodeAt(0);

    const dataEndIndices = [];
    for (let i = 0; i < buffer.length - 3; i++) {
      if (
        buffer[i] === carriageReturn &&
        buffer[i + 1] === lineFeed &&
        buffer[i + 2] === carriageReturn &&
        buffer[i + 3] === lineFeed
      ) {
        dataEndIndices.push(i);
      }
    }

    for (let i = 0; i < dataEndIndices.length; i++) {
      const dataStartIndex = i === 0 ? 0 : dataEndIndices[i - 1] + 4;
      const dataEndIndex = dataEndIndices[i];
      const data = buffer.slice(dataStartIndex, dataEndIndex);
      const decodedData = new TextDecoder().decode(data);

      if (decodedData.startsWith("data: {")) {
        /** @type {GeminiGeneratedContent} */
        const parsedData = JSON.parse(decodedData.slice("data: ".length));
        yield parsedData;
      }
    }

    if (dataEndIndices.length) {
      buffer = buffer.slice(dataEndIndices[dataEndIndices.length - 1] + 4);
    }
  }
}
