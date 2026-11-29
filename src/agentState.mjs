/**
 * @import { MemoryDisplay } from "./agent"
 * @import { Message } from "./model"
 */

/**
 * @typedef {ReturnType<typeof createStateManager>} StateManager
 */

/**
 * @typedef {Object} StateEventHandlers
 * @property {(message: Message, memoryDisplay?: MemoryDisplay) => void} onMessageAppended
 * @property {(messages: Message[]) => void} [onMessagesReplaced]
 */

/**
 * Creates a state manager for message handling.
 * @param {Message[]} initialMessages
 * @param {StateEventHandlers} handlers
 */
export function createStateManager(initialMessages, handlers) {
  /** @type {Message[]} */
  let messages = [...initialMessages];

  return {
    /** Get all messages (immutable copy) */
    getMessages: () => [...messages],

    /** Get message at specific index (supports -1 for last) */
    getMessageAt: /** @param {number} index */ (index) => messages.at(index),

    /**
     * @param {Message} message
     * @param {MemoryDisplay} [memoryDisplay]
     */
    appendMessage: (message, memoryDisplay) => {
      messages = [...messages, message];
      handlers.onMessageAppended(message, memoryDisplay);
    },

    /** @param {Message[]} newMessages */
    appendMessages: (newMessages) => {
      messages = [...messages, ...newMessages];
      for (const message of newMessages) handlers.onMessageAppended(message);
    },

    /** Replace all messages */
    replaceMessages: /** @param {Message[]} newMessages */ (newMessages) => {
      messages = [...newMessages];
      handlers.onMessagesReplaced?.([...messages]);
    },
  };
}
