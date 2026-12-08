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

  function showError(output, code, message) {
    output.replaceChildren();
    const box = el('div');
    box.className = 'error';
    box.append(el('p', message), Object.assign(el('p', code), { className: 'code' }));
    output.append(box);
  }

  async function postJson(path, body) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return { ok: response.ok, data };
  }

  // --- Tabs -------------------------------------------------------------

  const modes = ['scrape', 'crawl', 'map', 'batch', 'extract'];
  for (const mode of modes) {
    document.getElementById('tab-' + mode).addEventListener('click', () => {
      for (const other of modes) {
        const selected = other === mode;
        document.getElementById('tab-' + other).setAttribute('aria-selected', String(selected));
        document.getElementById('panel-' + other).hidden = !selected;
      }
    });
  }

  // --- Scrape -----------------------------------------------------------

  const form = document.getElementById('scrape-form');
  const input = document.getElementById('url-input');
  const button = document.getElementById('submit-button');
  const status = document.getElementById('status');
  const output = document.getElementById('output');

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
      const { ok, data } = await postJson('/api/scrape', { url });
      if (!ok) {
        showError(output, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The scrape failed.');
        status.textContent = '';
      } else {
        showResult(data);
        status.textContent = 'Done.';
      }
    } catch (error) {
      showError(output, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      status.textContent = '';
    } finally {
      button.disabled = false;
    }
  });

  // --- Jobs (crawl and batch share the polling and rendering) -----------

  function showJobResults(output, results) {
    output.replaceChildren();
    const section = el('section');
    section.className = 'result';
    for (const page of results.pages) {
      section.append(el('h2', page.title || 'Untitled page'));
      const meta = el('p', page.url + '  ·  HTTP ' + page.status);
      meta.className = 'page-meta';
      section.append(meta);
      const pre = el('pre', page.markdown || '(no content extracted)');
      pre.className = 'markdown';
      section.append(pre);
    }
    if (results.failures && results.failures.length > 0) {
      section.append(el('h2', 'Pages that failed'));
      const list = el('ul');
      list.className = 'failures';
      for (const failure of results.failures) {
        list.append(el('li', failure.url + ': ' + failure.error));
      }
      section.append(list);
    }
    if (results.pages.length === 0 && (!results.failures || results.failures.length === 0)) {
      section.append(el('p', 'The job finished with no pages and no failures.'));
    }
    output.append(section);
  }

  async function runJob(kind, body, controls) {
    const { button: jobButton, status: jobStatus, output: jobOutput } = controls;
    jobButton.disabled = true;
    jobOutput.replaceChildren();
    try {
      const { ok, data } = await postJson('/api/' + kind, body);
      if (!ok) {
        showError(jobOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The job could not be started.');
        jobStatus.textContent = '';
        return;
      }
      const id = data.id;
      for (;;) {
        const summaryResponse = await fetch('/api/' + kind + '/' + id);
        const summary = await summaryResponse.json();
        const progress = summary.progress || { completed: 0, discovered: 0 };
        jobStatus.textContent =
          'Job ' + summary.status + ': ' + progress.completed + ' of ' + progress.discovered + ' pages done.';
        if (summary.status === 'done' || summary.status === 'failed' || summary.status === 'cancelled') {
          const resultsResponse = await fetch('/api/' + kind + '/' + id + '/results');
          const results = await resultsResponse.json();
          showJobResults(jobOutput, results);
          jobStatus.textContent =
            'Job ' + summary.status + '.' + (summary.note ? ' ' + summary.note : '');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    } catch (error) {
      showError(jobOutput, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      jobStatus.textContent = '';
    } finally {
      jobButton.disabled = false;
    }
  }

  const crawlForm = document.getElementById('crawl-form');
  crawlForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const url = document.getElementById('crawl-url-input').value.trim();
    if (!url) return;
    runJob('crawl', {
      url,
      maxPages: Number(document.getElementById('crawl-max-pages').value) || 10,
      maxDepth: Number(document.getElementById('crawl-max-depth').value) || 0,
      allowExternalLinks: document.getElementById('crawl-external').checked,
    }, {
      button: document.getElementById('crawl-submit'),
      status: document.getElementById('crawl-status'),
      output: document.getElementById('crawl-output'),
    });
  });

  const batchForm = document.getElementById('batch-form');
  batchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const urls = document.getElementById('batch-urls-input').value
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
    if (urls.length === 0) return;
    runJob('batch', { urls }, {
      button: document.getElementById('batch-submit'),
      status: document.getElementById('batch-status'),
      output: document.getElementById('batch-output'),
    });
  });

  // --- Map --------------------------------------------------------------

  const mapForm = document.getElementById('map-form');
  mapForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const mapButton = document.getElementById('map-submit');
    const mapStatus = document.getElementById('map-status');
    const mapOutput = document.getElementById('map-output');
    const url = document.getElementById('map-url-input').value.trim();
    if (!url) return;
    mapButton.disabled = true;
    mapStatus.textContent = 'Reading the sitemap and walking the site...';
    mapOutput.replaceChildren();
    try {
      const { ok, data } = await postJson('/api/map', {
        url,
        limit: Number(document.getElementById('map-limit').value) || 1000,
      });
      if (!ok) {
        showError(mapOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The map failed.');
        mapStatus.textContent = '';
      } else {
        const section = el('section');
        section.className = 'result';
        section.append(el('h2', data.count + ' URLs found'));
        const meta = el('p', data.fromSitemap + ' from the sitemap, ' + data.fromWalk + ' from walking links' + (data.truncated ? '. The list was cut at the limit.' : '.'));
        meta.className = 'page-meta';
        section.append(meta);
        const list = el('ul');
        list.className = 'url-list';
        for (const found of data.urls) {
          const item = el('li');
          const link = el('a', found);
          link.href = found;
          item.append(link);
          list.append(item);
        }
        section.append(list);
        mapOutput.append(section);
        mapStatus.textContent = 'Done.';
      }
    } catch (error) {
      showError(mapOutput, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      mapStatus.textContent = '';
    } finally {
      mapButton.disabled = false;
    }
  });

  // --- Extract ------------------------------------------------------------

  const extractForm = document.getElementById('extract-form');
  extractForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const extractButton = document.getElementById('extract-submit');
    const extractStatus = document.getElementById('extract-status');
    const extractOutput = document.getElementById('extract-output');
    const url = document.getElementById('extract-url-input').value.trim();
    if (!url) return;
    let schema;
    try {
      schema = JSON.parse(document.getElementById('extract-schema-input').value);
    } catch (error) {
      showError(extractOutput, 'SCHEMA', 'The schema is not valid JSON. Check the brackets and commas and try again.');
      return;
    }
    extractButton.disabled = true;
    extractStatus.textContent = 'Reading the page and extracting the fields...';
    extractOutput.replaceChildren();
    try {
      const { ok, data } = await postJson('/api/extract', { url, schema });
      if (!ok) {
        showError(extractOutput, data.error ? data.error.code : 'ERROR', data.error ? data.error.message : 'The extraction failed.');
        extractStatus.textContent = '';
      } else {
        const section = el('section');
        section.className = 'result';
        section.append(el('h2', 'Extracted fields'));
        const meta = el('p',
          data.finalUrl + '  ·  Quality score ' + data.qualityScore + ' of 100' +
          (data.recipeUsed ? '  ·  A saved recipe for this site was used' : '') +
          (data.recipeHealed && data.recipeHealed.length > 0
            ? '  ·  Recipe healed for: ' + data.recipeHealed.join(', ')
            : ''));
        meta.className = 'page-meta';
        section.append(meta);

        const table = el('table');
        table.className = 'receipt';
        const head = document.createElement('thead');
        const headRow = document.createElement('tr');
        for (const label of ['Field', 'Value', 'Found in']) {
          headRow.append(el('th', label));
        }
        head.append(headRow);
        table.append(head);
        const body = document.createElement('tbody');
        const fields = Object.keys(data.fieldSources);
        for (const missing of data.missing) {
          if (!fields.includes(missing)) fields.push(missing);
        }
        const valueAt = (path) => path.split('.').reduce(
          (current, part) => (current && typeof current === 'object' ? current[part] : undefined),
          data.data,
        );
        for (const field of fields) {
          const row = document.createElement('tr');
          const value = valueAt(field);
          const shown = value === undefined || value === null
            ? 'not found'
            : typeof value === 'object' ? JSON.stringify(value) : String(value);
          row.append(
            el('td', field),
            el('td', shown),
            el('td', data.fieldSources[field] || 'not found'),
          );
          body.append(row);
        }
        table.append(body);
        section.append(table);
        extractOutput.append(section);
        extractStatus.textContent = 'Done.';
      }
    } catch (error) {
      showError(extractOutput, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      extractStatus.textContent = '';
    } finally {
      extractButton.disabled = false;
    }
  });
