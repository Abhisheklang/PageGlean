  const form = document.getElementById('scrape-form');
  const input = document.getElementById('url-input');
  const button = document.getElementById('submit-button');
  const status = document.getElementById('status');
  const output = document.getElementById('output');

  function el(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function receiptRow(label, value) {
    const row = document.createElement('tr');
    const head = el('th', label);
    head.scope = 'row';
    row.append(head, el('td', value));
    return row;
  }

  function showError(code, message) {
    output.replaceChildren();
    const box = el('div');
    box.className = 'error';
    box.append(el('p', message), Object.assign(el('p', code), { className: 'code' }));
    output.append(box);
  }

  function showResult(result) {
    output.replaceChildren();
    const section = el('section');
    section.className = 'result';

    section.append(el('h2', result.title || 'Untitled page'));
    const meta = el('p', result.finalUrl + '  ·  HTTP ' + result.status);
    meta.className = 'page-meta';
    section.append(meta);

    const table = el('table');
    table.className = 'receipt';
    const body = document.createElement('tbody');
    body.append(
      receiptRow('Engine', result.engine === 'browser' ? 'Browser (page rendered first)' : 'Fetch (plain HTTP)'),
      receiptRow('Time', result.fetchTimeMs + ' ms'),
      receiptRow('Tokens in raw HTML (estimate)', String(result.tokens.rawHtml)),
      receiptRow('Tokens in markdown (estimate)', String(result.tokens.markdown)),
      receiptRow('Tokens saved (estimate)', result.tokens.savedPercent + '%'),
      receiptRow('Extracted text', result.quality.textLength + ' characters'),
      receiptRow('Link density', String(result.quality.linkDensity)),
      receiptRow('Quality score', result.quality.score + ' of 100'),
      receiptRow('Links found', String(result.links.length)),
    );
    table.append(body);
    section.append(table);

    if (result.warnings && result.warnings.length > 0) {
      const box = el('div');
      box.className = 'warnings';
      for (const warning of result.warnings) box.append(el('p', warning));
      section.append(box);
    }

    const pre = el('pre', result.markdown || '(no content extracted)');
    pre.className = 'markdown';
    section.append(pre);
    output.append(section);
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const url = input.value.trim();
    if (!url) return;
    button.disabled = true;
    status.textContent = 'Fetching and cleaning the page...';
    output.replaceChildren();
    try {
      const response = await fetch('/api/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url }),
      });
      const data = await response.json();
      if (!response.ok) {
        showError(data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The scrape failed.');
        status.textContent = '';
      } else {
        showResult(data);
        status.textContent = 'Done.';
      }
    } catch (error) {
      showError('NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    } finally {
      button.disabled = false;
    }
  });
