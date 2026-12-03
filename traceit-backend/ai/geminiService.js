/**
 * geminiService.js
 * ----------------
 * The ONLY place in the codebase that talks to the Google Gemini API.
 *
 * It speaks the same small interface as groqService.js:
 *   generateReply(messages, options)  -> { content, tool_calls }
 *   analyzeImage(base64, mimeType, instruction) -> string
 * so chatHandler.js can use either provider without changing its logic.
 *
 * THE KEY
 * -------
 *   Local development : GEMINI_API_KEY in functions/.env (git-ignored)
 *   Production        : GEMINI_API_KEY environment variable on Render
 *                       (or `firebase functions:secrets:set GEMINI_API_KEY`)
 *
 * The key is read once from the environment and never leaves this server file.
 * Google sends the key in the `X-goog-api-key` header (newer Google keys, the
 * ones starting with "AQ.", are rejected when passed as ?key=...).
 *
 * MESSAGE FORMAT
 * --------------
 * chatHandler builds OpenAI-style messages (system / user / assistant with
 * tool_calls / tool results). This file translates them into Gemini's
 * `contents` + `functionCall` / `functionResponse` format and translates the
 * answer back, so no other file needs to know which provider is in use.
 *
 * MODEL FALLBACK
 * --------------
 * Google frequently answers 503 "high demand" for a model while another flash
 * model is healthy. We try the configured model first and then the fallbacks
 * below, remembering the model that actually worked for the rest of the
 * process lifetime. A wrong model name (404) or a rate limit (429) also moves
 * on to the next candidate instead of failing the user's message.
 */

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';

// The Gemini multimodal flash models we are willing to use. All of them
// understand text AND images, so one model powers chat, vision and tools.
const DEFAULT_MODELS = [
  'gemini-3-flash-preview',
  'gemini-3.8-flash',
];

const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';

// The model that most recently answered successfully (per server process).
let workingModel = null;

// Gemini does not always give function calls an id, so we number them
// ourselves. Unique ids keep tool results matched to the right call when a
// conversation has several rounds of tool use.
let toolCallSeq = 0;

function modelCandidates() {
  const configured = process.env.GEMINI_CHAT_MODEL || process.env.GEMINI_VISION_MODEL;
  const all = [...new Set([configured, ...DEFAULT_MODELS].filter(Boolean))];
  if (workingModel) return [workingModel, ...all.filter((m) => m !== workingModel)];
  return all;
}

/**
 * Send one generateContent request, walking the model list until one answers.
 * Throws a plain Error (never a Google-specific error object) so the entry
 * points can turn it into a friendly message.
 */
async function callModel(body) {
  let lastError = new Error('The TRACEIT assistant is unavailable right now.');

  for (const model of modelCandidates()) {
    let response;
    try {
      response = await fetch(`${API_BASE}/${model}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(45_000),
      });
    } catch (error) {
      lastError = new Error(`Gemini (${model}) could not be reached: ${error.message}`);
      continue;
    }

    if (response.ok) {
      workingModel = model;
      return response.json();
    }

    const detail = await response.text();
    lastError = new Error(`Gemini (${model}) failed with HTTP ${response.status}: ${detail.slice(0, 400)}`);

    // 404 = model retired/not available to this key, 429 = quota, 503 = demand.
    // All three are worth retrying on the next model. A 400 means our request
    // itself is wrong, so stop immediately and surface the real reason.
    if (![404, 429, 503].includes(response.status)) throw lastError;
  }

  throw lastError;
}

// ---------------------------------------------------------------------------
// OpenAI-style messages  ->  Gemini contents
// ---------------------------------------------------------------------------

function toolNameOf(toolCall) {
  return (toolCall && toolCall.function && toolCall.function.name) || 'tool';
}

function assistantParts(message) {
  const parts = [];
  if (message.content) parts.push({ text: String(message.content) });
  for (const toolCall of message.tool_calls || []) {
    let args = {};
    try {
      args = JSON.parse((toolCall.function && toolCall.function.arguments) || '{}');
    } catch (error) {
      args = {};
    }
    parts.push({ functionCall: { name: toolNameOf(toolCall), args } });
  }
  // Gemini rejects empty part lists.
  if (parts.length === 0) parts.push({ text: '' });
  return parts;
}

/** Gemini wants one entry per role turn, so merge consecutive same-role parts. */
function pushContent(contents, role, parts) {
  const last = contents[contents.length - 1];
  if (last && last.role === role) last.parts.push(...parts);
  else contents.push({ role, parts });
}

function toGeminiContents(messages) {
  const systemParts = [];
  const contents = [];
  const toolNames = new Map();

  for (const message of messages) {
    const role = message.role;

    if (role === 'system') {
      systemParts.push(String(message.content || ''));
      continue;
    }

    if (role === 'assistant') {
      for (const toolCall of message.tool_calls || []) {
        toolNames.set(toolCall.id, toolNameOf(toolCall));
      }
      // Prefer the raw Gemini parts: they carry the thoughtSignature that
      // Gemini 3 requires when a function call is sent back in the history.
      const parts = Array.isArray(message._geminiParts) && message._geminiParts.length
        ? message._geminiParts
        : assistantParts(message);
      pushContent(contents, 'model', parts);
      continue;
    }

    if (role === 'tool') {
      const name = message.name || toolNames.get(message.tool_call_id) || 'tool';
      pushContent(contents, 'user', [{
        functionResponse: { name, response: { result: String(message.content || '') } },
      }]);
      continue;
    }

    pushContent(contents, 'user', [{ text: String(message.content || '') }]);
  }

  return {
    systemInstruction: systemParts.join('\n\n').trim(),
    contents,
  };
}

/** OpenAI tool schema -> Gemini functionDeclaration. */
function toFunctionDeclaration(tool) {
  const fn = (tool && tool.function) || {};
  const declaration = { name: fn.name, description: fn.description || '' };
  if (fn.parameters) declaration.parameters = fn.parameters;
  return declaration;
}

// ---------------------------------------------------------------------------
// Gemini answer  ->  OpenAI-style assistant message
// ---------------------------------------------------------------------------

function parseResponse(json) {
  const candidate = (json.candidates || [])[0];
  const feedback = json.promptFeedback || {};
  if (!candidate) {
    const reason = feedback.blockReason ? ` (${feedback.blockReason})` : '';
    throw new Error(`Gemini returned no answer${reason}.`);
  }

  const parts = (candidate.content && candidate.content.parts) || [];
  const texts = [];
  const toolCalls = [];
  const rawParts = [];

  for (const part of parts) {
    if (part.functionCall) {
      rawParts.push(part);
      toolCallSeq += 1;
      toolCalls.push({
        id: part.functionCall.id || `call_${toolCallSeq}`,
        type: 'function',
        function: {
          name: part.functionCall.name,
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      });
      continue;
    }
    // `thought: true` parts are the model's private reasoning - keep them in
    // the history (they hold the signature) but never show them to the user.
    if (part.thought === true) {
      rawParts.push(part);
      continue;
    }
    if (typeof part.text === 'string') {
      rawParts.push(part);
      texts.push(part.text);
    }
  }

  const message = { content: texts.join('\n').trim(), tool_calls: toolCalls };
  if (toolCalls.length > 0) message._geminiParts = rawParts;
  return message;
}

// ---------------------------------------------------------------------------
// Public interface (same shape as groqService.js)
// ---------------------------------------------------------------------------

/**
 * Send a conversation to Gemini and return the assistant's message.
 * @param {Array} messages - system / user / assistant / tool messages
 * @param {object} options - { temperature, maxTokens, tools }
 * @returns {Promise<{content: string, tool_calls?: Array}>}
 */
async function generateReply(messages, options = {}) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const { systemInstruction, contents } = toGeminiContents(messages);

  const body = {
    contents,
    generationConfig: {
      temperature: options.temperature ?? 0.7,
      maxOutputTokens: options.maxTokens ?? 900,
    },
  };
  if (systemInstruction) {
    body.systemInstruction = { parts: [{ text: systemInstruction }] };
  }
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = [{ functionDeclarations: options.tools.map(toFunctionDeclaration) }];
  }

  const json = await callModel(body);
  return parseResponse(json);
}

/**
 * Ask the model to describe a photo. The image arrives as base64 and is sent
 * inline - it is downloaded from private storage by the backend, never by the
 * browser and never stored by Google beyond the request.
 *
 * @param {string} imageBase64 - base64 image data (no data: prefix)
 * @param {string} mimeType - e.g. 'image/jpeg'
 * @param {string} instruction - what we want to know about the image
 * @returns {Promise<string>}
 */
async function analyzeImage(imageBase64, mimeType, instruction) {
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY is not configured on the server.');
  }

  const json = await callModel({
    contents: [{
      role: 'user',
      parts: [
        { text: instruction },
        { inlineData: { mimeType: mimeType || 'image/jpeg', data: imageBase64 } },
      ],
    }],
    generationConfig: { temperature: 0.4, maxOutputTokens: 900 },
  });

  // Same parsing as chat: it already drops private reasoning parts.
  return parseResponse(json).content;
}

module.exports = {
  generateReply,
  analyzeImage,
  hasApiKey: () => Boolean(apiKey),
};
