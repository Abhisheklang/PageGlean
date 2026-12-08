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

  // The playground's API key lives in session storage: it survives a
  // reload of the tab, is gone when the tab closes, and is never
  // written to disk or sent anywhere but this server.
  function currentApiKey() {
    try {
      return sessionStorage.getItem('pageglean-api-key') || '';
    } catch (error) {
      return '';
    }
  }

  function authHeaders(extra) {
    const headers = Object.assign({}, extra || {});
    const key = currentApiKey();
    if (key) headers['Authorization'] = 'Bearer ' + key;
    return headers;
  }

  async function postJson(path, body) {
    const response = await fetch(path, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
    const data = await response.json();
    return { ok: response.ok, data };
  }

  async function getJson(path) {
    const response = await fetch(path, { headers: authHeaders() });
    const data = await response.json();
    return { ok: response.ok, data };
  }

  const apiKeyInput = document.getElementById('api-key-input');
  apiKeyInput.value = currentApiKey();
  apiKeyInput.addEventListener('change', () => {
    try {
      const value = apiKeyInput.value.trim();
      if (value) sessionStorage.setItem('pageglean-api-key', value);
      else sessionStorage.removeItem('pageglean-api-key');
    } catch (error) {
      // Session storage unavailable; the key simply will not persist.
    }
  });

  // --- Tabs -------------------------------------------------------------

  const modes = ['scrape', 'crawl', 'map', 'batch', 'extract', 'endpoints', 'keys'];
  let activeTab = 'scrape';
  let endpointsLoaded = false;

  function activateTab(mode) {
    activeTab = mode;
    for (const other of modes) {
      const selected = other === mode;
      document.getElementById('tab-' + other).setAttribute('aria-selected', String(selected));
      document.getElementById('panel-' + other).hidden = !selected;
    }
    const tools = document.getElementById('playground-tools');
    if (tools) tools.hidden = mode === 'keys';
    if (mode === 'endpoints' && !endpointsLoaded) loadEndpoints();
    refreshPlaygroundTools();
  }

  for (const mode of modes) {
    document.getElementById('tab-' + mode).addEventListener('click', () => activateTab(mode));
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
        const summaryFetch = await getJson('/api/' + kind + '/' + id);
        const summary = summaryFetch.data;
        const progress = summary.progress || { completed: 0, discovered: 0 };
        jobStatus.textContent =
          'Job ' + summary.status + ': ' + progress.completed + ' of ' + progress.discovered + ' pages done.';
        if (summary.status === 'done' || summary.status === 'failed' || summary.status === 'cancelled') {
          const resultsFetch = await getJson('/api/' + kind + '/' + id + '/results');
          const results = resultsFetch.data;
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

  // --- Schema builder ---------------------------------------------------

  const schemaTextarea = document.getElementById('extract-schema-input');
  const schemaBuilderRows = document.getElementById('schema-builder-rows');
  const schemaBuilderStatus = document.getElementById('schema-builder-status');
  let playgroundToolsReady = false;
  let schemaFields = [];
  let schemaRowSequence = 0;
  let syncingSchemaBuilder = false;

  function cloneSchemaFields(fields) {
    return JSON.parse(JSON.stringify(fields || {}));
  }

  function schemaTypeValue(spec) {
    if (!spec || typeof spec !== 'object') return 'string';
    if (spec.type === 'array') {
      const itemType = spec.items && spec.items.type ? spec.items.type : 'string';
      return 'array:' + itemType;
    }
    return ['string', 'number', 'boolean', 'object'].includes(spec.type) ? spec.type : 'string';
  }

  function builderFieldFromSpec(name, spec) {
    const safeSpec = spec && typeof spec === 'object' ? spec : { type: 'string' };
    return {
      name,
      typeValue: schemaTypeValue(safeSpec),
      description: typeof safeSpec.description === 'string' ? safeSpec.description : '',
      fields: safeSpec.type === 'object' ? cloneSchemaFields(safeSpec.fields) : undefined,
    };
  }

  function schemaBuilderControl(labelText, control, className) {
    const wrapper = el('div');
    wrapper.className = className ? 'field ' + className : 'field';
    const label = el('label', labelText);
    label.htmlFor = control.id;
    wrapper.append(label, control);
    return wrapper;
  }

  function renderSchemaBuilder() {
    schemaBuilderRows.replaceChildren();
    schemaFields.forEach((field, index) => {
      const row = el('div');
      row.className = 'schema-builder-row';
      row.dataset.index = String(index);
      const idBase = 'schema-field-' + (++schemaRowSequence);

      const nameInput = document.createElement('input');
      nameInput.type = 'text';
      nameInput.id = idBase + '-name';
      nameInput.className = 'schema-field-name';
      nameInput.value = field.name;
      nameInput.autocomplete = 'off';

      const typeSelect = document.createElement('select');
      typeSelect.id = idBase + '-type';
      typeSelect.className = 'schema-field-type';
      for (const [value, text] of [
        ['string', 'Text (string)'],
        ['number', 'Number'],
        ['boolean', 'Yes or no (boolean)'],
        ['array:string', 'List of text'],
        ['array:number', 'List of numbers'],
        ['array:boolean', 'List of yes-or-no values'],
        ['object', 'Nested fields (object)'],
      ]) {
        const option = el('option', text);
        option.value = value;
        typeSelect.append(option);
      }
      typeSelect.value = field.typeValue;

      const descriptionInput = document.createElement('input');
      descriptionInput.type = 'text';
      descriptionInput.id = idBase + '-description';
      descriptionInput.className = 'schema-field-description';
      descriptionInput.value = field.description;
      descriptionInput.autocomplete = 'off';

      const removeButton = el('button', 'Remove field');
      removeButton.type = 'button';
      removeButton.className = 'schema-field-remove';
      removeButton.addEventListener('click', () => removeSchemaField(index));

      row.append(
        schemaBuilderControl('Field name', nameInput),
        schemaBuilderControl('Field type', typeSelect, 'field-type'),
        schemaBuilderControl('Description', descriptionInput),
        removeButton,
      );
      for (const control of [nameInput, typeSelect, descriptionInput]) {
        control.addEventListener('input', updateSchemaFromBuilder);
        control.addEventListener('change', updateSchemaFromBuilder);
      }
      schemaBuilderRows.append(row);
    });
  }

  function updateSchemaFromBuilder() {
    if (syncingSchemaBuilder) return;
    const nextFields = [];
    const seenNames = new Set();
    let problem = '';
    for (const row of schemaBuilderRows.querySelectorAll('.schema-builder-row')) {
      const index = Number(row.dataset.index);
      const previous = schemaFields[index] || {};
      const name = row.querySelector('.schema-field-name').value.trim();
      const typeValue = row.querySelector('.schema-field-type').value;
      const description = row.querySelector('.schema-field-description').value.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name)) {
        problem = 'A field name must start with a letter or underscore and use only letters, numbers, dashes and underscores.';
      } else if (seenNames.has(name)) {
        problem = 'Field names must be different from one another.';
      }
      seenNames.add(name);
      let fields;
      if (typeValue === 'object') {
        fields = previous.typeValue === 'object' && previous.fields
          ? cloneSchemaFields(previous.fields)
          : { value: { type: 'string' } };
      }
      nextFields.push({ name, typeValue, description, fields });
    }
    if (problem) {
      schemaBuilderStatus.textContent = problem + ' The JSON has not been changed.';
      refreshPlaygroundTools();
      return;
    }
    schemaFields = nextFields;
    const fields = {};
    for (const field of schemaFields) {
      let spec;
      if (field.typeValue.startsWith('array:')) {
        spec = { type: 'array', items: { type: field.typeValue.slice('array:'.length) } };
      } else if (field.typeValue === 'object') {
        spec = { type: 'object', fields: cloneSchemaFields(field.fields) };
      } else {
        spec = { type: field.typeValue };
      }
      if (field.description) spec.description = field.description;
      fields[field.name] = spec;
    }
    syncingSchemaBuilder = true;
    schemaTextarea.value = JSON.stringify({ type: 'object', fields }, null, 2);
    syncingSchemaBuilder = false;
    schemaBuilderStatus.textContent = '';
    refreshPlaygroundTools();
  }

  function removeSchemaField(index) {
    if (schemaFields.length <= 1) {
      schemaBuilderStatus.textContent = 'Keep at least one field in the schema.';
      return;
    }
    schemaFields.splice(index, 1);
    renderSchemaBuilder();
    updateSchemaFromBuilder();
  }

  function loadSchemaBuilderFromJson(showProblem) {
    if (syncingSchemaBuilder) return;
    try {
      const parsed = JSON.parse(schemaTextarea.value);
      if (
        !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        parsed.type !== 'object' || !parsed.fields ||
        typeof parsed.fields !== 'object' || Array.isArray(parsed.fields)
      ) {
        throw new Error('not an object schema');
      }
      schemaFields = Object.entries(parsed.fields).map(([name, spec]) => builderFieldFromSpec(name, spec));
      renderSchemaBuilder();
      schemaBuilderStatus.textContent = '';
    } catch (error) {
      if (showProblem) {
        schemaBuilderStatus.textContent = 'The builder is showing the last valid schema because the JSON is not valid or is not an object schema.';
      }
    }
    refreshPlaygroundTools();
  }

  document.getElementById('schema-add-field').addEventListener('click', () => {
    let number = schemaFields.length + 1;
    let name = 'field' + number;
    const names = new Set(schemaFields.map((field) => field.name));
    while (names.has(name)) {
      number += 1;
      name = 'field' + number;
    }
    schemaFields.push({ name, typeValue: 'string', description: '', fields: undefined });
    renderSchemaBuilder();
    updateSchemaFromBuilder();
    const rows = schemaBuilderRows.querySelectorAll('.schema-builder-row');
    const lastRow = rows[rows.length - 1];
    if (lastRow) lastRow.querySelector('.schema-field-name').focus();
  });
  schemaTextarea.addEventListener('input', () => loadSchemaBuilderFromJson(true));
  loadSchemaBuilderFromJson(false);

  // --- Endpoints --------------------------------------------------------

  async function loadEndpoints() {
    const endpointsStatus = document.getElementById('endpoints-status');
    const endpointsOutput = document.getElementById('endpoints-output');
    endpointsStatus.textContent = 'Reading the OpenAPI document...';
    try {
      const { ok, data } = await getJson('/api/openapi.json');
      if (!ok || !data || !data.paths) {
        showError(endpointsOutput, 'OPENAPI', 'The OpenAPI document could not be read from this server.');
        endpointsStatus.textContent = '';
        return;
      }
      const rows = [];
      for (const [path, methods] of Object.entries(data.paths).sort(([a], [b]) => a.localeCompare(b))) {
        for (const method of ['get', 'post', 'delete', 'put', 'patch']) {
          const operation = methods[method];
          if (!operation) continue;
          rows.push({ method, path, summary: operation.summary || 'No summary in the OpenAPI document.' });
        }
      }
      const table = el('table');
      table.className = 'receipt endpoints';
      const head = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (const label of ['Method', 'Path', 'What it does']) headRow.append(el('th', label));
      head.append(headRow);
      table.append(head);
      const body = document.createElement('tbody');
      for (const rowData of rows) {
        const row = document.createElement('tr');
        const method = el('td', rowData.method);
        method.className = 'method';
        const path = el('td', rowData.path);
        path.className = 'path';
        row.append(method, path, el('td', rowData.summary));
        body.append(row);
      }
      table.append(body);
      endpointsOutput.replaceChildren(table);
      endpointsLoaded = true;
      endpointsStatus.textContent = rows.length + ' endpoints read from the OpenAPI document.';
    } catch (error) {
      showError(endpointsOutput, 'NETWORK', 'The request did not reach the server. Check that PageGlean is running and try again.');
      endpointsStatus.textContent = '';
    }
  }

  document.getElementById('endpoints-refresh').addEventListener('click', loadEndpoints);

  // --- Request code and shareable links ---------------------------------

  const snippetLanguage = document.getElementById('snippet-language');
  const snippetOutput = document.getElementById('snippet-output');
  const shareLinkOutput = document.getElementById('share-link-output');
  const shareStatus = document.getElementById('share-status');
  let shareLinkIsCurrent = false;
  playgroundToolsReady = true;
  updateSnippet();

  const stateTextIds = {
    scrape: ['url-input'],
    crawl: ['crawl-url-input', 'crawl-max-pages', 'crawl-max-depth'],
    map: ['map-url-input', 'map-limit'],
    batch: ['batch-urls-input'],
    extract: ['extract-url-input', 'extract-schema-input'],
    endpoints: [],
    keys: ['key-name-input', 'key-rate-input', 'key-quota-input'],
  };

  function controlValue(id) {
    const control = document.getElementById(id);
    return control ? control.value : '';
  }

  function numberValue(id, fallback) {
    const value = Number(controlValue(id));
    return Number.isFinite(value) && controlValue(id) !== '' ? value : fallback;
  }

  function playgroundRequest() {
    if (activeTab === 'scrape') {
      return { method: 'POST', path: '/api/scrape', body: { url: controlValue('url-input').trim() } };
    }
    if (activeTab === 'crawl') {
      return {
        method: 'POST',
        path: '/api/crawl',
        body: {
          url: controlValue('crawl-url-input').trim(),
          maxPages: numberValue('crawl-max-pages', 10),
          maxDepth: numberValue('crawl-max-depth', 2),
          allowExternalLinks: document.getElementById('crawl-external').checked,
        },
      };
    }
    if (activeTab === 'map') {
      return {
        method: 'POST',
        path: '/api/map',
        body: { url: controlValue('map-url-input').trim(), limit: numberValue('map-limit', 1000) },
      };
    }
    if (activeTab === 'batch') {
      const urls = controlValue('batch-urls-input')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      return { method: 'POST', path: '/api/batch', body: { urls } };
    }
    if (activeTab === 'extract') {
      let schema;
      try {
        schema = JSON.parse(controlValue('extract-schema-input'));
      } catch (error) {
        schema = controlValue('extract-schema-input');
      }
      return {
        method: 'POST',
        path: '/api/extract',
        body: { url: controlValue('extract-url-input').trim(), schema },
      };
    }
    if (activeTab === 'endpoints') return { method: 'GET', path: '/api/openapi.json' };
    return { method: 'GET', path: '/api/keys' };
  }

  function shellQuote(value) {
    return "'" + String(value).replaceAll("'", "'\\''") + "'";
  }

  function curlSnippet(request) {
    const lines = [];
    const parts = ['curl'];
    if (request.method !== 'GET') parts.push('-X', request.method);
    parts.push(shellQuote(window.location.origin + request.path));
    lines.push(parts.join(' '));
    if (request.body !== undefined) lines.push("  -H 'Content-Type: application/json'");
    if (currentApiKey()) lines.push("  -H 'Authorization: Bearer $PAGEGLEAN_API_KEY'");
    if (request.body !== undefined) lines.push('  -d ' + shellQuote(JSON.stringify(request.body, null, 2)));
    return lines.join(' \\\n');
  }

  function javascriptSnippet(request) {
    const lines = [];
    if (request.body !== undefined) {
      lines.push('const body = ' + JSON.stringify(request.body, null, 2) + ';', '');
    }
    const options = [];
    options.push("  method: '" + request.method + "'");
    const headers = [];
    if (request.body !== undefined) headers.push("    'Content-Type': 'application/json'");
    if (currentApiKey()) headers.push("    Authorization: 'Bearer ' + (process.env.PAGEGLEAN_API_KEY || '')");
    if (headers.length > 0) options.push('  headers: {\n' + headers.join(',\n') + '\n  }');
    if (request.body !== undefined) options.push('  body: JSON.stringify(body)');
    lines.push(
      'const response = await fetch(' + JSON.stringify(window.location.origin + request.path) + ', {',
      options.join(',\n'),
      '});',
      'const data = await response.json();',
      "if (!response.ok) throw new Error(data.error ? data.error.message : 'The request failed.');",
      'console.log(data);',
    );
    return lines.join('\n');
  }

  function pythonSnippet(request) {
    const lines = [
      'import json',
      'import os',
      'from urllib.request import Request, urlopen',
      '',
      'url = ' + JSON.stringify(window.location.origin + request.path),
    ];
    const headers = [];
    if (request.body !== undefined) {
      lines.push('payload = json.loads(' + JSON.stringify(JSON.stringify(request.body)) + ')');
      headers.push('"Content-Type": "application/json"');
    }
    if (currentApiKey()) {
      headers.push('"Authorization": "Bearer " + os.environ.get("PAGEGLEAN_API_KEY", "")');
    }
    lines.push('headers = {' + headers.join(', ') + '}');
    if (request.body !== undefined) {
      lines.push('request = Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")');
    } else {
      lines.push('request = Request(url, headers=headers, method="GET")');
    }
    lines.push(
      'with urlopen(request) as response:',
      '    data = json.load(response)',
      'print(json.dumps(data, indent=2))',
    );
    return lines.join('\n');
  }

  function updateSnippet() {
    const request = playgroundRequest();
    if (snippetLanguage.value === 'javascript') snippetOutput.value = javascriptSnippet(request);
    else if (snippetLanguage.value === 'python') snippetOutput.value = pythonSnippet(request);
    else snippetOutput.value = curlSnippet(request);
  }

  function refreshPlaygroundTools() {
    if (!playgroundToolsReady) return;
    updateSnippet();
    if (shareLinkIsCurrent) {
      shareLinkIsCurrent = false;
      shareStatus.textContent = 'The form changed after this link was created. Create a new link to share the current values.';
    }
  }

  snippetLanguage.addEventListener('change', updateSnippet);
  document.getElementById('copy-snippet').addEventListener('click', async () => {
    snippetOutput.select();
    try {
      await navigator.clipboard.writeText(snippetOutput.value);
      shareStatus.textContent = 'The code is on your clipboard.';
    } catch (error) {
      shareStatus.textContent = 'Copy the code by hand: it is selected.';
    }
  });
  document.addEventListener('input', (event) => {
    if (event.target && event.target.closest && event.target.closest('#playground-tools')) return;
    refreshPlaygroundTools();
  });
  document.addEventListener('change', (event) => {
    if (event.target && event.target.closest && event.target.closest('#playground-tools')) return;
    refreshPlaygroundTools();
  });

  function capturePlaygroundState() {
    const values = {};
    for (const id of stateTextIds[activeTab] || []) values[id] = controlValue(id);
    if (activeTab === 'crawl') values['crawl-external'] = document.getElementById('crawl-external').checked;
    if (activeTab === 'keys') {
      values.scopes = [];
      for (const box of document.querySelectorAll('input[name="scopes"]:checked')) values.scopes.push(box.value);
    }
    return { v: 1, tab: activeTab, values };
  }

  function encodePlaygroundState(state) {
    const bytes = new TextEncoder().encode(JSON.stringify(state));
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  }

  function decodePlaygroundState(encoded) {
    let base64 = encoded.replaceAll('-', '+').replaceAll('_', '/');
    while (base64.length % 4 !== 0) base64 += '=';
    const binary = atob(base64);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  document.getElementById('share-link-button').addEventListener('click', () => {
    const encoded = encodePlaygroundState(capturePlaygroundState());
    const url = new URL(window.location.href);
    url.hash = 'playground=' + encoded;
    shareLinkOutput.value = url.toString();
    history.replaceState(null, '', url);
    shareLinkIsCurrent = true;
    shareStatus.textContent = 'The link is in the address bar and the box below. It holds the tab and form values only.';
    shareLinkOutput.select();
  });

  function restorePlaygroundState() {
    if (!window.location.hash.startsWith('#playground=')) return;
    try {
      const state = decodePlaygroundState(window.location.hash.slice('#playground='.length));
      if (!state || state.v !== 1 || !modes.includes(state.tab) || !state.values) return;
      for (const id of stateTextIds[state.tab] || []) {
        if (typeof state.values[id] === 'string') document.getElementById(id).value = state.values[id];
      }
      if (state.tab === 'crawl' && typeof state.values['crawl-external'] === 'boolean') {
        document.getElementById('crawl-external').checked = state.values['crawl-external'];
      }
      if (state.tab === 'keys' && Array.isArray(state.values.scopes)) {
        for (const box of document.querySelectorAll('input[name="scopes"]')) {
          box.checked = state.values.scopes.includes(box.value);
        }
      }
      if (state.tab === 'extract') loadSchemaBuilderFromJson(false);
      activateTab(state.tab);
      shareStatus.textContent = 'The tab and form values were restored from the shareable link.';
    } catch (error) {
      shareStatus.textContent = 'The shareable link in the address bar could not be read, so the playground was left as it opened.';
    }
  }

  // --- Keys (the dashboard) ------------------------------------------

  const keysStatus = document.getElementById('keys-status');
  const keysSignedInBox = document.getElementById('keys-signed-in');
  const keysOutput = document.getElementById('keys-output');
  const signinForm = document.getElementById('signin-form');
  const signoutButton = document.getElementById('signout-button');
  const secretBox = document.getElementById('key-secret-box');
  const secretOutput = document.getElementById('key-secret-output');

  async function adminCall(method, path, body) {
    const response = await fetch(path, {
      method,
      headers: authHeaders({ 'Content-Type': 'application/json', 'X-PageGlean-Admin': '1' }),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, data };
  }

  function showSecret(secret) {
    secretOutput.value = secret;
    secretBox.hidden = false;
    secretOutput.focus();
    secretOutput.select();
  }

  document.getElementById('key-secret-copy').addEventListener('click', async () => {
    secretOutput.select();
    try {
      await navigator.clipboard.writeText(secretOutput.value);
      keysStatus.textContent = 'The key is on your clipboard.';
    } catch (error) {
      keysStatus.textContent = 'Copy it by hand: the key is selected.';
    }
  });

  function showKeys(keys) {
    keysOutput.replaceChildren();
    if (keys.length === 0) {
      keysOutput.append(el('p', 'No keys yet. Create the first one with the form above.'));
      return;
    }
    const table = el('table');
    table.className = 'receipt';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const label of ['Name', 'Ends with', 'Scopes', 'Limits', 'Last used', 'State', 'Actions']) {
      headRow.append(el('th', label));
    }
    head.append(headRow);
    table.append(head);
    const body = document.createElement('tbody');
    for (const key of keys) {
      const row = document.createElement('tr');
      const limits =
        key.rateLimitPerMinute + ' per minute' +
        (key.monthlyQuota > 0 ? ', ' + key.monthlyQuota + ' per month' : ', no monthly quota');
      row.append(
        el('td', key.name),
        el('td', '...' + key.suffix),
        el('td', key.scopes.join(', ')),
        el('td', limits),
        el('td', key.lastUsedAt ? key.lastUsedAt : 'never'),
        el('td', key.revoked ? 'revoked' : 'active'),
      );
      const actions = el('td');
      const usageButton = el('button', 'Usage');
      usageButton.type = 'button';
      usageButton.addEventListener('click', async () => {
        const { ok, data } = await adminCall('GET', '/api/keys/' + key.id + '/usage');
        keysStatus.textContent = ok
          ? key.name + ': ' + data.total + ' requests in total, ' + data.month.requests + ' this month (' + data.month.month + ').'
          : 'Usage could not be read: ' + (data && data.error ? data.error.message : 'unknown error');
      });
      actions.append(usageButton);
      if (!key.revoked) {
        const rotateButton = el('button', 'Rotate');
        rotateButton.type = 'button';
        rotateButton.addEventListener('click', async () => {
          const { ok, data } = await adminCall('POST', '/api/keys/' + key.id + '/rotate', {});
          if (ok) {
            showSecret(data.secret);
            keysStatus.textContent = 'The key was rotated. The old key no longer works.';
            loadKeys();
          } else {
            keysStatus.textContent = 'Rotation failed: ' + (data && data.error ? data.error.message : 'unknown error');
          }
        });
        const revokeButton = el('button', 'Revoke');
        revokeButton.type = 'button';
        revokeButton.addEventListener('click', async () => {
          const { ok, data } = await adminCall('POST', '/api/keys/' + key.id + '/revoke', {});
          keysStatus.textContent = ok
            ? 'The key was revoked. It stops working at once.'
            : 'Revocation failed: ' + (data && data.error ? data.error.message : 'unknown error');
          if (ok) loadKeys();
        });
        actions.append(document.createTextNode(' '), rotateButton, document.createTextNode(' '), revokeButton);
      }
      row.append(actions);
      body.append(row);
    }
    table.append(body);
    keysOutput.append(table);
  }

  async function loadKeys() {
    const { ok, data } = await adminCall('GET', '/api/keys');
    if (ok) {
      showKeys(data.keys);
    } else if (data && data.error && data.error.code === 'KEY_MANAGEMENT_OFF') {
      keysStatus.textContent = data.error.message;
    }
  }

  async function refreshSession() {
    const { data } = await adminCall('GET', '/api/admin/session');
    const signedIn = Boolean(data && data.signedIn);
    keysSignedInBox.hidden = !signedIn;
    signoutButton.hidden = !signedIn;
    document.getElementById('signin-submit').hidden = signedIn;
    document.getElementById('admin-token-input').disabled = signedIn;
    if (signedIn) loadKeys();
  }

  signinForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const tokenInput = document.getElementById('admin-token-input');
    const token = tokenInput.value;
    if (!token) return;
    const { ok, data } = await adminCall('POST', '/api/admin/session', { token });
    tokenInput.value = '';
    if (ok) {
      keysStatus.textContent = 'Signed in. The session lasts 30 minutes.';
      refreshSession();
    } else {
      keysStatus.textContent = data && data.error ? data.error.message : 'Sign-in failed.';
    }
  });

  signoutButton.addEventListener('click', async () => {
    await adminCall('DELETE', '/api/admin/session');
    secretBox.hidden = true;
    keysStatus.textContent = 'Signed out.';
    refreshSession();
  });

  document.getElementById('key-create-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const scopes = [];
    for (const box of document.querySelectorAll('input[name="scopes"]:checked')) {
      scopes.push(box.value);
    }
    if (scopes.length === 0) {
      keysStatus.textContent = 'Give the key at least one scope.';
      return;
    }
    const body = {
      name: document.getElementById('key-name-input').value.trim(),
      scopes,
    };
    const rate = document.getElementById('key-rate-input').value;
    if (rate !== '') body.rateLimitPerMinute = Number(rate);
    const quota = document.getElementById('key-quota-input').value;
    if (quota !== '') body.monthlyQuota = Number(quota);
    const { ok, data } = await adminCall('POST', '/api/keys', body);
    if (ok) {
      showSecret(data.secret);
      keysStatus.textContent = 'Key created.';
      loadKeys();
    } else {
      keysStatus.textContent = 'Creation failed: ' + (data && data.error ? data.error.message : 'unknown error');
    }
  });

  refreshSession();
  restorePlaygroundState();
