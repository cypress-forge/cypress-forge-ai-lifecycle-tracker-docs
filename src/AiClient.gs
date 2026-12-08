/**
 * AiClient.gs
 * Bring-your-own-key client for OpenAI and Google Gemini.
 *
 * Your API key is read from the Settings tab of YOUR copy of the sheet and is
 * sent only to the provider you pick (api.openai.com or
 * generativelanguage.googleapis.com). Nothing is sent to Cypress Forge.
 *
 * @OnlyCurrentDoc
 */

// Default models. Providers retire models over time; when that happens, use
// the menu item "Set AI Model" to pick a newer one without editing code.
var AI_MODELS = {
  OpenAI: 'gpt-6-luna',
  Gemini: 'gemini-3.5-flash-lite'
};
var AI_MODEL_PROPERTY_PREFIX = 'AI_MODEL_';

var AI_MAX_RETRIES = 3;

/**
 * Sends one prompt to the selected provider and returns the parsed JSON reply.
 *
 * @param {string} provider     "OpenAI" or "Gemini".
 * @param {string} apiKey       The user's own API key.
 * @param {string} systemPrompt Instructions for the model.
 * @param {string} userPrompt   The data to work on.
 * @return {Object} Parsed JSON object returned by the model.
 */
function callAiJson_(provider, apiKey, systemPrompt, userPrompt) {
  var request = provider === 'Gemini'
    ? buildGeminiRequest_(apiKey, systemPrompt, userPrompt)
    : buildOpenAiRequest_(apiKey, systemPrompt, userPrompt);

  var lastError = '';
  for (var attempt = 0; attempt <= AI_MAX_RETRIES; attempt++) {
    if (attempt > 0) {
      // Exponential backoff with a little jitter: ~2s, 4s, 8s.
      Utilities.sleep(Math.pow(2, attempt) * 1000 + Math.floor(Math.random() * 500));
    }
    var response = UrlFetchApp.fetch(request.url, request.options);
    var code = response.getResponseCode();
    var body = response.getContentText();

    if (code === 200) {
      var text = provider === 'Gemini' ? extractGeminiText_(body) : extractOpenAiText_(body);
      return parseModelJson_(text);
    }

    lastError = describeHttpError_(provider, code, body);
    // Retry only rate limits and temporary server errors.
    if (code !== 429 && code < 500) break;
  }
  throw new Error(lastError);
}

function buildOpenAiRequest_(apiKey, systemPrompt, userPrompt) {
  var model = getModel_('OpenAI');
  var body = {
    model: model,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (isOlderOpenAiModel_(model)) {
    body.temperature = 0.1;          // GPT-4 era models: low randomness.
  } else {
    body.reasoning_effort = 'none';  // Reasoning models: sorting needs no thinking tokens.
  }
  return {
    url: 'https://api.openai.com/v1/chat/completions',
    options: {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + apiKey },
      muteHttpExceptions: true,
      payload: JSON.stringify(body)
    }
  };
}

/** True for gpt-3.5 / gpt-4 family models, which take temperature, not reasoning_effort. */
function isOlderOpenAiModel_(model) {
  return /^gpt-(3|4)/i.test(model);
}

function buildGeminiRequest_(apiKey, systemPrompt, userPrompt) {
  var model = getModel_('Gemini');
  var generationConfig = {
    temperature: 0.1,
    responseMimeType: 'application/json'
  };
  if (/^gemini-2\.5/i.test(model)) {
    // Gemini 2.5: sorting does not need "thinking" tokens; turning them off
    // keeps it fast and cheap. Newer models use their own defaults.
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  return {
    url: 'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(model) + ':generateContent',
    options: {
      method: 'post',
      contentType: 'application/json',
      // The key goes in a header, not the URL, so it never shows up in logs.
      headers: { 'x-goog-api-key': apiKey },
      muteHttpExceptions: true,
      payload: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: generationConfig
      })
    }
  };
}

function extractOpenAiText_(body) {
  var data = JSON.parse(body);
  if (!data.choices || !data.choices.length) {
    throw new Error('OpenAI returned no answer. Try again in a minute.');
  }
  return data.choices[0].message.content || '';
}

function extractGeminiText_(body) {
  var data = JSON.parse(body);
  var candidate = data.candidates && data.candidates[0];
  if (!candidate || !candidate.content || !candidate.content.parts) {
    var reason = (data.promptFeedback && data.promptFeedback.blockReason) ||
      (candidate && candidate.finishReason) || 'unknown';
    throw new Error('Gemini returned no answer (reason: ' + reason + ').');
  }
  return candidate.content.parts.map(function (p) { return p.text || ''; }).join('');
}

/**
 * Parses JSON from a model reply, tolerating ```json fences or stray text.
 */
function parseModelJson_(text) {
  var cleaned = String(text || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '');
  try {
    return JSON.parse(cleaned);
  } catch (e) {
    var start = cleaned.indexOf('{');
    var end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error('The AI reply was not valid JSON. Run the menu again; ' +
      'rows that already have results are skipped.');
  }
}

function describeHttpError_(provider, code, body) {
  var detail = '';
  try {
    var data = JSON.parse(body);
    detail = (data.error && (data.error.message || data.error.status)) || '';
  } catch (e) {
    detail = String(body || '').slice(0, 200);
  }
  if (code === 401 || code === 403) {
    return provider + ' rejected the API key (HTTP ' + code + '). Use Set API Key to ' +
      're-enter it, and check it belongs to ' + provider + '. ' + detail;
  }
  if (code === 404 || /model/i.test(detail) && code === 400) {
    return provider + ' did not accept the model "' + getModel_(provider) + '" (HTTP ' + code +
      '). It may have been retired. Use AI menu > Set AI Model to pick a current one. ' + detail;
  }
  if (code === 429) {
    return provider + ' rate limit or quota reached (HTTP 429). Wait a minute, ' +
      'or check billing on your ' + provider + ' account. ' + detail;
  }
  return provider + ' error (HTTP ' + code + '): ' + detail;
}

/* ------------------------------------------------------------------------ *
 * API key storage
 *
 * The key is saved in this script's User Properties: private to the Google
 * account that saved it, never shown in a cell, and not copied when someone
 * makes a copy of the sheet. Each person using a shared copy sets their own.
 * ------------------------------------------------------------------------ */

var API_KEY_PROPERTY = 'AI_API_KEY';

/** Menu: ask for the key in a dialog and store it out of sight. */
function setApiKey() {
  var ui = SpreadsheetApp.getUi();
  var hasKey = !!getStoredApiKey_();
  var answer = ui.prompt('Set API Key',
    (hasKey ? 'A key is already saved. Paste a new one to replace it.\n\n' : '') +
    'Paste your OpenAI key (starts with sk-) or your Gemini key.\n' +
    'It is saved privately to your Google account for this sheet and is never shown in a cell.',
    ui.ButtonSet.OK_CANCEL);
  if (answer.getSelectedButton() !== ui.Button.OK) return;

  var key = String(answer.getResponseText() || '').trim();
  if (!key) {
    ui.alert('No key entered. Nothing was changed.');
    return;
  }
  PropertiesService.getUserProperties().setProperty(API_KEY_PROPERTY, key);
  ui.alert('API key saved (ending in ' + key.slice(-4) + '). ' +
    'Run Test API Connection to check it works.');
}

/** Menu: delete the stored key. */
function removeApiKey() {
  var ui = SpreadsheetApp.getUi();
  if (!getStoredApiKey_()) {
    ui.alert('No API key is saved for your account in this sheet.');
    return;
  }
  var confirm = ui.alert('Remove API Key',
    'Delete the saved API key for your account? The AI menu items will stop working until you set one again.',
    ui.ButtonSet.YES_NO);
  if (confirm !== ui.Button.YES) return;
  PropertiesService.getUserProperties().deleteProperty(API_KEY_PROPERTY);
  ui.alert('API key removed.');
}

function getStoredApiKey_() {
  return String(PropertiesService.getUserProperties().getProperty(API_KEY_PROPERTY) || '').trim();
}

/**
 * Returns the saved key. If an older copy still has a key typed into a
 * Settings cell, it is moved into private storage and the cell is cleared.
 *
 * @param {Sheet} settingsSheet The Settings tab.
 * @param {string} legacyCell   The cell older versions read the key from.
 */
function requireApiKey_(settingsSheet, legacyCell) {
  var key = getStoredApiKey_();
  var cell = settingsSheet.getRange(legacyCell);
  var typed = String(cell.getValue() || '').trim();
  if (/^(sk-|AIza)/.test(typed)) {
    if (!key) {
      PropertiesService.getUserProperties().setProperty(API_KEY_PROPERTY, typed);
      key = typed;
    }
    cell.setValue('Saved privately (use Set API Key to change)');
  }
  if (!key) {
    throw new Error('No API key saved yet. Use the menu item Set API Key first (see the Start Here tab).');
  }
  return key;
}

/* ------------------------------------------------------------------------ *
 * Model choice
 *
 * Each provider has a default model (AI_MODELS above). A person can override
 * it with the menu item "Set AI Model"; the choice is saved in their own User
 * Properties, like the API key. Leave it blank to go back to the default.
 * ------------------------------------------------------------------------ */

/** Returns the model to use for a provider: the user's choice, else the default. */
function getModel_(provider) {
  var saved = PropertiesService.getUserProperties()
    .getProperty(AI_MODEL_PROPERTY_PREFIX + provider);
  return String(saved || AI_MODELS[provider] || '').trim();
}

/** True for a plausible model id: letters, digits, dots, dashes, underscores. */
function isValidModelId_(id) {
  return /^[a-z0-9][a-z0-9._-]{1,79}$/i.test(id);
}

/** Menu: choose a different model for the provider selected in Settings. */
function setAiModel() {
  var ui = SpreadsheetApp.getUi();
  var provider = readProviderForModelMenu_();
  if (!provider) {
    ui.alert('Set the provider in Settings to "OpenAI" or "Gemini" first.');
    return;
  }
  var current = getModel_(provider);
  var answer = ui.prompt('Set AI Model (' + provider + ')',
    'Current model: ' + current + ' (default: ' + AI_MODELS[provider] + ').\n\n' +
    'Type a model name from ' + provider + '\'s model list to use it instead, ' +
    'or leave this blank to go back to the default.',
    ui.ButtonSet.OK_CANCEL);
  if (answer.getSelectedButton() !== ui.Button.OK) return;

  var typed = String(answer.getResponseText() || '').trim();
  var props = PropertiesService.getUserProperties();
  if (!typed) {
    props.deleteProperty(AI_MODEL_PROPERTY_PREFIX + provider);
    ui.alert('Using the default model: ' + AI_MODELS[provider] + '.');
    return;
  }
  if (!isValidModelId_(typed)) {
    ui.alert('"' + typed + '" does not look like a model name. Nothing was changed.');
    return;
  }
  props.setProperty(AI_MODEL_PROPERTY_PREFIX + provider, typed);
  ui.alert('Model set to ' + typed + '. Run Test API Connection to check it works.');
}
