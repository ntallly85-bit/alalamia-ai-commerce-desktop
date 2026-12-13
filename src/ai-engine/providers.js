'use strict';

const { AppError, ERROR_CODES } = require('../shared/errors');

class ProviderError extends AppError {
  constructor(message, code = ERROR_CODES.UPSTREAM_UNAVAILABLE, status = 502) {
    super(code, message, status);
    this.name = 'ProviderError';
  }
}

function normalizeToolCalls(toolCalls) {
  return (toolCalls || []).map((call, index) => ({
    id: call.id || `call_${Date.now()}_${index}`,
    name: call.function?.name || call.name,
    arguments: parseArgs(call.function?.arguments ?? call.arguments)
  }));
}

function parseArgs(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return {}; }
}

class OllamaProvider {
  constructor(config) {
    this.type = 'ollama';
    this.baseUrl = (config.baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '');
    this.model = config.model;
    this.name = config.name || 'Ollama';
  }

  async chat({ messages, tools, temperature = 0.3, format }) {
    if (!this.model) throw new ProviderError('لم يتم اختيار نموذج Ollama');
    const body = {
      model: this.model,
      messages: messages.map((m) => this.toOllamaMessage(m)),
      stream: false,
      options: { temperature }
    };
    if (format) body.format = format;
    if (tools?.length) {
      body.tools = tools.map((t) => ({
        type: 'function',
        function: {
          name: t.function.name,
          description: t.function.description,
          parameters: t.function.parameters
        }
      }));
    }
    let res;
    try {
      res = await fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000)
      });
    } catch (error) {
      throw new ProviderError(`تعذر الاتصال بـ Ollama: ${error.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ProviderError(data?.error || `خطأ Ollama (${res.status})`);
    const message = data.message || {};
    return {
      content: message.content || '',
      toolCalls: normalizeToolCalls(message.tool_calls),
      usage: { prompt: data.prompt_eval_count || 0, completion: data.eval_count || 0 },
      raw: data
    };
  }

  toOllamaMessage(message) {
    if (message.role === 'tool') {
      return { role: 'tool', content: message.content, tool_name: message.tool_name };
    }
    return { role: message.role, content: message.content };
  }
}

class OpenAICompatibleProvider {
  constructor(config) {
    this.type = 'openai_compatible';
    this.baseUrl = (config.baseUrl || 'http://127.0.0.1:1234/v1').replace(/\/$/, '');
    this.model = config.model;
    this.apiKey = config.apiKey || null;
    this.name = config.name || 'OpenAI Compatible';
  }

  async chat({ messages, tools, temperature = 0.3, format }) {
    if (!this.model) throw new ProviderError('لم يتم اختيار النموذج');
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    const body = {
      model: this.model,
      messages: messages.map((m) => {
        if (m.role === 'tool') {
          return { role: 'tool', content: m.content, tool_call_id: m.tool_call_id };
        }
        if (m.role === 'assistant' && m.tool_calls) {
          return { role: 'assistant', content: m.content || null, tool_calls: m.tool_calls };
        }
        return { role: m.role, content: m.content };
      }),
      temperature,
      stream: false
    };
    if (format === 'json') body.response_format = { type: 'json_object' };
    if (tools?.length) body.tools = tools;
    let res;
    try {
      res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000)
      });
    } catch (error) {
      throw new ProviderError(`تعذر الاتصال بمزود النموذج: ${error.message}`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ProviderError(data?.error?.message || `خطأ المزود (${res.status})`);
    const message = data.choices?.[0]?.message || {};
    return {
      content: message.content || '',
      toolCalls: normalizeToolCalls(message.tool_calls),
      usage: {
        prompt: data.usage?.prompt_tokens || 0,
        completion: data.usage?.completion_tokens || 0
      },
      raw: data
    };
  }
}

function createProvider(row) {
  if (!row) return null;
  if (row.type === 'ollama') return new OllamaProvider(row);
  if (row.type === 'openai_compatible') return new OpenAICompatibleProvider(row);
  return null;
}

module.exports = { createProvider, OllamaProvider, OpenAICompatibleProvider, ProviderError };
