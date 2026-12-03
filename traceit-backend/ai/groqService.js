/**
 * groqService.js
 * --------------
 * The ONLY place in the codebase that talks to the Groq API.
 *
 * WHY THIS FILE IS ISOLATED
 * -------------------------
 * 1. SECURITY: the Groq API key lives here and only here. It is read from a
 *    server-side secret (environment variable / Firebase secret) and NEVER
 *    leaves the backend. The browser cannot reach this file.
 * 2. FUTURE-PROOFING: if we later switch AI providers (e.g. OpenAI or a
 *    university-hosted model), we only change this one file. The rest of the
 *    app keeps calling `generateReply()` / `analyzeImage()` and never notices.
 *
 * THE KEY
 * -------
 *   Local development : read from functions/.env   (git-ignored)
 *   Production        : firebase functions:secrets:set GROQ_API_KEY
 *                       (stored encrypted by Firebase, never in code or git)
 */

const Groq = require('groq-sdk');

// Read the key from the environment. Firebase Functions exposes secrets set
// with `firebase functions:secrets:set` as process.env.GROQ_API_KEY.
// For local emulation we also load functions/.env via dotenv (see index.js).
const apiKey = process.env.GROQ_API_KEY || '';

let client = null;

/**
 * Lazy-create the Groq client. We create it only once and reuse it,
 * which is faster and avoids creating connections on every request.
 */
function getClient() {
  if (!apiKey) {
    throw new Error('GROQ_API_KEY is not configured on the server.');
  }
  if (!client) {
    client = new Groq({ apiKey });
  }
  return client;
}

/**
 * Model names come from environment variables with sane defaults.
 * Keeping them in config (not hard-coded throughout the app) makes it
 * trivial to upgrade models later without touching business logic.
 *
 * Default: qwen/qwen3.8-27b - Groq's current multimodal model. It handles
 * chat, image understanding AND tool use, so one model powers the whole
 * assistant. (llama-3.3-70b-versatile, the llama-3.2-vision models and
 * qwen3.6-27b were decommissioned by Groq - see
 * console.groq.com/docs/deprecations. An unknown model name fails with a
 * 404 "model_not_found", which is why this default must track the live list.)
 */
function chatModel() {
  return process.env.GROQ_CHAT_MODEL || 'qwen/qwen3.8-27b';
}

function visionModel() {
  return process.env.GROQ_VISION_MODEL || 'qwen/qwen3.8-27b';
}

/**
 * Send a chat conversation to Groq and get the assistant's reply.
 *
 * @param {Array<{role: string, content: string}>} messages
 *        OpenAI-style message list: system prompt + history + new user message.
 * @param {object} options - optional { temperature, maxTokens }
 * @returns {Promise<object>} the assistant's message object. It contains
 *          `.content` (the reply text) and, when the model decided to use a
 *          tool, `.tool_calls` - an array describing what it wants to do.
 *          Returning the whole object lets the chat handler react to tools.
 */
async function generateReply(messages, options = {}) {
  const request = {
    model: chatModel(),
    messages,
    temperature: options.temperature ?? 0.7,
    max_tokens: options.maxTokens ?? 900,
  };
  // Tools let the model DO things (create reports, check matches).
  // Only included when the caller asks for them.
  if (options.tools) request.tools = options.tools;
  const response = await getClient().chat.completions.create(request);
  const message = response.choices[0]?.message || { content: '' };
  // Some models (e.g. Qwen 3.6) emit a <think>…</think> reasoning block
  // before the real answer. Users only need the real answer, so we strip it.
  if (typeof message.content === 'string') {
    message.content = message.content
      .replace(/<think>[\s\S]*?<\/think>/gi, '')
      .trim();
  }
  return message;
}

/**
 * Ask the vision model to describe an image.
 *
 * The image arrives as a base64 data URL. The browser uploads photos to
 * Firebase Storage (private), the Cloud Function downloads them with the
 * admin SDK, and converts to base64 here - the image never goes through
 * the browser to Groq directly.
 *
 * @param {string} imageBase64 - base64 image data (no data: prefix)
 * @param {string} mimeType - e.g. 'image/jpeg' or 'image/png'
 * @param {string} instruction - what we want to know about the image
 * @returns {Promise<string>} the vision model's textual answer
 */
async function analyzeImage(imageBase64, mimeType, instruction) {
  const dataUrl = `data:${mimeType};base64,${imageBase64}`;
  const response = await getClient().chat.completions.create({
    model: visionModel(),
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: instruction },
          { type: 'image_url', image_url: { url: dataUrl } },
        ],
      },
    ],
    max_tokens: 900,
  });
  const content = response.choices[0]?.message?.content || '';
  // Strip the model's internal <think> reasoning block, keep the answer.
  return String(content).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

module.exports = {
  generateReply,
  analyzeImage,
  chatModel,
  visionModel,
  hasApiKey: () => Boolean(apiKey),
};
