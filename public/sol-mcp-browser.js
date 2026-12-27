'use strict';

window.solMcpBrowser = (() => {
  const controlQuery = 'button,a[href],input,select,textarea,summary,[role="button"],[role="tab"],[contenteditable="true"],[tabindex="0"]';
  const pages = ['/', '/index.html', '/stats.html'];
  const visible = (node) => node.getClientRects().length > 0
    && getComputedStyle(node).visibility !== 'hidden' && !node.closest('[inert], [hidden]');
  const selectorOf = (node) => {
    if (node.id) return '#' + CSS.escape(node.id);
    const name = CSS.escape(node.localName);
    if (!node.parentElement) return name;
    const index = Array.prototype.indexOf.call(node.parentNode.children, node) + 1;
    return selectorOf(node.parentElement) + ' > ' + name + ':nth-child(' + index + ')';
  };
  const send = (socket, message) => {
    if (socket.readyState === 1) socket.send(JSON.stringify(message));
  };

  function inspect(root) {
    const text = (root.innerText ?? root.textContent ?? '').trim();
    const elements = [...root.querySelectorAll(controlQuery)];
    if (root.matches(controlQuery)) elements.unshift(root);
    const controls = elements.filter(visible).slice(0, 150).map((node) => {
      const label = node.getAttribute('aria-label') || node.title || node.labels?.[0]?.textContent ||
        node.placeholder || node.innerText || node.textContent || '';
      return {
        selector: selectorOf(node), type: node.type || node.getAttribute('role') || node.localName,
        label: label.trim().replace(/\s+/g, ' ').slice(0, 200), disabled: !!node.disabled,
        ...('checked' in node && /^(checkbox|radio)$/.test(node.type) ? { checked: node.checked } : {}),
        ...('value' in node && !['password', 'file', 'hidden'].includes(node.type) ? { value: String(node.value).slice(0, 2000) } : {}),
        ...(node.tagName === 'SELECT' ? { options: [...node.options].slice(0, 120).map((opt) => ({ value: opt.value, label: opt.textContent })) } : {}),
      };
    });
    return { page: location.pathname, title: document.title, text: text.slice(0, 16000), controls };
  }

  function operate(args) {
    if (args.action === 'navigate') {
      if (!pages.includes(args.value)) throw new Error('Choose a Sol page');
      return { ok: true, navigate: args.value };
    }
    if (args.action === 'back') return { ok: true, back: true };
    const target = args.selector ? document.querySelector(args.selector)
      : args.action === 'key' ? document.activeElement : document.body;
    if (!target || (!visible(target) && !(args.action === 'attach' && target.matches('input[type=file]')))) throw new Error('Control is not visible');
    if (args.action === 'inspect') return inspect(target);
    if (target.disabled) throw new Error('Control is disabled');
    switch (args.action) {
      case 'click':
        if (target.closest('a[href]')?.origin && target.closest('a[href]').origin !== location.origin) throw new Error('Only links within Sol can be opened');
        if (typeof target.click !== 'function') throw new Error('Control cannot be clicked');
        target.click();
        break;
      case 'focus':
        target.focus();
        break;
      case 'hover': {
        const rect = target.getBoundingClientRect();
        const mouse = { bubbles: true, clientX: rect.left + (args.x ?? rect.width / 2),
          clientY: rect.top + (args.y ?? rect.height / 2) };
        target.dispatchEvent(new PointerEvent('pointermove', mouse));
        target.dispatchEvent(new MouseEvent('mousemove', mouse));
        break;
      }
      case 'attach': {
        if (!target.matches('input[type=file]') || !args.fileName) throw new Error('A file input and fileName are required');
        const bytes = Uint8Array.from(atob(args.value || ''), (byte) => byte.charCodeAt(0));
        const files = new DataTransfer();
        files.items.add(new File([bytes], args.fileName, { type: args.mimeType || 'application/octet-stream' }));
        target.files = files.files;
        target.dispatchEvent(new Event('change', { bubbles: true }));
        break;
      }
      case 'fill': {
        const value = String(args.value ?? '');
        if (target.isContentEditable) target.textContent = value;
        else if (target.matches('input:not([type=file]):not([type=hidden]),select,textarea')) target.value = value;
        else throw new Error('Control cannot be filled');
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        break;
      }
      case 'key': {
        const parts = String(args.key || '').split('+');
        const key = parts.pop();
        const options = { key, bubbles: true, cancelable: true, ctrlKey: parts.includes('Ctrl'),
          metaKey: parts.includes('Meta'), shiftKey: parts.includes('Shift'), altKey: parts.includes('Alt') };
        target.dispatchEvent(new KeyboardEvent('keydown', options));
        target.dispatchEvent(new KeyboardEvent('keyup', options));
        break;
      }
      case 'scroll':
        if (args.selector) target.scrollBy(Number(args.x) || 0, Number(args.y) || 0);
        else window.scrollBy(Number(args.x) || 0, Number(args.y) || 0);
        break;
      default: throw new Error('Unknown browser action');
    }
    return { ok: true };
  }

  function connect(socket) {
    send(socket, { type: 'sol_mcp_browser_register', page: location.pathname });
  }

  function handle(socket, message) {
    if (message.kind !== 'sol_mcp_browser') return false;
    let result;
    try { result = operate(message.args || {}); }
    catch (err) { result = { error: err.message }; }
    send(socket, { type: 'sol_mcp_browser_response', requestId: message.requestId, result });
    if (result.navigate) setTimeout(() => location.assign(result.navigate), 50);
    if (result.back && document.referrer && pages.includes(new URL(document.referrer).pathname) &&
        new URL(document.referrer).origin === location.origin) setTimeout(() => history.back(), 50);
    return true;
  }

  if (location.pathname === '/stats.html') {
    const start = () => {
      const socket = new WebSocket(location.origin.replace(/^http/, 'ws'));
      socket.onopen = () => connect(socket);
      socket.onmessage = (e) => { try { handle(socket, JSON.parse(e.data)); } catch {} };
      socket.onclose = () => setTimeout(start, 2000);
    };
    start();
  }
  return { connect, handle };
})();
