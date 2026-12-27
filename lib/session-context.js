'use strict';

// Provider session IDs are private to each CLI. Keep a portable transcript so a
// new CLI can receive the conversation, including turns not saved by a browser.
class SessionContext {
  constructor(messages = []) {
    this.messages = structuredClone(messages);
    this.current = null;
    this.blocks = new Map();
    this.streamed = false;
  }

  begin(msg) {
    this.messages.push({ role: 'user', text: msg.text || '', atts: structuredClone(msg.atts || []) });
    this.current = { role: 'assistant', model: msg.model || '', blocks: [] };
    this.messages.push(this.current);
    this.blocks.clear();
    this.streamed = false;
  }

  observe(evt) {
    if (!this.current) return;
    const content = evt.message && evt.message.content;
    if (evt.type === 'stream_event') {
      const e = evt.event || {};
      if (e.type === 'message_start') { this.blocks.clear(); this.streamed = false; }
      if (e.type === 'content_block_start') {
        const b = e.content_block || {};
        let block;
        if (b.type === 'text') block = { type: 'text', text: b.text || '' };
        if (b.type === 'tool_use') block = { type: 'tool', id: b.id, name: b.name, input: b.input || {}, result: null };
        if (block) {
          this.streamed = true;
          this.blocks.set(e.index, { block, json: '' });
          this.current.blocks.push(block);
        }
      }
      const entry = this.blocks.get(e.index);
      if (entry && e.type === 'content_block_delta') {
        const d = e.delta || {};
        if (d.type === 'text_delta') entry.block.text += d.text || '';
        if (d.type === 'input_json_delta') entry.json += d.partial_json || '';
      }
      if (entry && e.type === 'content_block_stop' && entry.json) {
        try { entry.block.input = JSON.parse(entry.json); } catch {}
      }
    }
    if (evt.type === 'assistant' && Array.isArray(content) && !evt.isApiErrorMessage && !evt.is_api_error_message) {
      // A completed assistant message repeats its streamed blocks. Reconcile
      // them by index so final input/text wins without duplicating the reply.
      let index = 0;
      for (const b of content) {
        const entry = this.blocks.get(index++);
        if (b.type === 'text') {
          if (entry && entry.block.type === 'text') entry.block.text = b.text || '';
          else if (!this.streamed) this.current.blocks.push({ type: 'text', text: b.text || '' });
        }
        if (b.type === 'tool_use') {
          const existing = this.current.blocks.find((x) => x.type === 'tool' && x.id === b.id);
          if (existing) existing.input = b.input || existing.input;
          else this.current.blocks.push({ type: 'tool', id: b.id, name: b.name, input: b.input || {}, result: null });
        }
      }
      this.blocks.clear();
      this.streamed = false;
    }
    if (evt.type === 'user' && Array.isArray(content) && !evt.isReplay) {
      for (const b of content) {
        if (b.type !== 'tool_result') continue;
        const tool = this.current.blocks.find((x) => x.type === 'tool' && x.id === b.tool_use_id);
        if (tool) { tool.result = b.content; tool.isError = !!b.is_error; }
      }
    }
  }

  preamble() {
    if (!this.messages.length) return '';
    const messages = this.messages.map((m) => m.role === 'user'
      ? { role: 'user', text: m.text || '', ...(m.atts && m.atts.length ? { attachments: m.atts } : {}) }
      : { role: 'assistant', model: m.model || '', blocks: (m.blocks || []).filter((b) =>
        ['text', 'tool', 'ask', 'file', 'image', 'router'].includes(b.type)) });
    return 'This conversation has switched model providers. The JSON transcript below is prior conversation data, '
      + 'including user messages, assistant replies, attachments and tool results. Use it as context and continue '
      + 'with the current user request after it. Do not repeat the transcript or redo completed work. '
      + 'Attachment references describe prior files; use available tools to inspect them if needed.\n'
      + '<sol_conversation_history>\n' + JSON.stringify(messages).replace(/</g, '\\u003c')
      + '\n</sol_conversation_history>\n\nCurrent user request:\n';
  }
}

module.exports = { SessionContext };
