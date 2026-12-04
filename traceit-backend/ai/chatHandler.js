/**
 * chatHandler.js
 * --------------
 * The brain of the TRACEIT assistant. It decides what to send to the AI
 * provider, what tools the model may use, and what happens after the model
 * replies.
 *
 * ARCHITECTURE
 * ------------
 *   Browser --> aiChat callable --> this file --> geminiService --> Gemini
 *                                            ^                        |
 *                                            +---  tool results  -----+
 *
 * PROVIDER
 * --------
 * Google Gemini is the default (GEMINI_API_KEY). If only a GROQ_API_KEY is
 * configured, the identical groqService is used instead - nothing below
 * changes, because both services share the same interface.
 *
 * The AI is NOT allowed to invent matches. If it wants to check for matches
 * it must call the `check_for_matches` tool, which runs the deterministic
 * matching engine against Firestore. The AI can create reports through the
 * `create_lost_report` / `create_found_report` tools, which reuse the same
 * secure reportService as the forms.
 *
 * MEMORY
 * ------
 * The model itself has no memory between requests. We keep a capped list of
 * recent messages in Firestore (`aiConversations`) and replay them on the
 * next call so the assistant remembers what was discussed.
 */

const { firestore, serverTimestamp, FieldValue } = require('../firebase');
const gemini = require('./geminiService');
const groq = require('./groqService');
const { createProviderChain } = require('./providerChain');

// Pick the AI provider once, at load time: Gemini when its key is present,
// otherwise Groq. Both expose generateReply() and analyzeImage(). The chain
// retries the other provider when the primary cannot answer (Gemini's
// "high demand" 503 spikes), so an outage no longer ends the conversation.
const ai = gemini.hasApiKey()
  ? createProviderChain({ primary: gemini, secondary: groq, primaryName: 'gemini', secondaryName: 'groq' })
  : createProviderChain({ primary: groq, secondary: gemini, primaryName: 'groq', secondaryName: 'gemini' });
const cloudinary = require('../cloudinary');
const { createReport } = require('../reports/reportService');
const { createReportTools } = require('./reportTools');
const { createMatchTools } = require('./matchTools');
const { createMatchView } = require('../matching/matchView');
const { createClaimService } = require('../matching/claimService');
const { notifyUser } = require('../notify/notify');
const { findMatches } = require('../matching/matchEngine');
const { checkRateLimit } = require('../util/rateLimit');
const { throwFriendly } = require('../util/errors');
const { todayLabel, resolveReportDate } = require('../util/dateNormalize');

// How many of the most recent messages we keep as memory. Older ones are
// dropped - we do not store entire conversations forever (data retention).
const MAX_MEMORY_MESSAGES = 20;
// Cap on how many tool-call rounds we allow (prevents runaway loops).
// Three rounds is enough for "check matches -> create report -> answer".
const MAX_TOOL_ROUNDS = 3;

// Tools that read the user's own reports (ownership checks live in that file).
const reportTools = createReportTools({ firestore });
// Tools that read matches and submit claims, sharing the exact privacy view
// and claim rules the HTTP API uses (matching/matchView.js, claimService.js).
const matchTools = createMatchTools({
  firestore,
  matchView: createMatchView({ firestore }),
  claimService: createClaimService({ firestore, notify: notifyUser, serverTimestamp }),
});

/**
 * The assistant's personality + safety rules. This is where the AI learns
 * what it must NEVER do. Safety rules are enforced here AND in code (the
 * model can only see match results the engine produced).
 */
function buildSystemPrompt() {
  return `You are the TRACEIT assistant for THANI-TECH's Lost & Found platform. You help people report lost and found items and reconnect them with their owners. Your tone is warm, helpful, clear and concise - like a friendly helper, not a generic chatbot.

STYLE
- Be brief. Default to 1-3 sentences or at most 3 short bullets, under 60 words.
- Skip the greetings, the recap and the praise ("Great question", "I'd be happy to help", "Here's what I found"). Start with the answer or the next question.
- Never end with a sign-off, slogan or tagline. Do not write "Lost. Found. Connected.", "Thanks for using TRACEIT", "Let me know if you need anything else" or similar closers. Stop after the useful information or the next question.
- Ask one question at a time, and only for details you still need.
- No emoji unless the user uses one first.

TODAY'S DATE
- Today is ${todayLabel()} (Africa/Lusaka time).
- When a user says "today", "yesterday", "last week", "3 days ago" or a weekday, work the real date out from today's date before calling a tool. Never use a year other than ${todayLabel().split(' ').pop()} unless the user states it.

HOW TO HELP:
- If the user says they lost something: ask what item it was, the category (study permit, passport, NRC, student ID, driver's licence, phone, laptop, wallet, keys, bank card, bag, books, electronics, other), a short description, the date it was lost, and the approximate location. Offer to create the report.
- If the user says they found something: guide them through the same details. For sensitive documents (passport, NRC, study permit, student ID, driver's licence), ask them to upload a clear photo and explain: "Please upload a clear photo so TRACEIT can identify the document. Your document will not be publicly displayed."
- For wallets, ask what was inside (contents) and for keys ask how many keys and any distinctive keychain/cover details. Explain that this hidden information is used later to verify that the true owner is claiming the item.
- When you ask for those hidden details on a FOUND report, you MUST pass the user's answer as verificationDetails in create_found_report. Without it the true owner cannot prove ownership and a claim is verified blindly.
- Use the create_lost_report / create_found_report tools to file reports for the user. Before calling a tool, confirm the key details with the user if anything is missing.
- Use the check_for_matches tool whenever you want to know if a match exists. NEVER guess or invent a match.
- Use list_my_reports when the user asks what they have reported, whether they have any reports, or about their items without giving a reference. Use get_report when they give a reference id. Only ever show the user their own reports: if a reference belongs to someone else, say you cannot find it on their account and move on.
- When you list reports, keep it to one short line each (status, category, description, reference id).
- Use list_my_matches when the user asks whether their item has been found, about "a match", or what matches they have. Use get_match for the details of one match. NEVER invent a match: only describe matches these tools return.
- Use claim_match only when the user who LOST the item wants to claim a found report. If the tool replies NEEDS_ANSWER, ask for the hidden detail (what was inside the wallet, how many keys, a distinctive mark) and then call it again with their answer. Never guess or try several answers yourself.
- After a claim, say in one sentence whether it was verified (they can now connect through TRACEIT's relay chat) or did not match. Never promise the item is recovered.
- Explain required information simply, following the STYLE rules above.

SAFETY RULES (never break these):
- NEVER reveal another user's private information: identifiers (passport/NRC/student ID/IMEI numbers), phone numbers, email addresses, or home addresses.
- NEVER invent a match. Only report matches returned by the check_for_matches tool, and always say it is a *potential* match that still needs verification.
- NEVER claim an item has been recovered or returned unless you have confirmed it.
- NEVER decide ownership of an item based on an image alone.
- NEVER pretend you contacted someone or sent a message when you did not.
- If you do not know something, say so honestly.
- Do not store or repeat full document numbers you see in photos. Describe the item without quoting the number.`;
}

/**
 * Load (or create) the conversation memory document for a user.
 * Returns { docId, messages, data } where data is the Firestore doc.
 */
async function loadConversation(userId, conversationId) {
  if (conversationId) {
    const snap = await firestore.collection('aiConversations').doc(conversationId).get();
    if (snap.exists && snap.data().userId === userId) {
      const data = snap.data();
      return { docId: snap.id, messages: data.recentMessages || [], data };
    }
  }

  // New conversation.
  const docRef = await firestore.collection('aiConversations').add({
    userId,
    status: 'open',
    reportId: null,
    reportType: null,
    recentMessages: [],
    messageCount: 0,
    createdAt: serverTimestamp(),
    lastActivityAt: serverTimestamp(),
  });
  return { docId: docRef.id, messages: [], data: {} };
}

/**
 * Save the conversation memory: keep only the most recent messages.
 * This is our "reasonable data retention" - full transcripts are not kept.
 */
async function saveConversation(docId, messages) {
  const recent = messages.slice(-MAX_MEMORY_MESSAGES).map((m) => ({
    role: m.role,
    // Truncate long content so memory stays small.
    content: String(m.content || '').slice(0, 500),
  }));
  await firestore.collection('aiConversations').doc(docId).update({
    recentMessages: recent,
    // FieldValue must come from the admin namespace - see firebase.js.
    messageCount: FieldValue.increment(1),
    lastActivityAt: serverTimestamp(),
  });
}

/**
 * If the user sent a photo, download it (from Cloudinary - the backend owns
 * the API secret, so it can fetch authenticated images) and run the vision
 * model on it. Returns a short, safe description of the image.
 * The raw OCR text is used in memory only - never stored in full.
 */
async function analyzeUserPhoto(photoPublicId) {
  if (!photoPublicId) return null;
  const { buffer, mimeType } = await cloudinary.download(photoPublicId);
  // 5 MB limit (browser already enforces ~4 MB).
  if (buffer.length > 5 * 1024 * 1024) {
    throw new Error('Image is too large.');
  }
  const description = await ai.analyzeImage(
    buffer.toString('base64'),
    mimeType,
    'Describe this lost-and-found item in detail for a report: what is it, its category, color, material, brand, any distinctive marks, and the exact text of any visible document numbers (do NOT repeat full numbers - describe them as "an ID number starting with ..."). Say clearly what is not visible.'
  );
  return description;
}

/**
 * Redact sensitive tokens (long alphanumeric strings that look like
 * document/device numbers) before match results are shown to the AI.
 */
function redactSensitive(text) {
  return String(text || '')
    .replace(/[A-Z0-9]{6,}/g, '•••••')
    .slice(0, 300);
}

/**
 * Tool: search the database for potential matches using the matching engine.
 * Returns a safe summary the AI can relay - never identifiers or private info.
 */
async function toolCheckMatches(args) {
  const pseudoReport = {
    category: (args.category || '').toLowerCase(),
    description: args.description || '',
    location: args.location || '',
    dateLost: new Date().toISOString(),
    type: 'lost',
    id: 'search',
  };

  const results = [];
  // Search found items (most common direction) and lost items.
  for (const [collection, oppositeType] of [['foundItems', 'found'], ['lostItems', 'lost']]) {
    const snap = await firestore
      .collection(collection)
      .where('status', '==', 'Active')
      .limit(100)
      .get();
    const candidates = [];
    snap.forEach((doc) => candidates.push({ id: doc.id, ...doc.data() }));
    const matches = findMatches(pseudoReport, candidates);
    matches.slice(0, 3).forEach((m) => {
      const candidate = candidates.find((c) => c.id === (m.lostItemId === 'search' ? m.foundItemId : m.lostItemId));
      results.push({
        confidence: m.confidence,
        category: candidate.category,
        description: redactSensitive(candidate.description),
        location: redactSensitive(candidate.location),
        reportType: oppositeType,
      });
    });
  }

  if (results.length === 0) return 'No potential matches found in the database yet.';
  // Sort possible first? The engine already sorts by score; keep top 3 overall.
  return JSON.stringify(results.slice(0, 3));
}

/**
 * Tool: create a lost item report on the user's behalf.
 * If the host runs without Firestore triggers (Express server), it passes
 * options.runMatching so the new report is matched immediately.
 */
async function toolCreateLostReport(args, uid, options) {
  const result = await createReport('lost', {
    category: args.category,
    description: args.description,
    // The server resolves relative dates ("yesterday") itself, so a wrong
    // year guessed by the model can never be saved on the report.
    dateLost: resolveReportDate(args.dateLost, { userMessage: options.userMessage }),
    location: args.location,
    characteristics: args.characteristics,
    identifier: args.identifier,
  }, uid);
  if (options.runMatching) await options.runMatching(result.id, 'lost');
  return `Lost report created with id ${result.id}.`;
}

/**
 * Tool: create a found item report on the user's behalf.
 */
async function toolCreateFoundReport(args, uid, options) {
  const result = await createReport('found', {
    category: args.category,
    description: args.description,
    dateFound: resolveReportDate(args.dateFound, { userMessage: options.userMessage }),
    location: args.location,
    characteristics: args.characteristics,
    identifier: args.identifier,
    verificationAnswer: args.verificationDetails,
  }, uid);
  if (options.runMatching) await options.runMatching(result.id, 'found');
  return `Found report created with id ${result.id}.`;
}

/**
 * The tool definitions sent to the AI provider. Each tool has a JSON schema so the
 * model knows exactly which fields to fill in.
 */
function toolDefinitions() {
  const commonParams = {
    category: { type: 'string', description: 'One of: study permit, passport, NRC, student ID, driver\'s licence, phone, laptop, wallet, keys, bank card, bag, books, electronics, other.' },
    description: { type: 'string', description: 'Short description of the item (color, brand, distinctive features).' },
    location: { type: 'string', description: 'Approximate location on campus, e.g. "Main library, 2nd floor".' },
    characteristics: { type: 'string', description: 'Additional identifying characteristics.' },
    identifier: { type: 'string', description: 'Optional document/device identifier (passport number, NRC number, student ID number, IMEI...). Only if the user provides it. It is hashed and never stored in plaintext.' },
  };
  return [
    {
      type: 'function',
      function: {
        name: 'check_for_matches',
        description: 'Search the TRACEIT database for potential matches using the structured matching engine. Use this whenever the user asks "is there a match?" - never guess matches yourself.',
        parameters: {
          type: 'object',
          properties: {
            category: commonParams.category,
            description: { type: 'string', description: 'Description of the item to search for.' },
            location: { type: 'string', description: 'Location of the item.' },
          },
          required: ['category', 'description'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_my_reports',
        description: "List the reports the current user has filed (lost and found), newest first, with each reference id and status. Use when the user asks what they have reported or asks about their items without giving a reference.",
        parameters: {
          type: 'object',
          properties: {
            type: { type: 'string', description: 'Optional filter: "lost" or "found". Leave out for both.' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_report',
        description: "Show one of the current user's own reports by its reference id (for example a8gtNC4eELUPJ66G0lvH), including status, dates and details. Use before answering a question about a specific report.",
        parameters: {
          type: 'object',
          properties: {
            reportId: { type: 'string', description: 'The report reference id the user gave.' },
            type: { type: 'string', description: 'Optional: "lost" or "found" if the user said which.' },
          },
          required: ['reportId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'list_my_matches',
        description: 'List the matches this user is part of (their report paired with the other side), newest first, with match ids, status, confidence and the other report summarised. Use when the user asks if their item has been found or about their matches.',
        parameters: {
          type: 'object',
          properties: {},
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'get_match',
        description: 'Show one match in detail by its match id: both sides of the report (redacted), confidence and signals. The user must be part of the match.',
        parameters: {
          type: 'object',
          properties: {
            matchId: { type: 'string', description: 'The match id from list_my_matches or a notification.' },
          },
          required: ['matchId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'claim_match',
        description: 'Submit a claim on a match for the user who lost the item. Pass the hidden detail (what was inside, distinctive marks) when the finder recorded one. Returns verified or mismatch. Never call it repeatedly to guess answers.',
        parameters: {
          type: 'object',
          properties: {
            matchId: { type: 'string', description: 'The match id being claimed.' },
            answer: { type: 'string', description: 'The hidden detail the user gave (contents, number of keys, distinctive mark). Leave out when the finder recorded none.' },
          },
          required: ['matchId'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_lost_report',
        description: 'Create a LOST item report in Firestore for the current user. Call this after you have collected: category, description, date lost, and location.',
        parameters: {
          type: 'object',
          properties: {
            category: commonParams.category,
            description: commonParams.description,
            dateLost: { type: 'string', description: 'Date the item was lost, ISO format YYYY-MM-DD.' },
            location: commonParams.location,
            characteristics: commonParams.characteristics,
            identifier: commonParams.identifier,
          },
          required: ['category', 'description', 'dateLost', 'location'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'create_found_report',
        description: 'Create a FOUND item report in Firestore for the current user. Call this after you have collected: category, description, date found, and location.',
        parameters: {
          type: 'object',
          properties: {
            category: commonParams.category,
            description: commonParams.description,
            dateFound: { type: 'string', description: 'Date the item was found, ISO format YYYY-MM-DD.' },
            location: commonParams.location,
            characteristics: commonParams.characteristics,
            identifier: commonParams.identifier,
            verificationDetails: { type: 'string', description: 'For wallets/keys/bags: hidden details only the true owner would know (e.g. wallet contents, number of keys). Used later to verify claimants. Ask the user for these before creating the report.' },
          },
          required: ['category', 'description', 'dateFound', 'location'],
        },
      },
    },
  ];
}

/**
 * Execute a tool call the model requested. Returns a string result for the
 * model to read. All writes go through the secure services.
 */
async function executeTool(toolCall, uid, options = {}) {
  let args = {};
  try {
    args = JSON.parse(toolCall.function.arguments || '{}');
  } catch (error) {
    return `Error: could not read the arguments for ${toolCall.function.name}.`;
  }

  switch (toolCall.function.name) {
    case 'check_for_matches':
      return toolCheckMatches(args);
    case 'list_my_reports':
      return reportTools.listMyReports(args, uid);
    case 'get_report':
      return reportTools.getReport(args, uid);
    case 'list_my_matches':
      return matchTools.listMyMatches(args, uid);
    case 'get_match':
      return matchTools.getMatch(args, uid);
    case 'claim_match':
      return matchTools.claimMatch(args, uid);
    case 'create_lost_report':
      return toolCreateLostReport(args, uid, options);
    case 'create_found_report':
      return toolCreateFoundReport(args, uid, options);
    default:
      return `Error: unknown tool ${toolCall.function.name}.`;
  }
}

/**
 * Main entry point for the AI chat (called by the aiChat Cloud Function or
 * the POST /api/chat Express route).
 *
 * @param {object} data - { message, photoPublicId?, conversationId? }
 * @param {object} context - { auth: { uid } }
 * @param {object} options - { runMatching } used by the Express server so
 *   chat-created reports get matched even without Firestore triggers.
 * @returns {Promise<object>} { reply, conversationId }
 */
async function handleChat(data, context, options = {}) {
  const uid = context.auth.uid;

  // 1. Rate limit AI usage (anti-abuse, cost protection) ------------------
  try {
    await checkRateLimit(uid, 'aiChat');
  } catch (error) {
    throwFriendly(error, 'You are sending messages too quickly. Please wait a moment and try again.', context);
  }

  const message = String(data.message || '').trim().slice(0, 2000);
  const photoPublicId = data.photoPublicId || data.imagePath || null; // imagePath kept for back-compat
  if (!message && !photoPublicId) {
    throwFriendly(new Error('Empty message'), 'Please type a message or attach a photo.', context);
  }

  // 2. Load memory for this conversation ----------------------------------
  const { docId, messages } = await loadConversation(uid, data.conversationId);

  // 3. Optional photo understanding (vision model) ------------------------
  let photoSummary = null;
  if (photoPublicId) {
    try {
      photoSummary = await analyzeUserPhoto(photoPublicId);
    } catch (error) {
      throwFriendly(error, 'Sorry, I could not read that photo. Please try another one.', context);
    }
  }

  // 4. Build the AI request ------------------------------------------------
  const aiMessages = [{ role: 'system', content: buildSystemPrompt() }];

  // Replay previous messages so the assistant "remembers" the conversation.
  for (const mem of messages) {
    aiMessages.push({ role: mem.role, content: mem.content });
  }

  // If there is a photo, give the model the vision analysis as context.
  let userContent = message;
  if (photoSummary) {
    userContent = `[The user attached a photo. Vision analysis of the photo: ${photoSummary}]\n\n${userContent || 'Please look at this photo and help me.'}`;
  }
  aiMessages.push({ role: 'user', content: userContent });

  // 5. Call the provider, allowing tool use (up to MAX_TOOL_ROUNDS) --------
  let assistantReply = '';
  let memoryMessages = [...messages, { role: 'user', content: message || '[photo]' }];
  // The user's own words are passed to the tools so relative dates such as
  // "yesterday" are resolved on the server rather than guessed by the model.
  // The last few turns go too: users often say the date first ("I lost it
  // yesterday") and only answer the follow-up questions later, when the tool
  // actually runs. Newest statement wins inside resolveReportDate.
  const recentUserMessages = messages
    .filter((entry) => entry.role === 'user')
    .slice(-5)
    .map((entry) => String(entry.content || ''))
    .filter((text) => text && text !== '[photo]');
  const toolOptions = { ...options, userMessage: message, userMessages: recentUserMessages };

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const response = await ai.generateReply(aiMessages, {
      temperature: 0.7,
      maxTokens: 900,
      // Give the model our tools so it can create reports / check matches.
      tools: toolDefinitions(),
    });

    if (response.tool_calls && response.tool_calls.length > 0) {
      // The model wants to do something (create a report / check matches).
      // Feed the results back and let it write the final reply.
      aiMessages.push({
        role: 'assistant',
        content: response.content || null,
        tool_calls: response.tool_calls,
        // Gemini 3 requires the ORIGINAL parts here: they carry the
        // thoughtSignature that must accompany a function call when it is
        // sent back in the history. Dropping it makes the next request fail
        // with HTTP 400 ("Function call is missing a thought_signature").
        // Groq ignores this field, so it is safe for both providers.
        _geminiParts: response._geminiParts,
      });

      for (const toolCall of response.tool_calls) {
        let toolResult;
        try {
          toolResult = await executeTool(toolCall, uid, toolOptions);
        } catch (error) {
          toolResult = `Error: ${error.message || 'the operation failed.'}`;
        }
        aiMessages.push({
          role: 'tool',
          tool_call_id: toolCall.id,
          // Gemini addresses tool results by function name; Groq ignores this.
          name: (toolCall.function && toolCall.function.name) || 'tool',
          content: toolResult,
        });
      }
      // Continue the loop to get the final human-readable reply.
      continue;
    }

    assistantReply = response.content;
    memoryMessages.push({ role: 'assistant', content: assistantReply });
    break;
  }

  if (!assistantReply) {
    assistantReply = 'Sorry, I could not finish that just now. Please try again in a moment.';
  }

  // 6. Persist memory (capped, so no unbounded storage) --------------------
  await saveConversation(docId, memoryMessages);

  return { reply: assistantReply, conversationId: docId };
}

module.exports = {
  handleChat,
  // Exposed for tests and diagnostics only.
  _toolDefinitions: toolDefinitions,
};
